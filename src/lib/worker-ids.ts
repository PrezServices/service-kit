import { createHash } from "node:crypto";
import { applyEdits, modify, type ParseError, parse, printParseErrorCode } from "jsonc-parser";
import { z } from "zod";

/**
 * What `wrangler.jsonc` holds that belongs to one Worker and is derived from its name: the D1
 * database's name and id, and the namespace id of each rate limiter. `make bootstrap` writes them,
 * and the deploy refuses a file that holds another Worker's. The queues it consumes and the queues
 * it produces to are read as well, and never written: a subscriber's bootstrap creates its queues,
 * and a publisher's deploy checks that its subscribers' exist.
 */

/** The D1 binding the Worker reads its database through. The other bindings are not bootstrap's. */
const databaseBinding = "DB";

/** What `wrangler.jsonc` holds until `make bootstrap` replaces it. */
export const placeholderDatabaseId = "REPLACE_WITH_D1_DATABASE_ID_FROM_BOOTSTRAP";

/** The namespace id the template shipped, shared by every service made from it until bootstrap. */
export const placeholderNamespaceId = "1001";

const Declared = z.looseObject({
  name: z.string().min(1),
  d1_databases: z
    .array(
      z.looseObject({
        binding: z.string(),
        database_name: z.string().optional(),
        database_id: z.string().optional(),
      }),
    )
    .optional(),
  ratelimits: z
    .array(z.looseObject({ name: z.string(), namespace_id: z.string().optional() }))
    .optional(),
  queues: z
    .looseObject({
      consumers: z
        .array(
          z.looseObject({
            queue: z.string().min(1),
            max_retries: z.number().optional(),
            dead_letter_queue: z.string().min(1).optional(),
          }),
        )
        .optional(),
      producers: z
        .array(z.looseObject({ binding: z.string().min(1), queue: z.string().min(1) }))
        .optional(),
    })
    .optional(),
});

/** One entry of `queues.consumers`: a queue the Worker reads, and what happens to a message that keeps failing. */
interface QueueConsumer {
  readonly queue: string;
  readonly maxRetries: number | undefined;
  readonly deadLetterQueue: string | undefined;
}

/** One entry of `queues.producers`: a binding the Worker sends to `queue` through. */
export interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
}

/** The parts of `wrangler.jsonc` bootstrap reads and writes, as the file holds them now. */
export interface WorkerConfig {
  readonly name: string;
  /** The D1 entry bound as `DB`, with the position bootstrap writes at. Absent when there is none. */
  readonly database:
    | {
        readonly index: number;
        readonly databaseName: string | undefined;
        readonly databaseId: string | undefined;
      }
    | undefined;
  readonly limiters: readonly {
    readonly index: number;
    readonly name: string;
    readonly namespaceId: string | undefined;
  }[];
  readonly consumers: readonly QueueConsumer[];
  readonly producers: readonly QueueProducer[];
}

/** The file is not one this script can read. The message says what is wrong with it. */
export class ConfigFileError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfigFileError";
  }
}

/**
 * The namespace id Cloudflare needs for one rate limiter: the first 4 bytes of the SHA-256 of
 * `<worker name>:<binding name>`, read as an unsigned integer, in decimal. The same Worker and
 * binding always give the same id, and two Workers rarely give the same one.
 */
export const namespaceId = (workerName: string, binding: string): string =>
  createHash("sha256").update(`${workerName}:${binding}`).digest().readUInt32BE(0).toString(10);

/** Reads `text`, the contents of `wrangler.jsonc`: JSON with comments and trailing commas. */
export const readWorkerConfig = (text: string): WorkerConfig => {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  const [first] = errors;
  if (first !== undefined) {
    throw new ConfigFileError(
      `wrangler.jsonc is not valid JSON with comments: ${printParseErrorCode(first.error)} at offset ${first.offset}.`,
    );
  }
  const declared = Declared.safeParse(value);
  if (!declared.success) {
    throw new ConfigFileError(
      `wrangler.jsonc has no Worker name or a section bootstrap cannot read: ${declared.error.message}`,
    );
  }
  const databases = declared.data.d1_databases ?? [];
  const index = databases.findIndex((database) => database.binding === databaseBinding);
  const found = databases[index];
  return {
    name: declared.data.name,
    database:
      found === undefined
        ? undefined
        : { index, databaseName: found.database_name, databaseId: found.database_id },
    limiters: (declared.data.ratelimits ?? []).map((limiter, at) => ({
      index: at,
      name: limiter.name,
      namespaceId: limiter.namespace_id,
    })),
    consumers: (declared.data.queues?.consumers ?? []).map((consumer) => ({
      queue: consumer.queue,
      maxRetries: consumer.max_retries,
      deadLetterQueue: consumer.dead_letter_queue,
    })),
    producers: (declared.data.queues?.producers ?? []).map((producer) => ({
      binding: producer.binding,
      queue: producer.queue,
    })),
  };
};

/**
 * Every queue the Worker reads, in the order the file names them and each once: the queue of each
 * consumer entry and the dead letter queue it names. These are the queues its `make bootstrap`
 * finds in the account and creates when they are missing.
 */
export const consumedQueues = (config: WorkerConfig): readonly string[] => {
  const named = config.consumers.flatMap(({ queue, deadLetterQueue }) =>
    deadLetterQueue === undefined ? [queue] : [queue, deadLetterQueue],
  );
  return named.filter((queue, at) => named.indexOf(queue) === at);
};

type Path = readonly (string | number)[];

/** `text` with the value at `path` set to the string `value`, and every other byte as it was. */
const withValue = (text: string, path: Path, value: string): string =>
  applyEdits(text, modify(text, [...path], value, {}));

/** The D1 entry bound as `DB` in `config`, or the error that says there is none. */
export const requireDatabase = (config: WorkerConfig): NonNullable<WorkerConfig["database"]> => {
  if (config.database === undefined) {
    throw new ConfigFileError(
      `wrangler.jsonc has no d1_databases entry bound as ${databaseBinding}.`,
    );
  }
  return config.database;
};

/** `text` with the D1 database named as the Worker and holding `databaseId`. */
export const withDatabase = (text: string, databaseId: string): string => {
  const config = readWorkerConfig(text);
  const database = requireDatabase(config);
  const at = ["d1_databases", database.index] as const;
  const named =
    database.databaseName === config.name
      ? text
      : withValue(text, [...at, "database_name"], config.name);
  return database.databaseId === databaseId
    ? named
    : withValue(named, [...at, "database_id"], databaseId);
};

/** `text` with each rate limiter holding the namespace id derived from the Worker's name. */
export const withNamespaces = (text: string): string => {
  const config = readWorkerConfig(text);
  return config.limiters.reduce((current, limiter) => {
    const derived = namespaceId(config.name, limiter.name);
    return limiter.namespaceId === derived
      ? current
      : withValue(current, ["ratelimits", limiter.index, "namespace_id"], derived);
  }, text);
};

/**
 * What stops a deploy of this config: a value that is still the template's placeholder, or one
 * that belongs to another Worker. A repo made from the template that renamed its Worker and
 * skipped `make bootstrap` would otherwise deploy onto the template's database.
 */
export const configProblems = (text: string): string[] => {
  const config = readWorkerConfig(text);
  const problems: string[] = [];
  if (config.database === undefined) {
    problems.push(`There is no d1_databases entry bound as ${databaseBinding}.`);
  } else {
    const { databaseId, databaseName } = config.database;
    if (databaseId === undefined || databaseId === "") {
      problems.push(`The D1 database ${databaseBinding} has no database_id.`);
    } else if (databaseId === placeholderDatabaseId) {
      problems.push(
        `The D1 database ${databaseBinding} still has the database_id placeholder ${placeholderDatabaseId}.`,
      );
    }
    if (databaseName !== config.name) {
      problems.push(
        `The D1 database_name is "${databaseName ?? ""}", and the Worker is named "${config.name}".`,
      );
    }
  }
  for (const limiter of config.limiters) {
    const derived = namespaceId(config.name, limiter.name);
    if (limiter.namespaceId === placeholderNamespaceId) {
      problems.push(
        `The rate limiter ${limiter.name} still has the namespace_id placeholder ${placeholderNamespaceId}.`,
      );
    } else if (limiter.namespaceId !== derived) {
      problems.push(
        `The rate limiter ${limiter.name} has namespace_id "${limiter.namespaceId ?? ""}", and the Worker "${config.name}" needs "${derived}".`,
      );
    }
  }
  return problems;
};
