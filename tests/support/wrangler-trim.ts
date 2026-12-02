/**
 * What `wrangler d1 execute` does to the SQL text before it reaches D1, copied from
 * `d1-trimmer.ts` of workers-utils as bundled in wrangler 4.168.0. It looks at the whole text and
 * knows nothing about string literals, so a value that holds `BEGIN TRANSACTION;` loses it.
 * `tests/wrangler-trim.test.ts` fails when the installed wrangler's source stops matching this.
 */
export const trimSqlQuery = (sql: string): string => {
  if (!sql.includes("BEGIN TRANSACTION")) {
    return sql;
  }
  const trimmed = sql.replace("BEGIN TRANSACTION;", "").replace("COMMIT;", "");
  if (trimmed.includes("BEGIN TRANSACTION")) {
    throw new Error(
      "Wrangler could not process the provided SQL file, as it contains several transactions.",
    );
  }
  return trimmed;
};
