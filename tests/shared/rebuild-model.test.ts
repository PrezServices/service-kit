import { assert, check } from "fast-check";
import { describe, expect, it } from "vitest";
import {
  correct,
  keepsTheModel,
  reached,
  replayRebuild,
  type Schedule,
  variants,
} from "../support/rebuild-model.ts";

const searches = variants.flatMap(([label, design, , expected]) =>
  expected.map((invariant) => [label, invariant, design] as const),
);

describe("the TLA+ rules of formal/Rebuild.tla, replayed on the real rebuild", () => {
  it("hold for every generated run of writes, relays, deliveries, lost acks, prunes and a rebuild", async () => {
    await assert(keepsTheModel(correct), { numRuns: 1500 });
  });

  it.each(reached)("reach the outcome of the model when $label", async ({ schedule, holds }) => {
    const replayed = await replayRebuild(schedule, correct);
    expect(replayed.broken).toEqual([]);
    expect(replayed.copy).toEqual(replayed.held);
    holds(replayed);
  });

  it.each(variants)("hold on the run that breaks %s", async (_label, _design, schedule) => {
    expect((await replayRebuild(schedule, correct)).broken).toEqual([]);
  });

  it.each(variants)("catch %s", async (_label, design, schedule, expected) => {
    const replayed = await replayRebuild(schedule, design);
    expect(replayed.broken).toEqual(expect.arrayContaining([...expected]));
    expect(replayed.copy).not.toEqual(replayed.held);
  });

  it.each(searches)(
    "find %s breaking %s among the generated runs",
    async (_label, invariant, design) => {
      // A search, not a replay: it stops at the first run that breaks the invariant, so a large
      // budget costs nothing when the break is found, and a run that misses it is rare.
      const found = await check(keepsTheModel(design, [invariant]), { numRuns: 40_000 });
      expect(found.failed).toBe(true);
      const counterexample: readonly [Schedule] | null = found.counterexample;
      if (counterexample === null) {
        throw new Error("The variant was not caught.");
      }
      const [schedule] = counterexample;
      expect((await replayRebuild(schedule, design)).broken).toContain(invariant);
    },
  );
});
