import { describe, expect, it } from "vitest";
import type { Ids } from "../../src/core/shared/ids.ts";

export const idsSuite = (name: string, make: () => Ids): void => {
  describe(`Ids: ${name}`, () => {
    it("makes ULIDs", () => {
      expect(make().next()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/u);
    });

    it("never repeats an id and sorts them in the order they were made", () => {
      const ids = make();
      const made = Array.from({ length: 1000 }, () => ids.next());
      expect(new Set(made).size).toBe(1000);
      expect(made).toEqual(made.toSorted((left, right) => (left < right ? -1 : 1)));
    });
  });
};
