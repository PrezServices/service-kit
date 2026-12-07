import { describe, expect, it } from "vitest";
import type { D1Binding, D1Session } from "../../src/core/adapters/d1/database.ts";
import { openDatabase } from "../../src/core/adapters/d1/database.ts";
import { createD1Inbox } from "../../src/core/adapters/d1/inbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";

const statement = (): unknown => {
  const self: { readonly bind: () => unknown } = { bind: () => self };
  return self;
};

/**
 * A binding that keeps the text of each statement prepared on it, and refuses the batch. What the
 * adapter does on a database is shown by the port suites, which run on D1 and on Postgres. This shows
 * the one thing they cannot: what the statement says, so that a database that takes the value of a
 * parameter from the way it is used finds an integer where the column is one.
 */
const recordingBinding = (): { readonly binding: D1Binding; readonly prepared: string[] } => {
  const prepared: string[] = [];
  const queryable = {
    prepare: (query: string) => {
      prepared.push(query);
      return statement();
    },
    batch: () => Promise.reject(new Error("the batch stops here")),
  };
  const session: D1Session = { ...queryable, getBookmark: () => null };
  return { binding: { ...queryable, withSession: () => session }, prepared };
};

/**
 * A binding that keeps the text of each statement prepared on it and the size of each batch it was
 * given, and takes every batch. D1 limits what one batch holds, so the sizes are what `load` owes it.
 */
const takingBinding = (): {
  readonly binding: D1Binding;
  readonly prepared: string[];
  readonly batches: number[];
} => {
  const prepared: string[] = [];
  const batches: number[] = [];
  const queryable = {
    prepare: (query: string) => {
      prepared.push(query);
      return statement();
    },
    batch: (statements: readonly unknown[]) => {
      batches.push(statements.length);
      return Promise.resolve([]);
    },
  };
  const session: D1Session = { ...queryable, getBookmark: () => null };
  return { binding: { ...queryable, withSession: () => session }, prepared, batches };
};

const claim = {
  source: "alpha",
  eventId: UlidSchema.parse("01JE0000000000000000000001"),
  attempt: UlidSchema.parse("01JA0000000000000000000001"),
  claimedAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
};

const write = {
  table: "probe",
  id: UlidSchema.parse("01JZ0000000000000000000001"),
  seq: 3,
  deleted: false,
  fields: { name: "Ana", score: 3 },
};

describe("the D1 inbox statement", () => {
  it("casts the seq and the deleted flag it selects to integer, so no database reads them as text", async () => {
    const { binding, prepared } = recordingBinding();
    await expect(createD1Inbox(openDatabase(binding)).apply(claim, write)).rejects.toThrow(
      "the batch stops here",
    );
    const projection = prepared.find((query) => query.includes('insert into "probe"'));
    expect(projection).toMatch(
      /^insert into "probe" \("id", "seq", "deleted", "name", "score"\) select \?, cast\(\? as integer\), cast\(\? as integer\), \?, \? where exists /u,
    );
  });
});

describe("the D1 inbox rebuild", () => {
  it.each([
    [0, []],
    [1, [1]],
    [100, [100]],
    [101, [100, 1]],
    [250, [100, 100, 50]],
  ])("loads %i writes in batches of at most 100: %j", async (count, sizes) => {
    const { binding, batches } = takingBinding();
    const writes = Array.from({ length: count }, () => write);
    await createD1Inbox(openDatabase(binding)).load(writes);
    expect(batches).toEqual(sizes);
  });

  it("wipes the claims of the source and every table named, in one batch", async () => {
    const { binding, prepared, batches } = takingBinding();
    await createD1Inbox(openDatabase(binding)).wipe("alpha", ["probe", "people"]);
    expect(batches).toEqual([3]);
    expect([...new Set(prepared)]).toEqual([
      'delete from "inbox" where "inbox"."source" = ?',
      'delete from "probe"',
      'delete from "people"',
    ]);
  });
});
