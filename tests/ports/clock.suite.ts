import { describe, expect, it } from "vitest";
import type { Clock } from "../../src/core/jobs/clock.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";

export const clockSuite = (name: string, make: () => Clock): void => {
  describe(`Clock: ${name}`, () => {
    it("reads an ISO 8601 UTC timestamp", () => {
      const reading = make().now();
      expect(TimestampSchema.safeParse(reading).success).toBe(true);
      expect(reading.endsWith("Z")).toBe(true);
    });

    it("never reads earlier than it did before", () => {
      const clock = make();
      const readings = Array.from({ length: 50 }, () => Date.parse(clock.now()));
      expect(readings).toEqual(readings.toSorted((left, right) => left - right));
    });
  });
};
