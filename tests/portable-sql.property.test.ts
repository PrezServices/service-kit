import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkTree,
  firstCheckedMigration,
  offencesIn,
  rules,
  untypedColumn,
} from "../src/gates/portable-sql.ts";

/**
 * The constructs the rules refuse, written out here on purpose and not read from `rules`, so a rule
 * that is deleted or loosened fails these tests instead of shrinking the list they check.
 */
interface Construct {
  /** The rule that has to name it. */
  readonly rule: string;
  /** The words it is made of, which the test joins with one of `gaps`, and writes in any case. */
  readonly words: readonly string[];
  readonly gaps: readonly string[];
}

const space = [" ", "  ", "\t", "\n", "\r\n"];

const constructs: readonly Construct[] = [
  { rule: "autoIncrement", words: ["autoincrement"], gaps: [""] },
  { rule: "changes()", words: ["changes(", ")"], gaps: ["", " ", "\n"] },
  { rule: "rowid", words: ["rowid"], gaps: [""] },
  { rule: "rowid", words: ["_rowid_"], gaps: [""] },
  { rule: "sqlite_sequence", words: ["sqlite_sequence"], gaps: [""] },
  { rule: "INSERT OR REPLACE", words: ["insert", "or", "replace"], gaps: space },
  { rule: "INSERT OR REPLACE", words: ["insert", "or", "replace", "into"], gaps: space },
  { rule: "INSERT OR IGNORE", words: ["insert", "or", "ignore"], gaps: space },
  { rule: "INSERT OR IGNORE", words: ["insert", "or", "ignore", "into"], gaps: space },
  { rule: "REPLACE INTO", words: ["replace", "into"], gaps: space },
  { rule: "datetime(", words: ["datetime("], gaps: [""] },
  { rule: "date(", words: ["date("], gaps: [""] },
  { rule: "time(", words: ["time("], gaps: [""] },
  { rule: "julianday(", words: ["julianday("], gaps: [""] },
  { rule: "strftime(", words: ["strftime("], gaps: [""] },
  { rule: "unixepoch(", words: ["unixepoch("], gaps: [""] },
  { rule: "json_each", words: ["json_each"], gaps: [""] },
  { rule: "json_tree", words: ["json_tree"], gaps: [""] },
  { rule: "json_extract", words: ["json_extract"], gaps: [""] },
  { rule: "json_set", words: ["json_set"], gaps: [""] },
  { rule: "->>", words: ["->>"], gaps: [""] },
  { rule: "GLOB", words: ["glob"], gaps: [""] },
];

type Casing = "lower" | "upper" | "alternate";

const casings: Readonly<Record<Casing, (text: string) => string>> = {
  lower: (text) => text.toLowerCase(),
  upper: (text) => text.toUpperCase(),
  alternate: (text) =>
    text
      .split("")
      .map((char, at) => (at % 2 === 0 ? char.toUpperCase() : char.toLowerCase()))
      .join(""),
};

const casing = fc.constantFrom<Casing>("lower", "upper", "alternate");

/** One line that holds no rule's construct, including the look-alikes that a loose rule would refuse. */
const harmlessLines: readonly string[] = [
  "select id, name from items where id = ?",
  "const rows = await db.select().from(items).limit(1);",
  "// A comment about the outbox and its events.",
  "create table t (id integer primary key, name text not null)",
  "insert into items (id) values (1) on conflict do nothing",
  "const at = new Date(Date.parse(now) - 1000).toISOString();",
  "const stamp = new   Date(0);",
  "export const TimestampSchema = z.iso.datetime().brand<'Timestamp'>();",
  "const files = import.meta.glob('./contexts/*/handler.ts');",
  "await db.update(items).set({ name }).where(eq(items.id, id));",
  "const found = candidate(1) + runtime(2) + lifetime(3) + sometime(4);",
  "const total = db.rowidx + autoIncrements + sqlite_sequences;",
  "select json_each_row, json_set_at, globs, global_id from t",
  "select replace(name, 'a', 'b'), changes_total from t",
  "const x = a => b; const y = a -> b; const z = a >> b;",
  "const date = 1; const time = 2; const datetime = 3;",
  "export const eventTime = clock.time ();",
];

const harmless = fc.array(fc.constantFrom(...harmlessLines), { maxLength: 4 });

/** What may stand just before or just after a construct: not a letter, digit, underscore or dot. */
const before = fc.constantFrom(" ", "\t", "(", "`", '"', "'", ",", ";", "=", "");
const after = fc.constantFrom(" ", "\n", ")", "`", '"', "'", ",", ";", "(", "");

const written = (construct: Construct, gap: string, how: Casing): string =>
  casings[how](construct.words.join(gap));

const runs = { numRuns: 300 };

const byText = (left: string, right: string): number => left.localeCompare(right, "en");

describe("the portable SQL rules", () => {
  it("name every rule once in the list these tests hold", () => {
    expect(rules.map((rule) => rule.name).toSorted(byText)).toEqual(
      [...new Set(constructs.map((construct) => construct.rule))].toSorted(byText),
    );
  });

  it("refuse each construct, in any case and spacing, wherever it stands in the text", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...constructs),
        fc.nat(),
        casing,
        harmless,
        before,
        after,
        harmless,
        (construct, gapAt, how, first, left, right, last) => {
          const gap = construct.gaps[gapAt % construct.gaps.length] ?? "";
          const text = [
            ...first.map((line) => `${line}\n`),
            left,
            written(construct, gap, how),
            right,
            ...last.map((line) => `\n${line}`),
          ].join("");
          expect(offencesIn(text)).toEqual([{ line: first.length + 1, rule: construct.rule }]);
        },
      ),
      runs,
    );
  });

  it("let a text through that holds none of them, look-alikes included", () => {
    fc.assert(
      fc.property(harmless, (lines) => {
        expect(offencesIn(lines.join("\n"))).toEqual([]);
      }),
      runs,
    );
  });

  it("report each place, once, in the order of the lines", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom(...constructs), casing), { minLength: 2, maxLength: 5 }),
        (picked) => {
          const text = picked
            .map(([construct, how]) => ` ${written(construct, " ", how)} `)
            .join("\n");
          expect(offencesIn(text).map((offence) => offence.rule)).toEqual(
            picked.map(([construct]) => construct.rule),
          );
          expect(offencesIn(text).map((offence) => offence.line)).toEqual(
            picked.map((_, at) => at + 1),
          );
        },
      ),
      runs,
    );
  });
});

interface Column {
  readonly name: string;
  readonly quote: "bare" | "backtick" | "double" | "bracket";
  readonly typed: boolean;
  readonly type: string;
  readonly typedSuffix: string;
  readonly untypedSuffix: string;
}

const types = [
  "integer",
  "INTEGER",
  "text",
  "varchar(10)",
  "numeric(10,2)",
  "double precision",
  "timestamp with time zone",
  "boolean",
];
const typedSuffixes = [
  "",
  " NOT NULL",
  " PRIMARY KEY",
  " DEFAULT 'a,b)'",
  " DEFAULT (1)",
  " DEFAULT 'it''s'",
  " REFERENCES t(id)",
  " UNIQUE",
  " CHECK (x IN (1,2))",
  " DEFAULT 0 NOT NULL",
];
/** What a column can say after its name when it says no type: a constraint, or nothing. */
const untypedSuffixes = [
  "",
  " NOT NULL",
  " PRIMARY KEY",
  " DEFAULT 1",
  " UNIQUE",
  " REFERENCES t(id)",
  " CHECK (x > 0)",
  " COLLATE nocase",
  " GENERATED ALWAYS AS (1)",
  " AS (1)",
  " NULL",
  " CONSTRAINT c NOT NULL",
];
const tableConstraints = [
  "PRIMARY KEY (c_a, c_b)",
  "UNIQUE (c_a)",
  "FOREIGN KEY (c_a) REFERENCES t (id)",
  "CHECK (c_a > 0)",
  "CONSTRAINT k PRIMARY KEY (c_a)",
  "constraint k unique (c_a)",
  "primary key(c_a)",
];
const headers = [
  "create table",
  "CREATE TABLE",
  "create temp table",
  "CREATE TEMPORARY TABLE",
  "create table if not exists",
  "Create  Table\n  IF NOT EXISTS",
];
const tableNames = ["t", "`t`", '"t"', "items"];
const openings = ["", "const q = sql`", "db.run(sql`"];

const column: fc.Arbitrary<Column> = fc.oneof(
  fc.record({
    name: fc.stringMatching(/^c_[a-z0-9]{1,6}$/u),
    quote: fc.constantFrom<Column["quote"]>("bare", "bracket"),
    typed: fc.boolean(),
    type: fc.constantFrom(...types),
    typedSuffix: fc.constantFrom(...typedSuffixes),
    untypedSuffix: fc.constantFrom(...untypedSuffixes),
  }),
  fc.record({
    name: fc.stringMatching(/^c_[a-z0-9 ,()]{1,6}$/u),
    quote: fc.constantFrom<Column["quote"]>("backtick", "double"),
    typed: fc.boolean(),
    type: fc.constantFrom(...types),
    typedSuffix: fc.constantFrom(...typedSuffixes),
    untypedSuffix: fc.constantFrom(...untypedSuffixes),
  }),
);

const quotes: Readonly<Record<Column["quote"], (name: string) => string>> = {
  bare: (name) => name,
  backtick: (name) => `\`${name}\``,
  double: (name) => `"${name}"`,
  bracket: (name) => `[${name}]`,
};

const declared = (one: Column): string =>
  one.typed
    ? `${quotes[one.quote](one.name)} ${one.type}${one.typedSuffix}`
    : `${quotes[one.quote](one.name)}${one.untypedSuffix}`;

describe("the column without a type rule", () => {
  it("names exactly the columns a CREATE TABLE declares with no type, on their own lines", () => {
    fc.assert(
      fc.property(
        harmless,
        fc.constantFrom(...openings),
        fc.constantFrom(...headers),
        fc.constantFrom(...tableNames),
        fc.array(column, { minLength: 1, maxLength: 6 }),
        fc.array(fc.constantFrom(...tableConstraints), { maxLength: 3 }),
        fc.constantFrom("", "  ", "\t"),
        (lines, opening, header, name, columns, constraints, indent) => {
          const body = [...columns.map((one) => declared(one)), ...constraints].map(
            (line) => `${indent}${line}`,
          );
          const text = [
            ...lines.map((line) => `${line}\n`),
            `${opening}${header} ${name} (\n`,
            body.join(",\n"),
            "\n);\n",
          ].join("");
          const headerLines = header.split("\n").length;
          expect(offencesIn(text)).toEqual(
            columns.flatMap((one, at) =>
              one.typed ? [] : [{ line: lines.length + headerLines + 1 + at, rule: untypedColumn }],
            ),
          );
        },
      ),
      runs,
    );
  });
});

const inTemporaryProject = <T>(run: (root: string) => T): T => {
  const root = mkdtempSync(join(tmpdir(), "portable-sql-"));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const put = (root: string, path: string, text: string): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};

const sources = ["src/a.ts", "src/deep/er/b.ts", "src/c.sql", "src/deep/d.sql"];

describe("the files the rules read", () => {
  it("refuse a construct in any .ts or .sql file under src", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...constructs),
        fc.constantFrom(...sources),
        (construct, path) => {
          inTemporaryProject((root) => {
            put(root, path, `select 1;\n${written(construct, " ", "lower")}\n`);
            expect(checkTree(root)).toEqual({
              files: [join(root, path)],
              offences: [expect.stringContaining(`${path}:2: ${construct.rule}. `)],
            });
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it("refuse a construct in a migration from 0007 on, and not in the ones before", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...constructs),
        fc.integer({ min: 0, max: 30 }),
        (construct, number) => {
          inTemporaryProject((root) => {
            const path = `migrations/d1/${String(number).padStart(4, "0")}_a_change.sql`;
            put(root, path, `${written(construct, " ", "upper")};\n`);
            const { offences } = checkTree(root);
            expect(offences).toHaveLength(number >= firstCheckedMigration ? 1 : 0);
            for (const offence of offences) {
              expect(offence).toContain(`${path}:1: ${construct.rule}. `);
            }
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it("ignore a file that is not .ts or .sql under src, and a snapshot or journal under migrations", () => {
    fc.assert(
      fc.property(fc.constantFrom(...constructs), (construct) => {
        inTemporaryProject((root) => {
          const text = written(construct, " ", "lower");
          put(root, "src/notes.md", text);
          put(root, "src/data.json", text);
          put(root, "migrations/d1/meta/0007_snapshot.json", text);
          put(root, "migrations/d1/meta/_journal.json", text);
          put(root, "migrations/d1/0008_readme.md", text);
          put(root, "migrations/d1/archive/0009_old.sql", text);
          expect(checkTree(root)).toEqual({ files: [], offences: [] });
        });
      }),
      { numRuns: 20 },
    );
  });
});
