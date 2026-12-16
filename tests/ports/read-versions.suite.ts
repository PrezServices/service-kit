import { describe, expect, it } from "vitest";
import type { ReadVersionRow, ReadVersions } from "../../src/core/events/read-versions.ts";

/** How a suite reaches an adapter of the read versions: the port, and nothing else. */
export interface ReadVersionsHarness {
  readonly store: ReadVersions;
}

const created = "probe.created";
const changed = "probe.changed";

const byType = (rows: readonly ReadVersionRow[]) =>
  rows.toSorted((left, right) => left.type.localeCompare(right.type));

export const readVersionsSuite = (name: string, make: () => ReadVersionsHarness): void => {
  describe(`ReadVersions: ${name}`, () => {
    it("has no row for a type nothing was stored for", async () => {
      const { store } = make();
      expect(await store.rows("alpha", [created, changed])).toEqual([]);
      expect(await store.rows("alpha", [])).toEqual([]);
    });

    it("gives back the version it saved, with no cursor", async () => {
      const { store } = make();
      await store.save("alpha", [{ type: created, version: 2 }]);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: 2, pending: undefined },
      ]);
    });

    it("gives back the cursor it kept, with no saved version for a type that has none", async () => {
      const { store } = make();
      await store.keep("alpha", [{ type: created, version: 2 }], 40);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: undefined, pending: { version: 2, after: 40 } },
      ]);
    });

    it("keeps the cursor beside the saved version without changing it, and replaces an earlier cursor", async () => {
      const { store } = make();
      await store.save("alpha", [{ type: created, version: 1 }]);
      await store.keep("alpha", [{ type: created, version: 2 }], 500);
      await store.keep("alpha", [{ type: created, version: 2 }], 120);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: 1, pending: { version: 2, after: 120 } },
      ]);
    });

    it("keeps a cursor past the 32 bits of an integer", async () => {
      const { store } = make();
      const after = 2 ** 31 + 1;
      await store.keep("alpha", [{ type: created, version: 2 }], after);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: undefined, pending: { version: 2, after } },
      ]);
    });

    it("clears the cursor when it saves the version", async () => {
      const { store } = make();
      await store.keep("alpha", [{ type: created, version: 2 }], 500);
      await store.save("alpha", [{ type: created, version: 2 }]);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: 2, pending: undefined },
      ]);
    });

    it("never lowers a saved version, and clears the cursor all the same", async () => {
      const { store } = make();
      await store.save("alpha", [{ type: created, version: 3 }]);
      await store.keep("alpha", [{ type: created, version: 2 }], 7);
      await store.save("alpha", [{ type: created, version: 2 }]);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: 3, pending: undefined },
      ]);
    });

    it("raises a saved version", async () => {
      const { store } = make();
      await store.save("alpha", [{ type: created, version: 1 }]);
      await store.save("alpha", [{ type: created, version: 2 }]);
      expect((await store.rows("alpha", [created]))[0]?.saved).toBe(2);
    });

    it("stores every read it is given, and gives back only the types it is asked for", async () => {
      const { store } = make();
      await store.save("alpha", [
        { type: created, version: 2 },
        { type: changed, version: 3 },
      ]);
      await store.keep(
        "alpha",
        [
          { type: created, version: 4 },
          { type: changed, version: 4 },
        ],
        9,
      );
      expect(byType(await store.rows("alpha", [created, changed]))).toEqual([
        { type: changed, saved: 3, pending: { version: 4, after: 9 } },
        { type: created, saved: 2, pending: { version: 4, after: 9 } },
      ]);
      expect(await store.rows("alpha", [changed])).toEqual([
        { type: changed, saved: 3, pending: { version: 4, after: 9 } },
      ]);
    });

    it("keeps each source on its own", async () => {
      const { store } = make();
      await store.save("alpha", [{ type: created, version: 2 }]);
      await store.keep("beta", [{ type: created, version: 3 }], 5);
      expect(await store.rows("alpha", [created])).toEqual([
        { type: created, saved: 2, pending: undefined },
      ]);
      expect(await store.rows("beta", [created])).toEqual([
        { type: created, saved: undefined, pending: { version: 3, after: 5 } },
      ]);
    });

    it("stores nothing for no reads", async () => {
      const { store } = make();
      await store.save("alpha", []);
      await store.keep("alpha", [], 3);
      expect(await store.rows("alpha", [created])).toEqual([]);
    });
  });
};
