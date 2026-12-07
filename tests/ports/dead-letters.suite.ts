import { describe, expect, it } from "vitest";
import type { DeadLetter, DeadLetters } from "../../src/core/events/dead-letters.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";

/** How a suite reaches an adapter of the dead letters: the port, and a read of what it stored. */
export interface DeadLettersHarness {
  readonly deadLetters: DeadLetters;
  readonly letters: () => Promise<readonly DeadLetter[]>;
}

const first = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const later = TimestampSchema.parse("2026-11-27T12:00:09.000Z");
const eventA = UlidSchema.parse("01JE00000000000000000000A1");
const eventB = UlidSchema.parse("01JE00000000000000000000B2");

const letter = (
  source: string,
  eventId: DeadLetter["eventId"],
  recordedAt: DeadLetter["recordedAt"] = first,
): DeadLetter => ({ source, eventId, recordedAt });

const byEvent = (letters: readonly DeadLetter[]) =>
  letters.toSorted((left, right) => left.eventId.localeCompare(right.eventId));

export const deadLettersSuite = (name: string, make: () => DeadLettersHarness): void => {
  describe(`DeadLetters: ${name}`, () => {
    it("records an event with the time it was recorded", async () => {
      const { deadLetters, letters } = make();
      expect(await deadLetters.record(letter("alpha", eventA))).toBe("recorded");
      expect(await letters()).toEqual([letter("alpha", eventA)]);
    });

    it("keeps the first record of an event when it is recorded again, and says it knew it", async () => {
      const { deadLetters, letters } = make();
      await deadLetters.record(letter("alpha", eventA, first));
      expect(await deadLetters.record(letter("alpha", eventA, later))).toBe("known");
      expect(await letters()).toEqual([letter("alpha", eventA, first)]);
    });

    it("records each event of a source on its own", async () => {
      const { deadLetters, letters } = make();
      expect(await deadLetters.record(letter("alpha", eventA))).toBe("recorded");
      expect(await deadLetters.record(letter("alpha", eventB, later))).toBe("recorded");
      expect(byEvent(await letters())).toEqual([
        letter("alpha", eventA),
        letter("alpha", eventB, later),
      ]);
    });

    it("tells the same event id from two sources apart", async () => {
      const { deadLetters, letters } = make();
      expect(await deadLetters.record(letter("alpha", eventA))).toBe("recorded");
      expect(await deadLetters.record(letter("beta", eventA))).toBe("recorded");
      expect(await letters()).toHaveLength(2);
    });

    it("stores one row when the same event is recorded at once, and each caller is told what became of its own", async () => {
      const { deadLetters, letters } = make();
      const answers = await Promise.all([
        deadLetters.record(letter("alpha", eventA)),
        deadLetters.record(letter("alpha", eventA, later)),
        deadLetters.record(letter("alpha", eventA)),
      ]);
      expect(answers.toSorted()).toEqual(["known", "known", "recorded"]);
      expect(await letters()).toHaveLength(1);
    });
  });
};
