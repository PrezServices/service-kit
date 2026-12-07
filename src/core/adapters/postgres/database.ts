import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

/**
 * What an adapter needs of Postgres: Drizzle's query builder over any driver, so the adapters read
 * the same over node-postgres, postgres.js, Hyperdrive or PGlite.
 */
// biome-ignore lint/suspicious/noExplicitAny: each driver names its own schema types, which no adapter reads.
export type Postgres = PgDatabase<PgQueryResultHKT, any, any>;

/** An open transaction. It takes the same queries as the database. */
export type PostgresTransaction = Parameters<Parameters<Postgres["transaction"]>[0]>[0];
