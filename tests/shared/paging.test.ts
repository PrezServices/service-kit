import { assert, integer, property } from "fast-check";
import { describe, expect, it } from "vitest";
import { toPage } from "../../src/core/http/paging.ts";

const rows = (count: number): { id: string }[] =>
  Array.from({ length: count }, (_value, index) => ({ id: `row-${index}` }));

describe("toPage", () => {
  it.each([
    [0, 3, 0, null],
    [2, 3, 2, null],
    [3, 3, 3, null],
    [4, 3, 3, "row-2"],
    [10, 3, 3, "row-2"],
    [1, 1, 1, null],
    [2, 1, 1, "row-0"],
  ])("%i rows read for a page of %i keeps %i and the cursor is %s", (read, size, kept, cursor) => {
    const page = toPage(rows(read), size);
    expect(page.items).toHaveLength(kept);
    expect(page.nextCursor).toBe(cursor);
  });

  it("keeps nothing and has no cursor for a page of 0 rows", () => {
    expect(toPage(rows(3), 0)).toEqual({ items: [], nextCursor: null });
  });

  it("keeps the first rows in order, never more than a page, and a cursor only when a row was left over", () => {
    assert(
      property(integer({ min: 0, max: 200 }), integer({ min: 1, max: 60 }), (read, size) => {
        const source = rows(read);
        const page = toPage(source, size);
        expect(page.items).toEqual(source.slice(0, size));
        expect(page.items.length).toBeLessThanOrEqual(size);
        expect(page.nextCursor).toBe(read > size ? (source[size - 1]?.id ?? null) : null);
      }),
    );
  });
});
