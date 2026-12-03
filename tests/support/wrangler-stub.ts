/**
 * Stands in for `wrangler d1 execute` in the tests of `service-kit admin`: it runs the statement on the
 * SQLite file a test names, so the SQL `service-kit admin` builds is read by a real SQL engine, and it
 * prints what Wrangler prints with `--json`. Like Wrangler it first removes the first `BEGIN
 * TRANSACTION;` and the first `COMMIT;` from the statement (`wrangler-trim.ts`). Run as `node wrangler-stub.ts <config.json> <wrangler
 * arguments>`, which is what the shim `tests/support/admin-run.ts` writes.
 *
 * The config file names the database and the log of calls, and may make the stub misbehave:
 *   failOn   fail with an error, as Wrangler does for bad SQL, when the statement starts with this word
 *   answer   "text" to print something that is not JSON, "failed" for a statement that did not
 *            succeed, or "two" for a result with two statements
 */
import { appendFileSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { trimSqlQuery } from "./wrangler-trim.ts";

const Config = z.object({
  database: z.string(),
  log: z.string(),
  failOn: z.string().optional(),
  answer: z.enum(["text", "failed", "two"]).optional(),
});

const [configPath = "", ...args] = process.argv.slice(2);
const config = Config.parse(JSON.parse(readFileSync(configPath, "utf8")));
appendFileSync(config.log, `${JSON.stringify(args)}\n`);

const statement = args[args.indexOf("--command") + 1] ?? "";

const write = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

if (config.failOn !== undefined && statement.startsWith(config.failOn)) {
  write(
    JSON.stringify({ error: { text: `D1_ERROR: the stub was told to fail ${config.failOn}` } }),
  );
  process.exitCode = 1;
} else if (config.answer === "text") {
  write("Wrangler had something to say that is not JSON.");
} else if (config.answer === "failed") {
  write(JSON.stringify([{ results: [], success: false, meta: {} }]));
} else if (config.answer === "two") {
  const done = { results: [], success: true, meta: {} };
  write(JSON.stringify([done, done]));
} else {
  const database = new DatabaseSync(config.database);
  // Wrangler rewrites the text before it runs it, and so does the stub.
  const results = database.prepare(trimSqlQuery(statement)).all();
  database.close();
  write(JSON.stringify([{ results, success: true, meta: {} }]));
}
