import { PermissionDenied } from "./permission-denied.ts";
import {
  consumedQueues,
  namespaceId,
  readWorkerConfig,
  requireDatabase,
  withDatabase,
  withNamespaces,
} from "./worker-ids.ts";
import type { WranglerPort } from "./wrangler-port.ts";

/**
 * What `make bootstrap` does, as a table: each step names the permission the API token needs for
 * it and what it does. The steps run in order and the first to fail stops the rest. Every step
 * finds what exists before it creates anything, so a run that stopped halfway is finished by
 * running it again, and a run after a complete one changes nothing.
 */

/** The service's `wrangler.jsonc`, read and written whole. A test holds it in memory. */
export interface ConfigFile {
  read(): string;
  write(text: string): void;
}

export interface Context {
  readonly wrangler: WranglerPort;
  readonly file: ConfigFile;
  /** The secrets `secrets.json` marks `generated`, which bootstrap sets. */
  readonly generated: readonly string[];
  /** A new secret value. It goes to Wrangler's input and nowhere else. */
  readonly generate: () => string;
  /** One line of output. */
  readonly say: (line: string) => void;
}

export interface Step {
  /** What the step is called in the output and in a refusal. */
  readonly step: string;
  /** The API token permission it needs, as the Cloudflare dashboard names it. */
  readonly permission: string;
  readonly run: (context: Context) => void;
}

/** A resource line: `<resource> <name>: created` or `<resource> <name>: already present`. */
const reported = (context: Context, resource: string, name: string, created: boolean): void => {
  context.say(`${resource} ${name}: ${created ? "created" : "already present"}`);
};

/**
 * Where a new D1 database puts its primary: Western North America, the hint nearest to Chile that
 * D1 offers. The hint is read only when the database is created, so an existing one is never moved.
 */
const databaseLocation = "wnam";

/**
 * The D1 database, then its read replication. A missing database is created at `databaseLocation`
 * and an existing one is left where it is. Replication is turned on when the API does not report
 * `auto`, a missing mode included.
 */
const database: Step = {
  step: "D1",
  permission: "Account, D1, Edit",
  run: (context) => {
    const config = readWorkerConfig(context.file.read());
    // Before anything is created in the account: a file that cannot hold the id gets no database.
    requireDatabase(config);
    const { name } = config;
    const find = () => context.wrangler.listDatabases().find((found) => found.name === name);
    let found = find();
    const created = found === undefined;
    if (created) {
      context.wrangler.createDatabase(name, databaseLocation);
      found = find();
    }
    if (found === undefined) {
      throw new Error(
        `The D1 database ${name} was created, but wrangler d1 list does not show it.`,
      );
    }
    reported(context, "D1 database", name, created);
    const before = context.file.read();
    const after = withDatabase(before, found.id);
    if (after !== before) {
      context.file.write(after);
      context.say("wrangler.jsonc: updated");
    }
    const replicating = context.wrangler.readReplication(found.id) === "auto";
    if (!replicating) {
      context.wrangler.enableReadReplication(found.id);
    }
    context.say(`D1 read replication ${name}: ${replicating ? "already on" : "turned on"}`);
  },
};

const namespaces: Step = {
  step: "Rate-limit namespace",
  permission: "None",
  run: (context) => {
    const before = context.file.read();
    const { name, limiters } = readWorkerConfig(before);
    const after = withNamespaces(before);
    if (after !== before) {
      context.file.write(after);
    }
    for (const limiter of limiters) {
      reported(
        context,
        "Rate-limit namespace",
        limiter.name,
        limiter.namespaceId !== namespaceId(name, limiter.name),
      );
    }
  },
};

/**
 * How long a queue keeps a message nobody has taken: two days. It is longer than a weekend, so a
 * subscriber that is down for one still gets what the publisher sent. Workers Free keeps a message
 * for one day at most, so a service that consumes a queue needs Workers Paid.
 */
export const queueRetentionSeconds = 172_800;

/**
 * The queues the Worker consumes, and the dead letter queue each names. A subscriber owns them: the
 * publisher's deploy only checks that they exist, and never makes one. Nothing here for a Worker
 * that consumes no queue.
 */
const queues: Step = {
  step: "Queues",
  permission: "Account, Queues, Edit",
  run: (context) => {
    for (const queue of consumedQueues(readWorkerConfig(context.file.read()))) {
      const missing = !context.wrangler.queueExists(queue);
      if (missing) {
        context.wrangler.createQueue(queue, queueRetentionSeconds);
      }
      reported(context, "Queue", queue, missing);
    }
  },
};

const secrets: Step = {
  step: "Secrets",
  permission: "Account, Workers Scripts, Edit",
  run: (context) => {
    if (context.generated.length === 0) {
      return;
    }
    const { name } = readWorkerConfig(context.file.read());
    const set = new Set(context.wrangler.listSecrets(name));
    for (const secret of context.generated) {
      const missing = !set.has(secret);
      if (missing) {
        context.wrangler.putSecret(name, secret, context.generate());
      }
      reported(context, "Secret", secret, missing);
    }
  },
};

/** The steps in the order they run. */
export const steps: readonly Step[] = [database, namespaces, queues, secrets];

/** What stops `make bootstrap` before any step: the credentials Wrangler needs, when missing. */
export const missingCredentials = (env: Readonly<Record<string, string | undefined>>): string[] =>
  ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"].filter((name) => (env[name] ?? "") === "");

/**
 * Runs `table` in order. Returns why it stopped, or `undefined` when every step finished. A step
 * the API token cannot do is named with the permission it needs, after what is missing when the
 * refusal says so. Anything else stops the run with what went wrong.
 */
export const runSteps = (context: Context, table: readonly Step[] = steps): string | undefined => {
  for (const { step, permission, run } of table) {
    try {
      run(context);
    } catch (error) {
      if (error instanceof PermissionDenied) {
        const missing = error.reason === undefined ? "" : `${error.reason}; `;
        return `Bootstrap stopped at ${step}: ${missing}the API token needs ${permission}.`;
      }
      return `Bootstrap stopped at ${step}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return undefined;
};
