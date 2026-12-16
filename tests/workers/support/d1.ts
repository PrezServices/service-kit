import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { type D1Binding, openDatabase } from "../../../src/core/adapters/d1/database.ts";
import {
  apiKeys,
  deadLetters,
  deliveries,
  effects,
  inbox,
  outbox,
  prunedThrough,
  readVersions,
  webhookClaims,
  webhookLog,
} from "../../../src/core/adapters/d1/schema.ts";
import type { RateLimitBinding } from "../../../src/core/adapters/workers/rate-limit.ts";

const MigrationsSchema = z.array(z.object({ name: z.string(), queries: z.array(z.string()) }));

const hasMethods =
  (names: readonly string[]) =>
  (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    names.every((name) => typeof Reflect.get(value, name) === "function");

const EnvSchema = z.object({
  DB: z.custom<D1Binding>(hasMethods(["prepare", "batch"])),
  TEST_RATE_LIMIT: z.custom<RateLimitBinding>(hasMethods(["limit"])),
});

/** The bindings `tests/workers/wrangler.jsonc` declares: the D1 database and the rate-limit binding. */
export const config = (() => {
  const parsed = EnvSchema.parse(env);
  return { db: parsed.DB, rateLimit: parsed.TEST_RATE_LIMIT };
})();

export const database = openDatabase(config.db);

const migrations = () => MigrationsSchema.parse(env["TEST_MIGRATIONS"]);

/** Creates the tables the way `wrangler d1 migrations apply` does, from the fixture service's `migrations/d1/`. */
export const applyMigrations = (): Promise<void> => applyD1Migrations(config.db, migrations());

/**
 * Workerd keeps one database for all the tests of a file, so each test starts from empty tables.
 * The outbox numbers a row as one above the highest `pos` or the pos it was pruned through, so an empty outbox and no prune start at 1 again.
 */
export const emptyTables = async (): Promise<void> => {
  await database.delete(apiKeys);
  await database.delete(deliveries);
  await database.delete(effects);
  await database.delete(inbox);
  await database.delete(deadLetters);
  await database.delete(outbox);
  await database.delete(prunedThrough);
  await database.delete(readVersions);
  await database.delete(webhookLog);
  await database.delete(webhookClaims);
};

const windowMs = 60_000;
const margin = 4000;

/**
 * Waits for the next minute when this one is nearly over. The rate-limit binding counts in windows
 * that start on the minute of the wall clock, so a test that sends 21 requests could otherwise
 * straddle two windows and see the 21st let in.
 */
export const inFreshWindow = async (): Promise<void> => {
  const into = Date.now() % windowMs;
  if (into > windowMs - margin) {
    await new Promise((resolve) => {
      setTimeout(resolve, windowMs - into + 50);
    });
  }
};
