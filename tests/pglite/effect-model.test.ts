import { sql } from "drizzle-orm";
import { assert, asyncProperty } from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { correct, reached, replayEffects, schedules } from "../support/effect-model.ts";
import { d1EffectsHarness, memoryEffectsHarness } from "../support/effects-harness.ts";
import { emptyTables, startPglite } from "../support/pglite.ts";

/**
 * The runs of `formal/ConsumerEffects.tla` on the effects the D1 adapters write, over PGlite: the
 * same schedule is replayed on the memory adapters and on these, and both must keep the model and
 * end with the same rows and the same sends. The `probe` table is made here, as the inbox suite
 * makes it, with a counter column to read its rows in the order they were written.
 */
const { pg, database } = await startPglite();
await pg.exec(
  "create table probe (n bigserial, id text primary key, seq integer not null, deleted integer not null default 0, name text, email text, score integer)",
);

afterAll(async () => {
  await pg.close();
});

const onPglite = async () => {
  await emptyTables(pg);
  return d1EffectsHarness(database, sql`n`);
};

describe("the TLA+ rules of formal/ConsumerEffects.tla, replayed on the D1 adapters over PGlite", () => {
  it("hold for every generated run, and end with the rows and the sends the memory adapters end with", async () => {
    await assert(
      asyncProperty(schedules, async (schedule) => {
        const expected = await replayEffects(memoryEffectsHarness(), schedule, correct);
        const replayed = await replayEffects(await onPglite(), schedule, correct);
        expect(replayed.broken).toEqual([]);
        expect(replayed).toEqual(expected);
      }),
      { numRuns: 150 },
    );
  });

  it.each(reached)("reach the outcome of the model when $label", async ({ schedule, holds }) => {
    const replayed = await replayEffects(await onPglite(), schedule, correct);
    expect(replayed.broken).toEqual([]);
    holds(replayed);
  });
});
