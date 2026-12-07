/**
 * Stands in for the Wrangler commands `service-kit bootstrap` runs, against a Cloudflare account kept in
 * a JSON file so a second run sees what the first made. Run as `node bootstrap-stub.ts <config.json>
 * <wrangler arguments>`, which is what the shim `tests/support/bootstrap-run.ts` writes.
 *
 * It also stands in for curl, which the port uses for the two D1 REST calls Wrangler has no command
 * for. `bootstrap-run.ts` writes a second shim that passes `--api` first, and the stub then reads
 * the rest as curl's arguments and its input as the configuration curl would read.
 *
 * The config file names the account file and the log of calls, and may make the stub misbehave:
 *   deny      refuse this command, as the API does for a token without the permission:
 *             "d1 list", "d1 create", "replication get", "replication put", "secret list" or
 *             "secret put"
 *   token     the token a REST call must send in that configuration. Any other gets a 401
 *   accountId the account a REST call must name in its url. Any other gets a 404
 *   invalidToken  refuse every command, as the API does for a token it does not accept: wrangler
 *             prints Authentication error [code: 10000], then Invalid access token [code: 9109],
 *             and the REST API answers 401
 *   failPut   fail `secret put` for this secret name with an error that is not a permission
 *   putThenFail   `secret put` stores the secret, then fails, as a crash after the API call would
 *   noReplicationMode   a GET answers `{"success":true,"result":{}}`, with no read replication mode, as
 *             it does for a database that has never had it set. A PUT still answers with the mode
 *   freePlan  `queues create` refuses a retention of more than a day, as the Workers Free plan does.
 *             The text it prints is the one wrangler 4.168.0 builds for API code 100128; it has not been
 *             observed from a real Free account
 *   createThenFail   `queues create` makes this queue, then fails
 */
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";

const Config = z.object({
  account: z.string(),
  log: z.string(),
  deny: z
    .enum([
      "d1 list",
      "d1 create",
      "replication get",
      "replication put",
      "secret list",
      "secret put",
      "queues info",
      "queues create",
    ])
    .optional(),
  token: z.string().optional(),
  accountId: z.string().optional(),
  freePlan: z.boolean().optional(),
  createThenFail: z.string().optional(),
  invalidToken: z.boolean().optional(),
  failPut: z.string().optional(),
  putThenFail: z.string().optional(),
  noReplicationMode: z.boolean().optional(),
});

const Account = z.object({
  databases: z.array(
    z.object({
      uuid: z.string(),
      name: z.string(),
      /** The location hint the database was created with. */
      location: z.string(),
      /** The read replication mode. A new database has it `disabled`. */
      replication: z.enum(["auto", "disabled"]),
    }),
  ),
  /** Worker name to the secrets it holds, with the values the stub received on its input. */
  workers: z.record(z.string(), z.record(z.string(), z.string())),
  /** Each queue with the retention it was created with. */
  queues: z.array(z.object({ name: z.string(), retentionSeconds: z.number() })),
});

/** The longest the Workers Free plan keeps a message in a queue. */
const freePlanRetentionSeconds = 86_400;

const [configPath = "", ...args] = process.argv.slice(2);
const config = Config.parse(JSON.parse(readFileSync(configPath, "utf8")));
const account = Account.parse(JSON.parse(readFileSync(config.account, "utf8")));
const viaApi = args[0] === "--api";
if (!viaApi) {
  appendFileSync(config.log, `${JSON.stringify(args)}\n`);
}

const fail = (text: string): void => {
  process.stderr.write(`${text}\n`);
  process.exitCode = 1;
};

const save = (): void => {
  writeFileSync(config.account, JSON.stringify(account));
};

const flag = (name: string): string => args[args.indexOf(name) + 1] ?? "";

const command = args.slice(0, 2).join(" ");

/** What the REST API answers, as curl prints it: the body, then a line with the HTTP status. */
const answer = (status: number, body: unknown): void => {
  process.stdout.write(`${JSON.stringify(body)}\n${String(status)}`);
};

const refusal = (code: number, message: string) => ({
  success: false,
  errors: [{ code, message }],
  messages: [],
  result: null,
});

const databaseRoute =
  /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([^/]+)\/d1\/database\/([^/]+)$/u;

/**
 * One call of the D1 REST API, as the arguments the port gives curl and the configuration it gives
 * on input. It is logged as `["curl", method, url]`, with the body last when there is one, and never
 * with the token.
 */
const api = (): void => {
  const method = flag("--request");
  const url = args.at(-1) ?? "";
  const body = args.includes("--data") ? flag("--data") : undefined;
  appendFileSync(
    config.log,
    `${JSON.stringify(body === undefined ? ["curl", method, url] : ["curl", method, url, body])}\n`,
  );
  const sent = readFileSync(0, "utf8").trim();
  const [, accountId, databaseId] = databaseRoute.exec(url) ?? [];
  if (
    config.invalidToken === true ||
    sent !== `header = "Authorization: Bearer ${config.token ?? ""}"`
  ) {
    answer(401, refusal(9109, "Invalid access token"));
    return;
  }
  if (config.deny === (method === "GET" ? "replication get" : "replication put")) {
    answer(403, refusal(10_000, "Authentication error"));
    return;
  }
  const found =
    accountId === config.accountId
      ? account.databases.find((database) => database.uuid === databaseId)
      : undefined;
  if (found === undefined) {
    answer(404, refusal(7404, "The database does not exist"));
    return;
  }
  if (method === "PUT") {
    found.replication = "auto";
    save();
  } else if (config.noReplicationMode === true) {
    answer(200, { success: true, errors: [], messages: [], result: {} });
    return;
  }
  answer(200, {
    success: true,
    errors: [],
    messages: [],
    result: {
      uuid: found.uuid,
      name: found.name,
      running_in_region: found.location.toUpperCase(),
      read_replication: { mode: found.replication },
    },
  });
};

if (viaApi) {
  api();
} else if (config.invalidToken === true) {
  fail(
    "✘ [ERROR] A request to the Cloudflare API (/accounts/abc/d1/database) failed.\n\n  Authentication error [code: 10000]\n\n✘ [ERROR] A request to the Cloudflare API (/accounts) failed.\n\n  Invalid access token [code: 9109]",
  );
} else if (config.deny === command) {
  fail(
    "✘ [ERROR] A request to the Cloudflare API (/accounts/abc/workers) failed.\n\n  Authentication error [code: 10000]",
  );
} else if (command === "d1 list") {
  process.stdout.write(`${JSON.stringify(account.databases, null, 2)}\n`);
} else if (command === "d1 create") {
  const name = args[2] ?? "";
  const hex = createHash("sha256").update(name).digest("hex");
  const uuid = `00000000-0000-4000-8000-${hex.slice(0, 12)}`;
  account.databases.push({ uuid, name, location: flag("--location"), replication: "disabled" });
  save();
  process.stdout.write(`✅ Successfully created DB '${name}'\n`);
} else if (command === "secret list") {
  const worker = flag("--name");
  const held = account.workers[worker];
  if (held === undefined) {
    fail(
      `✘ [ERROR] Worker "${worker}" not found.\n\nIf this is a new Worker, run \`wrangler deploy\` first to create it.`,
    );
  } else {
    process.stdout.write(
      `${JSON.stringify(Object.keys(held).map((name) => ({ name, type: "secret_text" })))}\n`,
    );
  }
} else if (command === "secret put") {
  const name = args[2] ?? "";
  const worker = flag("--name");
  if (config.failPut === name) {
    fail("✘ [ERROR] The stub was told to fail this secret.");
  } else {
    const held = account.workers[worker] ?? {};
    held[name] = readFileSync(0, "utf8");
    account.workers[worker] = held;
    save();
    if (config.putThenFail === name) {
      fail("✘ [ERROR] The connection dropped after the secret was stored.");
    } else {
      process.stdout.write(`✨ Success! Uploaded secret ${name}\n`);
    }
  }
} else if (command === "queues info") {
  const name = args[2] ?? "";
  if (account.queues.some((queue) => queue.name === name)) {
    process.stdout.write(
      `Queue Name: ${name}\nQueue ID: 33333333-3333-4333-8333-333333333333\nNumber of Consumers: 0\n`,
    );
  } else {
    fail(
      `✘ [ERROR] Queue "${name}" does not exist. To create it, run: wrangler queues create ${name}`,
    );
  }
} else if (command === "queues create") {
  const name = args[2] ?? "";
  const retentionSeconds = Number(flag("--message-retention-period-secs"));
  if (config.freePlan === true && retentionSeconds > freePlanRetentionSeconds) {
    fail("✘ [ERROR] The specified queue settings are invalid.");
  } else {
    account.queues.push({ name, retentionSeconds });
    save();
    if (config.createThenFail === name) {
      fail("✘ [ERROR] The connection dropped after the queue was created.");
    } else {
      process.stdout.write(`Created queue '${name}'\n`);
    }
  }
} else {
  fail(`the stub does not know wrangler ${args.join(" ")}`);
}
