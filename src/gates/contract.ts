import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { type ParseError, parse, printParseErrorCode } from "jsonc-parser";
import { z } from "zod";
import { newestOf, versionProblems } from "../core/event-versions.ts";
import { fail, type Result } from "../core/result.ts";
import { buildEventsSchema, buildPublishedSchemas } from "../core/zod/events-schema.ts";
import { jsonText } from "../core/zod/json-schema.ts";
import { buildOpenApi } from "../core/zod/openapi.ts";
import { parseSubscriptions, type SubscriptionsFile } from "../core/zod/subscriptions.ts";
import { buildContract, contractFile } from "../lib/contract-bundle.ts";
import { type KitConfig, loadKitConfig } from "../lib/kit-config.ts";
import { planPublished, subscriptionProblems } from "../lib/published-contract.ts";
import { usages } from "../lib/usage.ts";

/** A file `make contract` writes from the contract, by the path it has in the package. */
interface GeneratedFile {
  readonly name: string;
  readonly build: () => string;
}

const generatedFilesOf = ({ api, events }: KitConfig): readonly GeneratedFile[] => [
  { name: "contract/generated/openapi.json", build: () => buildOpenApi(api) },
  {
    name: "contract/generated/events.schema.json",
    build: () => buildEventsSchema(events.schemas, events.title),
  },
];

const usage = usages.contract;

/** What a run printed, and the exit code it ends with. */
export interface ContractRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

const readPublished = async (root: URL, publishedFolder: string): Promise<Map<string, string>> => {
  const folder = new URL(`${publishedFolder}/`, root);
  const names = await readdir(folder).catch(() => []);
  return new Map(
    await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map(
          async (name) =>
            [`${publishedFolder}/${name}`, await readFile(new URL(name, folder), "utf8")] as const,
        ),
    ),
  );
};

/** The file is not one this command can read. The message says what is wrong with it. */
class ConfigFileError extends Error {}

const WorkerNamed = z.looseObject({ name: z.string().min(1) });

/** The Worker name `wrangler.jsonc` holds, which is the name of the service. Throws a `ConfigFileError`. */
const readWorkerName = (text: string): string => {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  const [first] = errors;
  if (first !== undefined) {
    throw new ConfigFileError(
      `wrangler.jsonc is not valid JSON with comments: ${printParseErrorCode(first.error)} at offset ${first.offset}.`,
    );
  }
  const named = WorkerNamed.safeParse(value);
  if (!named.success) {
    throw new ConfigFileError(`wrangler.jsonc has no Worker name: ${named.error.message}`);
  }
  return named.data.name;
};

/**
 * What `subscriptions.json` holds, read as the service `wrangler.jsonc` names, or one sentence for
 * each thing that stops it being read.
 */
const readSubscriptions = async (root: URL): Promise<Result<SubscriptionsFile, string[]>> => {
  let json: unknown;
  try {
    json = JSON.parse(await readFile(new URL("subscriptions.json", root), "utf8")) as unknown;
  } catch (error) {
    return fail([`subscriptions.json: ${String(error)}`]);
  }
  let service: string;
  try {
    service = readWorkerName(await readFile(new URL("wrangler.jsonc", root), "utf8"));
  } catch (error) {
    return fail([
      error instanceof ConfigFileError
        ? error.message
        : `wrangler.jsonc could not be read: ${String(error)}`,
    ]);
  }
  return parseSubscriptions(json, service);
};

/**
 * `generate` writes `contract/generated/` and `contract/published/` from the contract, and writes
 * nothing when any of it is refused. `check` fails when a written file differs from a fresh
 * generation, when a published event version changed in a way its readers cannot take, when a type
 * serves versions the window does not allow (see `core/event-versions.ts`), and when
 * `subscriptions.json` sends an event type the service does not publish. `root` is the package,
 * and `config` is what its `kit.config.ts` says about its API and events.
 * A file that cannot be built is refused by name, and the others are still checked.
 *
 * `contract/generated/contract.json` bundles the published files, the OpenAPI document and
 * `subscriptions.json`. The first and last are read from disk, so a change to either one is a
 * difference `check` finds, and a `subscriptions.json` that cannot be read stops `generate` too.
 */
export const runContract = async (
  command: string | undefined,
  root: URL,
  config: KitConfig,
  files: readonly GeneratedFile[] = generatedFilesOf(config),
): Promise<ContractRun> => {
  const { versions, older, publishedFolder } = config.events;
  const out: string[] = [];
  const err: string[] = [];
  const refuse = (message: string): void => {
    err.push(`contract: ${message}\n`);
  };
  const say = (message: string): void => {
    out.push(`contract: ${message}\n`);
  };
  const outcome = (code: number): ContractRun => ({
    code,
    out: out.join(""),
    err: err.join(""),
  });
  if (command !== "generate" && command !== "check") {
    err.push(usage);
    return outcome(2);
  }

  const generated = files.flatMap((file) => {
    try {
      return [{ name: file.name, text: file.build() }];
    } catch (error) {
      refuse(`${file.name}: ${String(error)}`);
      return [];
    }
  });
  const onDisk = await readPublished(root, publishedFolder);
  let built: ReturnType<typeof buildPublishedSchemas> = [];
  try {
    built = buildPublishedSchemas(versions, publishedFolder);
  } catch (error) {
    refuse(`${publishedFolder}: ${String(error)}`);
  }
  for (const problem of versionProblems(versions, older)) {
    refuse(problem);
  }
  const plan = planPublished(built, onDisk);
  for (const problem of plan.refused) {
    refuse(problem);
  }

  const subscriptions = await readSubscriptions(root);
  const problems = subscriptions.ok
    ? subscriptionProblems(
        subscriptions.value.subscriptions,
        (type) => newestOf(versions, type) !== undefined,
      )
    : subscriptions.error;
  if (subscriptions.ok) {
    // The contract holds the published files and subscriptions.json as they are on disk, which is
    // what `check` holds it to. `generate` bundles the files it is about to write.
    const published =
      command === "generate"
        ? new Map([...onDisk, ...plan.writes.map(({ path, text }) => [path, text] as const)])
        : onDisk;
    try {
      generated.push({
        name: contractFile,
        text: jsonText(
          buildContract({
            published,
            api: buildOpenApi(config.api),
            publishedFolder,
            ...subscriptions.value,
          }),
        ),
      });
    } catch (error) {
      refuse(`${contractFile}: ${String(error)}`);
    }
  }

  if (command === "generate") {
    for (const problem of problems) {
      refuse(problem);
    }
    if (err.length === 0) {
      const writes = [...generated, ...plan.writes.map(({ path, text }) => ({ name: path, text }))];
      await Promise.all(
        [...new Set(writes.map(({ name }) => dirname(name)))].map((folder) =>
          mkdir(new URL(`${folder}/`, root), { recursive: true }),
        ),
      );
      await Promise.all(writes.map(({ name, text }) => writeFile(new URL(name, root), text)));
      for (const { name } of writes) {
        say(`wrote ${name}`);
      }
    }
    return outcome(err.length === 0 ? 0 : 1);
  }

  const checkedIn = await Promise.all(
    generated.map(async ({ name, text }) => ({
      name,
      same: (await readFile(new URL(name, root), "utf8").catch(() => undefined)) === text,
    })),
  );
  for (const { name, same } of checkedIn) {
    if (same) {
      say(`${name} matches the contract`);
    } else {
      refuse(`${name} differs from the contract. Run \`make contract\` and commit the result.`);
    }
  }
  for (const { path, because } of plan.writes) {
    refuse(
      `${path} ${because === "new" ? "is missing" : "differs from the contract"}. Run \`make contract\` and commit the result.`,
    );
  }
  for (const { path, text } of built) {
    if (onDisk.get(path) === text) {
      say(`${path} matches the contract`);
    }
  }
  for (const problem of problems) {
    refuse(problem);
  }
  if (problems.length === 0) {
    say("subscriptions.json sends only events the service publishes");
  }
  return outcome(err.length === 0 ? 0 : 1);
};

/** `service-kit contract generate|check`: the contract files of the service at `root`. */
export const run = async (argv: readonly string[], root: string): Promise<number> => {
  const ran = await runContract(argv[0], pathToFileURL(`${root}/`), await loadKitConfig(root));
  process.stdout.write(ran.out);
  process.stderr.write(ran.err);
  return ran.code;
};
