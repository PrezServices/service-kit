import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { apiKeys } from "../../src/core/adapters/d1/schema.ts";
import { createWorkersRateLimit } from "../../src/core/adapters/workers/rate-limit.ts";
import { rateLimitSuite } from "../ports/rate-limit.suite.ts";
import { d1PortSuites } from "../support/d1-port-suites.ts";
import { applyMigrations, config, database, emptyTables, inFreshWindow } from "./support/d1.ts";

/**
 * The table the inbox suite writes to. A subscriber creates its projection tables in its own
 * migrations, so the kit's migrations hold none, and the suite creates one of its own.
 */
const createProbeTable = sql`create table if not exists probe (id text primary key, seq integer not null, deleted integer not null default 0, name text, email text, score integer)`;

beforeAll(async () => {
  await applyMigrations();
  await database.run(createProbeTable);
});
beforeEach(async () => {
  await emptyTables();
  await database.run(sql`delete from probe`);
});

d1PortSuites("d1", { database, probeOrder: sql`rowid` });

let run = 0;

rateLimitSuite("the Workers binding", 20, async () => {
  // The binding counts in windows of the wall clock, so a test that straddles two would see its
  // count start again part way through.
  await inFreshWindow();
  run += 1;
  const rateLimit = createWorkersRateLimit(config.rateLimit);
  const namespace = `suite-${Date.now()}-${run}`;
  return { allow: (key) => rateLimit.allow(`${namespace}:${key}`) };
});

describe("the d1 adapters", () => {
  it("run in workerd, against the tables the migrations create", async () => {
    expect(await database.select().from(apiKeys)).toEqual([]);
  });
});
