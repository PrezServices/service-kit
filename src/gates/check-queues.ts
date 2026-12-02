import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Subscription } from "../core/delivery.ts";
import { queueNameFor } from "../core/queue-names.ts";
import { missingCredentials } from "../lib/bootstrap-steps.ts";
import { PermissionDenied } from "../lib/permission-denied.ts";
import { readServiceFiles } from "../lib/service-files.ts";
import type { WorkerConfig } from "../lib/worker-ids.ts";
import { wranglerIn } from "../lib/wrangler.ts";
import { WranglerFailed, type WranglerPort, wranglerPort } from "../lib/wrangler-port.ts";

const usage = `Usage: service-kit check-queues [--require] [--root <dir>]

Checks that the queue of each subscriber in subscriptions.json exists in the Cloudflare account, and
fails naming each one that does not. This service never creates a queue: the subscriber does, with
make bootstrap in its own repo. Needs CLOUDFLARE_API_TOKEN, with the permission Account, Queues,
Read, and CLOUDFLARE_ACCOUNT_ID. Without them the check is skipped, so make verify still passes on a
machine that cannot reach the account. --require makes missing credentials a failure, which is what
the deploy wants. --root is the service's folder, the service root by default.
`;

/** A registered subscriber and the queue it owns for this service. */
export interface SubscriberQueue {
  readonly subscriber: string;
  readonly queue: string;
}

/**
 * The queue of each subscription, in the order of `subscriptions.json`: the queue its producer
 * binding in `wrangler.jsonc` sends to, which is what the Worker would send to. A subscription whose
 * binding the file does not hold gets the name a subscriber's bootstrap creates,
 * `<publisher>-to-<subscriber>`, so the check names a queue either way.
 */
export const subscriberQueues = (
  config: WorkerConfig,
  subscriptions: readonly Subscription[],
): readonly SubscriberQueue[] =>
  subscriptions.map(({ subscriber, binding }) => ({
    subscriber,
    queue:
      config.producers.find((producer) => producer.binding === binding)?.queue ??
      queueNameFor(config.name, subscriber),
  }));

/** One sentence for each of `queues` that `exists` says the account lacks, naming the queue. */
export const missingQueues = (
  queues: readonly SubscriberQueue[],
  exists: (queue: string) => boolean,
): string[] =>
  queues
    .filter(({ queue }) => !exists(queue))
    .map(
      ({ subscriber, queue }) =>
        `Queue ${queue} does not exist. It is the queue of subscriber ${subscriber}, who creates it with make bootstrap. This service never creates a queue.`,
    );

/** What the command touches outside itself, so a test can stand in for it. */
export interface Io {
  /** The folder the command runs in. */
  readonly cwd: string;
  /** The text of the file at `path`, or an error that says why it cannot be read. */
  readonly read: (path: string) => string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The account, asked only once there is a queue to look for and the credentials to ask with. */
  readonly wrangler: () => WranglerPort;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

type Loaded =
  | { readonly ok: true; readonly queues: readonly SubscriberQueue[] }
  | { readonly ok: false; readonly problems: readonly string[] };

const load = (root: string, io: Io): Loaded => {
  const loaded = readServiceFiles(root, io.read);
  return loaded.ok
    ? { ok: true, queues: subscriberQueues(loaded.files.config, loaded.files.subscriptions) }
    : loaded;
};

/** The problems of asking the account about `queues`, or why it could not be asked. */
const askAccount = (queues: readonly SubscriberQueue[], io: Io): string[] => {
  try {
    const wrangler = io.wrangler();
    return missingQueues(queues, (queue) => wrangler.queueExists(queue));
  } catch (error) {
    if (error instanceof PermissionDenied) {
      return ["The API token needs Account, Queues, Read to look for a queue."];
    }
    if (error instanceof WranglerFailed) {
      return [error.message];
    }
    throw error;
  }
};

const countOf = (queues: readonly SubscriberQueue[]): string =>
  `${String(queues.length)} ${queues.length === 1 ? "queue" : "queues"}`;

/** Runs the command with `argv` (the arguments after the script's name) and returns its exit code. */
export const main = (argv: readonly string[], io: Io): number => {
  let root = io.cwd;
  let required: boolean;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        require: { type: "boolean" },
        root: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    });
    if (values.help === true) {
      io.stdout(usage);
      return 0;
    }
    root = resolve(values.root ?? root);
    required = values.require === true;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const loaded = load(root, io);
  if (!loaded.ok) {
    for (const problem of loaded.problems) {
      io.stderr(`check-queues: ${problem}\n`);
    }
    io.stderr("check-queues: FAIL\n");
    return 1;
  }
  if (loaded.queues.length === 0) {
    io.stdout("check-queues: no subscriber is registered, so there is no queue to look for\n");
    return 0;
  }
  const absent = missingCredentials(io.env);
  if (absent.length > 0) {
    const needs = `${absent.join(" and ")} ${absent.length === 1 ? "is" : "are"} not set`;
    if (required) {
      io.stderr(`check-queues: FAIL, ${needs}, so the account cannot be asked\n`);
      return 1;
    }
    io.stdout(`check-queues: skipped, ${needs}, so the account was not asked\n`);
    return 0;
  }
  const problems = askAccount(loaded.queues, io);
  for (const problem of problems) {
    io.stderr(`check-queues: ${problem}\n`);
  }
  if (problems.length > 0) {
    io.stderr(`check-queues: FAIL (${String(problems.length)} of ${countOf(loaded.queues)})\n`);
    return 1;
  }
  io.stdout(`check-queues: ok, ${countOf(loaded.queues)} exist\n`);
  return 0;
};

/** The command's `Io` over the real process: the service at `root`, the environment, files, streams and `wrangler`. */
export const processIo = (root: string): Io => ({
  cwd: root,
  read: (path) => readFileSync(path, "utf8"),
  env: process.env,
  wrangler: () => wranglerPort(wranglerIn(root)),
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
});

/** `service-kit check-queues`: the exit code of `main` over the real process. */
export const run = (argv: readonly string[], root: string): number => main(argv, processIo(root));
