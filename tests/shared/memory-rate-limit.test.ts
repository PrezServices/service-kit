import { assert, asyncProperty, integer } from "fast-check";
import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryRateLimit } from "../../src/core/adapters/memory/rate-limit.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { repeated } from "../support/repeated.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const build = (options: { readonly limit?: number; readonly windowMs?: number } = {}) => {
  const clock = createManualClock(start);
  return { clock, rateLimit: createMemoryRateLimit({ clock, ...options }) };
};

const attempts = async (
  rateLimit: { allow(key: string): Promise<boolean> },
  key: string,
  times: number,
): Promise<boolean[]> => {
  const answers: boolean[] = [];
  const from = async (count: number): Promise<void> => {
    if (count < times) {
      answers.push(await rateLimit.allow(key));
      await from(count + 1);
    }
  };
  await from(0);
  return answers;
};

describe("the memory rate limit, 20 attempts in a minute unless told otherwise", () => {
  it("lets 20 attempts through and refuses the 21st", async () => {
    const { rateLimit } = build();
    const answers = await attempts(rateLimit, "caller", 21);
    expect(answers.slice(0, 20)).toEqual(repeated(20, true));
    expect(answers[20]).toBe(false);
  });

  it("refuses the 21st attempt 59.999 seconds after the first", async () => {
    const { clock, rateLimit } = build();
    await attempts(rateLimit, "caller", 20);
    clock.advance(59_999);
    expect(await rateLimit.allow("caller")).toBe(false);
  });

  it("lets an attempt through exactly 60 seconds after the window opened", async () => {
    const { clock, rateLimit } = build();
    await attempts(rateLimit, "caller", 21);
    clock.advance(60_000);
    expect(await rateLimit.allow("caller")).toBe(true);
  });

  it("opens the window at the key's first attempt, not at the clock's start", async () => {
    const { clock, rateLimit } = build();
    clock.advance(45_000);
    await attempts(rateLimit, "caller", 20);
    clock.advance(59_999);
    expect(await rateLimit.allow("caller")).toBe(false);
    clock.advance(1);
    expect(await rateLimit.allow("caller")).toBe(true);
  });

  it("does not move the window when an attempt is refused", async () => {
    const { clock, rateLimit } = build();
    await attempts(rateLimit, "caller", 20);
    clock.advance(30_000);
    await attempts(rateLimit, "caller", 5);
    clock.advance(30_000);
    expect(await rateLimit.allow("caller")).toBe(true);
  });

  it("counts a fresh window from zero", async () => {
    const { clock, rateLimit } = build();
    await attempts(rateLimit, "caller", 21);
    clock.advance(60_000);
    const answers = await attempts(rateLimit, "caller", 21);
    expect(answers.filter(Boolean)).toHaveLength(20);
    expect(answers[20]).toBe(false);
  });

  it("keeps one window for each key", async () => {
    const { clock, rateLimit } = build();
    await attempts(rateLimit, "caller-a", 20);
    clock.advance(10_000);
    expect(await rateLimit.allow("caller-b")).toBe(true);
    expect(await rateLimit.allow("caller-a")).toBe(false);
  });

  it("takes the limit and the window it is given", async () => {
    const { clock, rateLimit } = build({ limit: 2, windowMs: 1000 });
    expect(await attempts(rateLimit, "caller", 3)).toEqual([true, true, false]);
    clock.advance(999);
    expect(await rateLimit.allow("caller")).toBe(false);
    clock.advance(1);
    expect(await rateLimit.allow("caller")).toBe(true);
  });

  it("lets through exactly the limit in any window, for any limit and any number of attempts", async () => {
    await assert(
      asyncProperty(
        integer({ min: 1, max: 30 }),
        integer({ min: 0, max: 60 }),
        async (limit, times) => {
          const { rateLimit } = build({ limit });
          const answers = await attempts(rateLimit, "caller", times);
          expect(answers.filter(Boolean)).toHaveLength(Math.min(limit, times));
        },
      ),
    );
  });
});
