import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { type Database, openDatabase } from "../../src/core/adapters/d1/database.ts";
import { inOrder } from "./in-order.ts";
import { createPgliteD1 } from "./pglite-d1.ts";

const JournalSchema = z.object({ entries: z.array(z.object({ tag: z.string() })) });

const migrationsFolder = join(import.meta.dirname, "..", "fixtures", "service", "migrations", "pg");

/** drizzle-kit writes this between the statements of a migration file, as a SQL comment. */
const breakpoint = "--> statement-breakpoint";

/** The statements of the migrations in the fixture service's `migrations/pg/`, in the order its journal lists them. */
const migrationStatements = (): string[] =>
  JournalSchema.parse(
    JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")),
  )
    .entries.flatMap(({ tag }) =>
      readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8").split(breakpoint),
    )
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");

/** A PGlite database with the Postgres migrations applied, and the D1-shaped database over it. */
export interface PgliteStore {
  readonly pg: PGlite;
  readonly database: Database;
}

/** Starts an in-memory PGlite and applies the fixture's `migrations/pg/` to it, one statement at a time. */
export const startPglite = async (): Promise<PgliteStore> => {
  const pg = new PGlite();
  await pg.waitReady;
  await inOrder(migrationStatements(), (statement) => pg.exec(statement));
  return { pg, database: openDatabase(createPgliteD1(pg)) };
};

/** Empties every table of the `public` schema, so a test starts from none of another's rows. */
export const emptyTables = async (pg: PGlite): Promise<void> => {
  const { rows } = await pg.query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname = 'public'",
  );
  if (rows.length > 0) {
    const names = rows.map(({ tablename }) => `"${tablename}"`).join(", ");
    await pg.exec(`truncate table ${names} restart identity`);
  }
};
