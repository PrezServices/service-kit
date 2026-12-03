import { sql } from "drizzle-orm";
import { afterAll, beforeEach } from "vitest";
import { d1PortSuites } from "../support/d1-port-suites.ts";
import { emptyTables, startPglite } from "../support/pglite.ts";

/**
 * The port suites that run on the D1 adapters in workerd, run here on the same adapters over
 * PGlite, which is Postgres. The tables come from the fixture service's `migrations/pg/`, so this also shows that the
 * Postgres migrations hold what the adapters read and write.
 *
 * The suite for the inbox writes to a table a subscriber would own, so one is made here, with a
 * counter column to read its rows back in the order they were written, which Postgres has no
 * `rowid` for.
 */
const { pg, database } = await startPglite();
await pg.exec(
  "create table probe (n bigserial, id text primary key, seq integer not null, deleted integer not null default 0, name text, email text, score integer)",
);

afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  await emptyTables(pg);
});

d1PortSuites("pglite", { database, probeOrder: sql`n` });
