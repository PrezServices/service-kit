import { array, assert, integer, property } from "fast-check";
import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds } from "../../src/core/shared/ids.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const decodeTime = (id: string): number =>
  Array.from(id.slice(0, 10)).reduce(
    (total, character) => total * 32 + alphabet.indexOf(character),
    0,
  );

const fixedBytes = (value: number) => (length: number) => new Uint8Array(length).fill(value);

describe("an id", () => {
  it("is 26 Crockford base32 characters whose first 10 are the clock in milliseconds", () => {
    const clock = createManualClock(start);
    const id = createIds(clock, fixedBytes(7)).next();
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/u);
    expect(decodeTime(id)).toBe(Date.parse(start));
  });

  it("is the 80 random bits in the last 16 characters", () => {
    const clock = createManualClock(start);
    expect(createIds(clock, fixedBytes(0)).next().slice(10)).toBe("0000000000000000");
    expect(createIds(clock, fixedBytes(255)).next().slice(10)).toBe("ZZZZZZZZZZZZZZZZ");
  });

  it("asks for 10 random bytes", () => {
    const asked: number[] = [];
    const clock = createManualClock(start);
    createIds(clock, (length) => {
      asked.push(length);
      return new Uint8Array(length);
    }).next();
    expect(asked).toEqual([10]);
  });

  it("sorts in the order it was made, whatever the clock does", () => {
    const step = integer({ min: -3, max: 3 });
    assert(
      property(
        array(step, { minLength: 1, maxLength: 60 }),
        array(integer({ min: 0, max: 255 }), { minLength: 10, maxLength: 10 }),
        (steps, bytes) => {
          const clock = createManualClock(start);
          const ids = createIds(clock, () => Uint8Array.from(bytes));
          const made = steps.map((milliseconds) => {
            clock.advance(milliseconds);
            return ids.next();
          });
          expect(made).toEqual(made.toSorted((left, right) => (left < right ? -1 : 1)));
          expect(new Set(made).size).toBe(made.length);
        },
      ),
    );
  });

  it("counts up from the last id inside one millisecond", () => {
    const clock = createManualClock(start);
    const ids = createIds(clock, fixedBytes(0));
    expect([ids.next().slice(10), ids.next().slice(10), ids.next().slice(10)]).toEqual([
      "0000000000000000",
      "0000000000000001",
      "0000000000000002",
    ]);
  });

  it("draws new random bits each new millisecond", () => {
    const calls: number[] = [];
    const clock = createManualClock(start);
    const ids = createIds(clock, (length) => {
      calls.push(calls.length + 1);
      return new Uint8Array(length).fill(calls.length);
    });
    const first = ids.next();
    clock.advance(1);
    const second = ids.next();
    expect(second.slice(10)).not.toBe(first.slice(10));
    expect(decodeTime(second)).toBe(decodeTime(first) + 1);
  });

  it("refuses to wrap after 2^80 ids in one millisecond", () => {
    const clock = createManualClock(start);
    const ids = createIds(clock, fixedBytes(255));
    ids.next();
    expect(() => ids.next()).toThrow(new RangeError("More than 2^80 ids in one millisecond."));
  });

  it("takes the first id at the epoch from the random bytes, not from the counter", () => {
    const clock = createManualClock(TimestampSchema.parse("1970-01-01T00:00:00.000Z"));
    const id = createIds(clock, fixedBytes(255)).next();
    expect(id).toBe(`0000000000${"Z".repeat(16)}`);
  });
});
