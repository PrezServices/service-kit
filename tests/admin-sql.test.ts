import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { StoredApiKey } from "../src/core/http/api-keys.ts";
import { TimestampSchema, UlidSchema } from "../src/core/schemas/brands.ts";
import {
  insertKeySql,
  keyLine,
  keysOf,
  listKeysSql,
  literal,
  oneLine,
  revokeKeySql,
  rowsOf,
} from "../src/ops/admin-sql.ts";
import { adminRig } from "./support/admin-run.ts";
import { trimSqlQuery } from "./support/wrangler-trim.ts";

const keyId = UlidSchema.parse("01JZ0000000000000000000000");
const createdAt = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const revokedAt = TimestampSchema.parse("2026-11-27T13:00:00.000Z");

const stored = (name: string, revoked: StoredApiKey["revokedAt"] = null): StoredApiKey => ({
  keyId,
  name,
  secretHash: "a".repeat(64),
  createdAt,
  revokedAt: revoked,
});

/** The api_keys table, as the fixture service's `migrations/d1/` makes it, in a database of its own. */
const withTable = <Result>(use: (database: DatabaseSync) => Result): Result => {
  const rig = adminRig();
  try {
    const database = new DatabaseSync(rig.database);
    try {
      return use(database);
    } finally {
      database.close();
    }
  } finally {
    rig.dispose();
  }
};

/** Characters that mean something to SQL, a shell or a terminal, mixed with plain ones. */
const nasty = fc
  .array(
    fc.constantFrom(
      "'",
      '"',
      "\\",
      ";",
      "-",
      "--",
      "/*",
      "*/",
      "%",
      "?",
      ":a",
      "@a",
      "$a",
      "`",
      "\n",
      "\r",
      "\t",
      " ",
      " ",
      "a",
      "Z",
      "0",
      "é",
      "\u{1F680}",
      "​",
      "DROP TABLE api_keys;",
      "BEGIN TRANSACTION;",
      "COMMIT;",
    ),
    { maxLength: 24 },
  )
  .map((parts) => parts.join(""));

/** Any text SQLite can hold as text: no NUL, and no lone surrogate. */
const sendable = fc.oneof(
  nasty,
  fc
    .string({ unit: "binary", maxLength: 40 })
    .filter((text) => !(/\p{Surrogate}/u.test(text) || text.includes("\0"))),
);

describe("literal", () => {
  it("writes the UTF-8 bytes of the text as hex inside a CAST to TEXT", () => {
    expect(literal("")).toBe("CAST(X'' AS TEXT)");
    expect(literal("plain")).toBe("CAST(X'706c61696e' AS TEXT)");
    expect(literal("it's")).toBe("CAST(X'69742773' AS TEXT)");
    expect(literal("é")).toBe("CAST(X'c3a9' AS TEXT)");
    expect(literal("\u{1F680}")).toBe("CAST(X'f09f9a80' AS TEXT)");
  });

  it("leaves nothing in the statement for wrangler's text rewrite to match", () => {
    const sql = literal("ops BEGIN TRANSACTION; bot COMMIT;");
    expect(sql).not.toContain("BEGIN TRANSACTION");
    expect(sql).not.toContain("COMMIT;");
    expect(trimSqlQuery(sql)).toBe(sql);
  });

  it("refuses a NUL, which SQLite's text functions read as the end of the text", () => {
    expect(() => literal("a\0b")).toThrow(/NUL/u);
  });

  it("refuses a lone surrogate, which has no UTF-8 form", () => {
    expect(() => literal("a\uD800b")).toThrow(/surrogate/u);
    expect(() => literal("\uDC00")).toThrow(/surrogate/u);
  });

  it("gives back any text as TEXT, byte for byte, after wrangler's rewrite of the statement", () => {
    withTable((database) => {
      fc.assert(
        fc.property(sendable, (text) => {
          const [row] = database
            .prepare(
              trimSqlQuery(`SELECT ${literal(text)} AS value, typeof(${literal(text)}) AS type`),
            )
            .all();
          expect(row?.["value"]).toBe(text);
          expect(row?.["type"]).toBe("text");
        }),
        { numRuns: 300 },
      );
    });
  });

  it("stores any key name byte for byte, as TEXT, after wrangler's rewrite, and never as extra SQL", () => {
    withTable((database) => {
      fc.assert(
        fc.property(sendable, (name) => {
          database.exec("DELETE FROM api_keys");
          database.exec(trimSqlQuery(insertKeySql(stored(name))));
          const rows = database
            .prepare("SELECT id, name, hex(name) AS hex, typeof(name) AS type FROM api_keys")
            .all();
          expect(rows).toHaveLength(1);
          const [row] = rows;
          expect(row?.["name"]).toBe(name);
          expect(row?.["type"]).toBe("text");
          expect(row?.["hex"]).toBe(Buffer.from(name, "utf8").toString("hex").toUpperCase());
        }),
        { numRuns: 300 },
      );
    });
  });

  it("keeps an id read as one value whatever it holds", () => {
    withTable((database) => {
      database.exec(insertKeySql(stored("dev")));
      fc.assert(
        fc.property(sendable, (id) => {
          const rows = database.prepare(trimSqlQuery(revokeKeySql(id, revokedAt))).all();
          expect(rows).toEqual(id === keyId ? [{ id: keyId }] : []);
          database.exec("UPDATE api_keys SET revoked_at = NULL");
        }),
        { numRuns: 200 },
      );
    });
  });
});

describe("insertKeySql", () => {
  it("writes the five columns of api_keys, the secret hash included, and NULL for an active key", () => {
    withTable((database) => {
      database.exec(insertKeySql(stored("dev")));
      expect(database.prepare("SELECT * FROM api_keys").all()).toEqual([
        {
          id: keyId,
          name: "dev",
          secret_hash: "a".repeat(64),
          created_at: createdAt,
          revoked_at: null,
        },
      ]);
    });
  });

  it("writes a revoked time when the key has one", () => {
    withTable((database) => {
      database.exec(insertKeySql(stored("dev", revokedAt)));
      expect(database.prepare("SELECT revoked_at FROM api_keys").all()).toEqual([
        { revoked_at: revokedAt },
      ]);
    });
  });
});

describe("revokeKeySql", () => {
  it("sets the time and answers the id once, then answers nothing for the same key", () => {
    withTable((database) => {
      database.exec(insertKeySql(stored("dev")));
      expect(database.prepare(revokeKeySql(keyId, revokedAt)).all()).toEqual([{ id: keyId }]);
      expect(database.prepare("SELECT revoked_at FROM api_keys").all()).toEqual([
        { revoked_at: revokedAt },
      ]);
      const later = TimestampSchema.parse("2026-11-28T00:00:00.000Z");
      expect(database.prepare(revokeKeySql(keyId, later)).all()).toEqual([]);
      expect(database.prepare("SELECT revoked_at FROM api_keys").all()).toEqual([
        { revoked_at: revokedAt },
      ]);
    });
  });

  it("answers nothing and changes nothing for a key that is not there", () => {
    withTable((database) => {
      database.exec(insertKeySql(stored("dev")));
      expect(database.prepare(revokeKeySql("nope", revokedAt)).all()).toEqual([]);
      expect(database.prepare("SELECT revoked_at FROM api_keys").all()).toEqual([
        { revoked_at: null },
      ]);
    });
  });
});

describe("listKeysSql", () => {
  it("reads the four columns that are printed and not the hash", () => {
    expect(listKeysSql).toBe("SELECT id, name, created_at, revoked_at FROM api_keys ORDER BY id");
    withTable((database) => {
      database.exec(insertKeySql(stored("dev")));
      const [row] = database.prepare(listKeysSql).all();
      expect(Object.keys(row ?? {})).toEqual(["id", "name", "created_at", "revoked_at"]);
    });
  });
});

describe("rowsOf", () => {
  const cases: { says: string; stdout: string; expected: unknown }[] = [
    {
      says: "one successful statement",
      stdout: JSON.stringify([{ results: [{ id: "a" }], success: true, meta: {} }]),
      expected: { rows: [{ id: "a" }] },
    },
    {
      says: "one successful statement with no rows",
      stdout: JSON.stringify([{ results: [], success: true }]),
      expected: { rows: [] },
    },
    {
      says: "one statement that failed",
      stdout: JSON.stringify([{ results: [], success: false }]),
      expected: { problem: "wrangler reported a failed statement." },
    },
    {
      says: "no statements",
      stdout: "[]",
      expected: { problem: "wrangler printed a result this script does not know." },
    },
    {
      says: "two statements",
      stdout: JSON.stringify([
        { results: [], success: true },
        { results: [], success: true },
      ]),
      expected: { problem: "wrangler printed a result this script does not know." },
    },
    {
      says: "an object, not an array",
      stdout: JSON.stringify({ results: [], success: true }),
      expected: { problem: "wrangler printed a result this script does not know." },
    },
    {
      says: "a statement with no results list",
      stdout: JSON.stringify([{ success: true }]),
      expected: { problem: "wrangler printed a result this script does not know." },
    },
    {
      says: "text that is not JSON",
      stdout: "Executing on local database",
      expected: { problem: "wrangler did not print JSON." },
    },
    {
      says: "nothing",
      stdout: "",
      expected: { problem: "wrangler did not print JSON." },
    },
  ];

  it.each(cases)("reads $says", ({ stdout, expected }) => {
    expect(rowsOf(stdout)).toEqual(expected);
  });
});

describe("keysOf", () => {
  const row = { id: "a", name: "dev", created_at: "t", revoked_at: null };

  it("reads rows with the four columns", () => {
    expect(keysOf([row, { ...row, id: "b", revoked_at: "r" }])).toEqual([
      row,
      { ...row, id: "b", revoked_at: "r" },
    ]);
  });

  it.each([
    { says: "a missing column", bad: { id: "a", name: "dev", created_at: "t" } },
    { says: "a number for a name", bad: { ...row, name: 1 } },
    { says: "a number for the revoked time", bad: { ...row, revoked_at: 1 } },
    { says: "a string", bad: "row" },
  ])("refuses a row with $says", ({ bad }) => {
    expect(() => keysOf([row, bad])).toThrow();
  });
});

describe("oneLine", () => {
  it("leaves text without control characters as it is", () => {
    expect(oneLine("dev key é \u{1F680}")).toBe("dev key é \u{1F680}");
  });

  it("writes each control character out by its code, so the text stays on one line", () => {
    expect(oneLine("a\nb")).toBe("a\\u000ab");
    expect(oneLine("a\rb\tc")).toBe("a\\u000db\\u0009c");
    expect(oneLine("\u001B[31m")).toBe("\\u001b[31m");
    expect(oneLine("\u007F")).toBe("\\u007f");
    expect(oneLine("\u0085")).toBe("\\u0085");
  });

  it("never leaves a line break in the text, whatever it holds", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (text) => {
        expect(oneLine(text)).not.toMatch(/\p{Cc}/u);
      }),
    );
  });
});

describe("keyLine", () => {
  it("joins id, name, created and active with two spaces", () => {
    expect(keyLine({ id: "K1", name: "dev", created_at: "C", revoked_at: null })).toBe(
      "K1  dev  created C  active",
    );
  });

  it("says revoked and when for a revoked key", () => {
    expect(keyLine({ id: "K1", name: "dev", created_at: "C", revoked_at: "R" })).toBe(
      "K1  dev  created C  revoked R",
    );
  });

  it("escapes the name", () => {
    expect(keyLine({ id: "K1", name: "a\nb", created_at: "C", revoked_at: null })).toBe(
      "K1  a\\u000ab  created C  active",
    );
  });
});
