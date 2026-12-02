import { z } from "zod";
import { type Api, curlApi } from "./cloudflare-api.ts";
import { PermissionDenied } from "./permission-denied.ts";
import { WorkersPaidRequired } from "./workers-paid-required.ts";
import type { Ran, Runner } from "./wrangler.ts";

/**
 * The few things `make bootstrap` asks of Cloudflare, as a port. The adapter below runs the
 * project's own Wrangler, which finds the account and token in the environment. A test gives the
 * steps a fake, so no step needs a Cloudflare account to be tested.
 */

export interface Database {
  readonly id: string;
  readonly name: string;
}

export interface WranglerPort {
  /** Every D1 database in the account. */
  listDatabases(): readonly Database[];
  /** Creates an empty D1 database called `name`, its primary placed at the location hint `location`. */
  createDatabase(name: string, location: string): void;
  /**
   * The read replication mode of the database with this id: `auto` when it is on, and `undefined` when
   * the API reports none, as for a database that has never had it set.
   */
  readReplication(databaseId: string): string | undefined;
  /** Turns read replication on for the database with this id. */
  enableReadReplication(databaseId: string): void;
  /** The names of the secrets set on the Worker. None when the Worker does not exist yet. */
  listSecrets(worker: string): readonly string[];
  /** Sets the secret `name` on `worker`. The value never leaves the call but for Wrangler's input. */
  putSecret(worker: string, name: string, value: string): void;
  /** Whether the account has a queue called exactly `name`. */
  queueExists(name: string): boolean;
  /**
   * Creates the queue `name`, which keeps a message for `retentionSeconds`. Throws `WorkersPaidRequired`
   * when the account's plan cannot keep a message that long.
   */
  createQueue(name: string, retentionSeconds: number): void;
}

/**
 * Wrangler failed for a reason that is not a missing permission. The message says what it said, or
 * what that means when it said the token is not accepted.
 */
export class WranglerFailed extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WranglerFailed";
  }
}

/**
 * What Wrangler prints for a token Cloudflare does not accept (invalid, revoked, expired or
 * mistyped): `Invalid access token [code: 9109]`. Wrangler 4.168.0 prints it after the very words a
 * missing permission gets, `Authentication error [code: 10000]`, so `stdoutOf` looks for this first.
 * No permission fixes such a token. It matches the words and not the code, because Cloudflare also
 * uses 9109 for "Unauthorized to access requested resource" on a token it accepts.
 */
const invalidTokenSignature = /Invalid access token/iu;

/** What bootstrap says of a token Cloudflare does not accept. It names no permission. */
const invalidTokenMessage =
  "Cloudflare does not accept CLOUDFLARE_API_TOKEN. Check that it is the whole token and has not been revoked or expired.";

/**
 * What Wrangler prints when the API answers 403 for a token it accepts: the Cloudflare error 10000,
 * "Authentication error", which Wrangler shows as `[code: 10000]` (`cfetch` in
 * `wrangler-dist/cli.js`, `renderError`), or a bare "Forbidden". A token the API does not accept
 * prints these too, so output that also carries `invalidTokenSignature` is not a missing
 * permission, and `stdoutOf` tests it first.
 */
const permissionSignature = /\[code: 10000\]|Authentication error|Forbidden/iu;

/** `wrangler secret list` on a Worker that was never deployed or given a secret. */
const workerNotFound = /Worker "[^"\n]*"[^\n]* not found\./u;

/**
 * What `wrangler queues create` prints when the Queues API refuses the queue's settings: Cloudflare
 * error 100128, which Wrangler 4.168.0 turns into "The specified queue settings are invalid." The
 * only setting bootstrap passes besides the name is the retention, which the CLI has already held
 * to 60 to 1209600 seconds, so the one settings error left is the Free plan's cap of 86400 (the
 * `--message-retention-period-secs` help says so). This is read from Wrangler's source: no Workers
 * Free account was asked, so the exact text of its answer is not observed.
 */
const retentionRefusedSignature = /The specified queue settings are invalid|\[code: 100128\]/iu;

/** The line `wrangler queues info` starts with, which names the queue it found. */
const queueNameLine = /^Queue Name: (\S+)\s*$/mu;

const tail = (text: string): string => {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.slice(-6).join(" ").slice(0, 600);
};

/** The run's output when Wrangler succeeded, otherwise the error that says why not. */
const stdoutOf = (run: Ran, what: string): string => {
  if (run.error !== undefined) {
    throw new WranglerFailed(`could not start wrangler: ${run.error.message}`);
  }
  if (run.status === 0) {
    return run.stdout;
  }
  const said = `${run.stderr}\n${run.stdout}`;
  if (invalidTokenSignature.test(said)) {
    throw new WranglerFailed(invalidTokenMessage);
  }
  if (permissionSignature.test(said)) {
    throw new PermissionDenied();
  }
  const status = run.status === null ? "was stopped" : `exited ${String(run.status)}`;
  throw new WranglerFailed(`wrangler ${what} ${status}: ${tail(said)}`);
};

/**
 * What the D1 API answers for a database: `result.read_replication.mode`. Read from the API
 * reference, since no Wrangler command shows it. A database that has never had read replication set
 * may carry no `read_replication`, or no mode in it, and that is not an answer that went wrong: the
 * mode is then `undefined`, which is not `auto`.
 */
const Replication = z.object({
  result: z.looseObject({
    read_replication: z.looseObject({ mode: z.string().min(1).optional() }).optional(),
  }),
});

const ApiErrors = z.object({ errors: z.array(z.looseObject({ message: z.string() })) });

const apiBase = "https://api.cloudflare.com/client/v4";
const tokenVariable = "CLOUDFLARE_API_TOKEN";
const accountVariable = "CLOUDFLARE_ACCOUNT_ID";

const Databases = z.array(z.looseObject({ uuid: z.string().min(1), name: z.string().min(1) }));
const Secrets = z.array(z.looseObject({ name: z.string().min(1) }));

const parseJson = (text: string, what: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new WranglerFailed(`wrangler ${what} printed something that is not JSON.`);
  }
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The messages the API put in a failed answer, or the end of the answer when it has none. */
const apiMessage = (body: string): string => {
  const parsed = ApiErrors.safeParse(safeJson(body));
  const messages = parsed.success ? parsed.data.errors.map((error) => error.message) : [];
  return messages.length > 0 ? messages.join("; ") : tail(body);
};

const noReplicationMode = (method: "GET" | "PUT"): WranglerFailed =>
  new WranglerFailed(
    `the Cloudflare API answered ${method} d1/database without a read replication mode.`,
  );

/**
 * The read replication mode that the D1 API answers to `method` on the database `id`, `undefined`
 * when it answers none, or why it did not answer. A 403 is what a token without Account, D1, Edit
 * gets, so it throws `PermissionDenied`. So does a missing token or account id, which says what is
 * missing and calls nothing. A 401, or the words of a token Cloudflare does not accept, name the
 * token and no permission.
 */
const replicationOf = (
  api: Api,
  env: Readonly<Record<string, string | undefined>>,
  method: "GET" | "PUT",
  id: string,
): string | undefined => {
  const token = env[tokenVariable] ?? "";
  const account = env[accountVariable] ?? "";
  const unset = [
    ...(token === "" ? [tokenVariable] : []),
    ...(account === "" ? [accountVariable] : []),
  ];
  if (unset.length > 0) {
    throw new PermissionDenied(
      `${unset.join(" and ")} ${unset.length === 1 ? "is" : "are"} not set`,
    );
  }
  const answer = api({
    method,
    url: `${apiBase}/accounts/${encodeURIComponent(account)}/d1/database/${encodeURIComponent(id)}`,
    token,
    body: method === "PUT" ? JSON.stringify({ read_replication: { mode: "auto" } }) : undefined,
  });
  if (answer.error !== undefined) {
    throw new WranglerFailed(`could not call the Cloudflare API: ${answer.error.message}`);
  }
  if (answer.status === 401 || invalidTokenSignature.test(answer.body)) {
    throw new WranglerFailed(invalidTokenMessage);
  }
  if (answer.status === 403) {
    throw new PermissionDenied();
  }
  if (answer.status !== 200) {
    throw new WranglerFailed(
      `the Cloudflare API answered ${String(answer.status)} to ${method} d1/database: ${apiMessage(answer.body)}`,
    );
  }
  const parsed = Replication.safeParse(safeJson(answer.body));
  if (!parsed.success) {
    throw noReplicationMode(method);
  }
  return parsed.data.result.read_replication?.mode;
};

/**
 * The port over the project's Wrangler and the D1 REST API. `run` is `wranglerIn(root)` and `api` is
 * `curlApi()`, and a test may pass others. `env` holds the token and account id the API calls use.
 */
export const wranglerPort = (
  run: Runner,
  api: Api = curlApi(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): WranglerPort => ({
  listDatabases: () => {
    const what = "d1 list --json";
    const parsed = Databases.safeParse(
      parseJson(stdoutOf(run(["d1", "list", "--json"], true), what), what),
    );
    if (!parsed.success) {
      throw new WranglerFailed(`wrangler ${what} printed no list of databases.`);
    }
    return parsed.data.map((database) => ({ id: database.uuid, name: database.name }));
  },

  createDatabase: (name, location) => {
    stdoutOf(run(["d1", "create", name, "--location", location], true), "d1 create");
  },

  readReplication: (databaseId) => replicationOf(api, env, "GET", databaseId),

  enableReadReplication: (databaseId) => {
    const mode = replicationOf(api, env, "PUT", databaseId);
    if (mode === undefined) {
      throw noReplicationMode("PUT");
    }
    if (mode !== "auto") {
      throw new WranglerFailed(
        `the Cloudflare API left read replication at ${mode} after it was asked for auto.`,
      );
    }
  },

  listSecrets: (worker) => {
    const what = "secret list";
    const ran = run(["secret", "list", "--name", worker, "--format", "json"], true);
    if (ran.status !== 0 && ran.error === undefined && workerNotFound.test(ran.stderr)) {
      return [];
    }
    const parsed = Secrets.safeParse(parseJson(stdoutOf(ran, what), what));
    if (!parsed.success) {
      throw new WranglerFailed(`wrangler ${what} printed no list of secrets.`);
    }
    return parsed.data.map((secret) => secret.name);
  },

  putSecret: (worker, name, value) => {
    stdoutOf(run(["secret", "put", name, "--name", worker], true, value), "secret put");
  },

  queueExists: (name) => {
    const ran = run(["queues", "info", name], true);
    const said = `${ran.stderr}\n${ran.stdout}`;
    if (
      ran.status !== 0 &&
      ran.error === undefined &&
      said.includes(`Queue "${name}" does not exist.`)
    ) {
      return false;
    }
    const found = queueNameLine.exec(stdoutOf(ran, "queues info"))?.[1];
    if (found === undefined) {
      throw new WranglerFailed("wrangler queues info printed no queue name.");
    }
    // The API looks a queue up by a name filter, so it may hand back another queue whose name
    // contains this one. Only the queue called exactly `name` is the one asked for.
    return found === name;
  },

  createQueue: (name, retentionSeconds) => {
    const ran = run(
      ["queues", "create", name, "--message-retention-period-secs", String(retentionSeconds)],
      true,
    );
    if (
      ran.status !== 0 &&
      ran.error === undefined &&
      retentionRefusedSignature.test(`${ran.stderr}\n${ran.stdout}`)
    ) {
      throw new WorkersPaidRequired(retentionSeconds);
    }
    stdoutOf(ran, "queues create");
  },
});
