import { assert, check } from "fast-check";
import { describe, expect, it } from "vitest";
import {
  correct,
  keepsTheModel,
  reached,
  replayEffects,
  type Schedule,
  variants,
} from "../support/effect-model.ts";
import { memoryEffectsHarness } from "../support/effects-harness.ts";

const fresh = () => Promise.resolve(memoryEffectsHarness());

const searches = variants.flatMap(([label, design, , expected]) =>
  expected.map((invariant) => [label, invariant, design] as const),
);

describe("the TLA+ rules of formal/ConsumerEffects.tla, replayed on the real inbox, relay and sender", () => {
  it("hold for every generated run of deliveries, relay runs, a target down and back, lost answers, crashes, redrives and rebuilds", async () => {
    await assert(keepsTheModel(fresh, correct), { numRuns: 1500 });
  });

  it.each(reached)("reach the outcome of the model when $label", async ({ schedule, holds }) => {
    const replayed = await replayEffects(await fresh(), schedule, correct);
    expect(replayed.broken).toEqual([]);
    expect(replayed.rows.map((row) => row.status)).toEqual(replayed.rows.map(() => "sent"));
    holds(replayed);
  });

  it.each(variants)("hold on the run that breaks %s", async (_label, _design, schedule) => {
    expect((await replayEffects(await fresh(), schedule, correct)).broken).toEqual([]);
  });

  it.each(variants)("catch %s", async (_label, design, schedule, expected) => {
    const replayed = await replayEffects(await fresh(), schedule, design);
    expect(replayed.broken).toEqual(expect.arrayContaining([...expected]));
  });

  it.each(searches)(
    "find %s breaking %s among the generated runs",
    async (_label, invariant, design) => {
      // A search, not a replay: it stops at the first run that breaks the invariant.
      const found = await check(keepsTheModel(fresh, design, [invariant]), { numRuns: 5000 });
      expect(found.failed).toBe(true);
      const counterexample: readonly [Schedule] | null = found.counterexample;
      if (counterexample === null) {
        throw new Error("The variant was not caught.");
      }
      const [schedule] = counterexample;
      expect((await replayEffects(await fresh(), schedule, design)).broken).toContain(invariant);
    },
  );
});
