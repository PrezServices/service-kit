import { PGlite } from "@electric-sql/pglite";
import { assert, property, string } from "fast-check";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { D1Binding } from "../src/core/adapters/d1/database.ts";
import { createPgliteD1, numberPlaceholders } from "./support/pglite-d1.ts";

const pg = new PGlite();
await pg.exec("create table t (id text primary key, n integer, note text)");
const binding: D1Binding = createPgliteD1(pg);

afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  await pg.exec("truncate table t");
});

/** The parts of a D1 statement and result that the binding hands to Drizzle, which the types leave as unknown. */
const StatementSchema = z.object({
  bind: z.function(),
  all: z.function(),
  run: z.function(),
  first: z.function(),
  raw: z.function(),
});

const ResultSchema = z.object({
  success: z.boolean(),
  results: z.array(z.record(z.string(), z.unknown())),
  meta: z.object({ changes: z.number(), rows_read: z.number() }),
});

interface Prepared {
  readonly bind: (...values: unknown[]) => Prepared;
  readonly all: () => Promise<unknown>;
  readonly run: () => Promise<unknown>;
  readonly first: (column?: string) => Promise<unknown>;
  readonly raw: () => Promise<unknown>;
}

const isPrepared = (value: unknown): value is Prepared => StatementSchema.safeParse(value).success;

const prepare = (source: { prepare(query: string): unknown }, query: string): Prepared => {
  const statement = source.prepare(query);
  if (!isPrepared(statement)) {
    throw new Error("prepare() did not answer a statement.");
  }
  return statement;
};

const insert = "insert into t (id, n, note) values (?, ?, ?)";

describe("numberPlaceholders", () => {
  it("numbers each ? in the order it appears", () => {
    expect(numberPlaceholders("select ?, ? from t where id = ?")).toBe(
      "select $1, $2 from t where id = $3",
    );
  });

  it("leaves a query with no placeholder as it is", () => {
    expect(numberPlaceholders("select 1")).toBe("select 1");
  });

  it("leaves a ? inside a string literal and counts on after it", () => {
    expect(numberPlaceholders("select ?, 'is it?', ?")).toBe("select $1, 'is it?', $2");
  });

  it("leaves a ? inside a quoted name", () => {
    expect(numberPlaceholders('select "what?" from t where id = ?')).toBe(
      'select "what?" from t where id = $1',
    );
  });

  it("keeps the text between doubled quotes inside the literal", () => {
    expect(numberPlaceholders("select 'it''s ? ok', ?")).toBe("select 'it''s ? ok', $1");
    expect(numberPlaceholders('select "a""?", ?')).toBe('select "a""?", $1');
  });

  it("reads a quote of the other kind inside a literal as text", () => {
    expect(numberPlaceholders(`select 'say "?"', ?`)).toBe(`select 'say "?"', $1`);
    expect(numberPlaceholders(`select "it's ?", ?`)).toBe(`select "it's ?", $1`);
  });

  it("numbers every ? of a text that has no quote, from 1 to the count", () => {
    assert(
      property(string({ unit: "grapheme-ascii" }), (text) => {
        // Digits and $ are dropped too, so the numbers can be read back out of the result.
        const bare = text.replaceAll(/['"$\d]/gu, "");
        const count = bare.split("?").length - 1;
        const numbered = numberPlaceholders(bare);
        expect([...numbered.matchAll(/\$(\d+)/gu)].map((match) => Number(match[1]))).toEqual(
          Array.from({ length: count }, (_, index) => index + 1),
        );
      }),
    );
  });
});

describe("a statement", () => {
  it("runs with its values bound, and says how many rows it changed", async () => {
    const result = ResultSchema.parse(await prepare(binding, insert).bind("a", 1, "one").run());
    expect(result).toEqual({
      success: true,
      results: [],
      meta: { changes: 1, rows_read: 0 },
    });
  });

  it("answers all() with a row for each result, keyed by column name", async () => {
    await prepare(binding, insert).bind("a", 1, "one").run();
    await prepare(binding, insert).bind("b", 2, null).run();
    const result = ResultSchema.parse(
      await prepare(binding, "select id, n, note from t where n >= ? order by n").bind(1).all(),
    );
    expect(result.results).toEqual([
      { id: "a", n: 1, note: "one" },
      { id: "b", n: 2, note: null },
    ]);
  });

  it("answers raw() with an array for each row, in the order of the columns", async () => {
    await prepare(binding, insert).bind("a", 1, "one").run();
    expect(await prepare(binding, "select note, id from t").raw()).toEqual([["one", "a"]]);
  });

  it("answers first() with the first row, a column of it, or null when there is none", async () => {
    await prepare(binding, insert).bind("a", 1, "one").run();
    await prepare(binding, insert).bind("b", 2, "two").run();
    const ordered = "select id, n from t order by n";
    expect(await prepare(binding, ordered).first()).toEqual({ id: "a", n: 1 });
    expect(await prepare(binding, ordered).first("n")).toBe(1);
    expect(await prepare(binding, "select id from t where n > ?").bind(9).first()).toBeNull();
  });

  it("keeps the later of two columns that share a name, as an object does", async () => {
    const result = ResultSchema.parse(await prepare(binding, "select 1 as x, 2 as x").all());
    expect(result.results).toEqual([{ x: 2 }]);
  });

  it("answers a bigint as a number, as D1 answers an integer", async () => {
    expect(await prepare(binding, "select cast(count(*) as bigint) as c from t").raw()).toEqual([
      [0],
    ]);
  });

  it("does not rewrite a statement that only SQLite reads, so Postgres refuses it", async () => {
    await expect(
      prepare(binding, "insert or ignore into t (id, n, note) values (?, ?, ?)")
        .bind("a", 1, "one")
        .run(),
    ).rejects.toThrow(/syntax error/u);
  });

  it("does not take a bind for the wrong number of values", async () => {
    await expect(prepare(binding, insert).bind("a", 1).run()).rejects.toThrow();
  });
});

describe("a batch", () => {
  it("runs its statements in order and answers one result for each", async () => {
    const answers = z
      .array(ResultSchema)
      .parse(
        await binding.batch([
          prepare(binding, insert).bind("a", 1, "one"),
          prepare(binding, insert).bind("b", 2, "two"),
          prepare(binding, "select id from t order by id"),
        ]),
      );
    expect(answers.map((answer) => answer.results)).toEqual([[], [], [{ id: "a" }, { id: "b" }]]);
  });

  it("stores nothing when a statement fails, the ones before it included", async () => {
    await expect(
      binding.batch([
        prepare(binding, insert).bind("a", 1, "one"),
        prepare(binding, insert).bind("b", 2, "two"),
        prepare(binding, insert).bind("a", 3, "three"),
      ]),
    ).rejects.toThrow(/duplicate key/u);
    expect(await prepare(binding, "select id from t").raw()).toEqual([]);
  });

  it("leaves the database usable after a failed batch", async () => {
    await expect(binding.batch([prepare(binding, "select nope")])).rejects.toThrow();
    await prepare(binding, insert).bind("a", 1, "one").run();
    expect(await prepare(binding, "select id from t").raw()).toEqual([["a"]]);
  });

  it("refuses what prepare() did not make", async () => {
    await expect(binding.batch([{ not: "a statement" }])).rejects.toThrow(TypeError);
  });
});

describe("a session", () => {
  it("has no bookmark until it has run a query, and one after", async () => {
    const session = binding.withSession("first-primary");
    expect(session.getBookmark()).toBeNull();
    await prepare(session, "select 1").all();
    expect(session.getBookmark()).toMatch(/^[0-9A-Za-z-]+$/u);
  });

  it("names a later point in the database after a later query", async () => {
    const session = binding.withSession();
    await prepare(session, "select 1").all();
    const first = session.getBookmark();
    await prepare(session, "select 1").all();
    expect(session.getBookmark()).not.toBe(first);
  });

  it("counts a batch as a query", async () => {
    const session = binding.withSession();
    await session.batch([prepare(session, "select 1")]);
    expect(session.getBookmark()).not.toBeNull();
  });

  it("reads what another session or the binding wrote", async () => {
    await prepare(binding, insert).bind("a", 1, "one").run();
    expect(
      await prepare(binding.withSession("first-unconstrained"), "select id from t").raw(),
    ).toEqual([["a"]]);
  });
});
