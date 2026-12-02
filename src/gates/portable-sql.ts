import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Fails when the SQL this service ships uses something SQLite has and Postgres does not, so the D1
 * storage can move to Postgres without a rewrite. It reads every .ts and .sql file under src/, and
 * every migration of migrations/d1/ from 0007 on. Migrations 0000 to 0006 were
 * applied before the rule and stay as they are. Comments and strings count: a word in a comment
 * that a rule names is reworded, not excused.
 *
 * A function is spotted by its name and the parenthesis that follows at once, and not when a dot or
 * `new` comes before it, so `datetime(` in SQL is refused and `new Date(` is not.
 *
 * Usage: service-kit portable-sql
 */

/** The first migration the rules apply to. 0000 to 0006 shipped before they existed. */
export const firstCheckedMigration = 7;

export interface Rule {
  readonly name: string;
  readonly pattern: RegExp;
  /** What to do instead, shown with the offence. */
  readonly instead: string;
}

/** A SQL function: its name and the parenthesis at once, with no word, dot or `new` before it. */
const func = (name: string, call: string = String.raw`\(`): RegExp =>
  new RegExp(String.raw`(?<![\w.])(?<!\bnew\s+)${name}${call}`, "giu");

/** A word that stands alone: `rowid` is a name, `rowidx` is not. */
const word = (name: string): RegExp => new RegExp(String.raw`\b${name}\b`, "giu");

const dateText =
  "Store a date as an ISO text and compare or add to it in the code, as the clock does.";
const jsonText = "Read the JSON in the code. A column holds one value, not a document to query.";

export const rules: readonly Rule[] = [
  {
    name: "autoIncrement",
    pattern: word("autoincrement"),
    instead: "Postgres has no AUTOINCREMENT. Number the row in the INSERT, as outbox.pos does.",
  },
  {
    name: "changes()",
    pattern: func("changes", String.raw`\(\s*\)`),
    instead: "Postgres has no changes(). Gate a statement on a condition that reads the tables.",
  },
  {
    name: "rowid",
    pattern: word("_?rowid_?"),
    instead: "Postgres has no rowid. Name a primary key column and use it.",
  },
  {
    name: "sqlite_sequence",
    pattern: word("sqlite_sequence"),
    instead: "Postgres has no sqlite_sequence. Do not keep a counter in a hidden table.",
  },
  {
    name: "INSERT OR REPLACE",
    pattern: /\binsert\s+or\s+replace\b/giu,
    instead: "Write ON CONFLICT (...) DO UPDATE, which Postgres reads too.",
  },
  {
    name: "INSERT OR IGNORE",
    pattern: /\binsert\s+or\s+ignore\b/giu,
    instead: "Write ON CONFLICT DO NOTHING, which Postgres reads too.",
  },
  {
    name: "REPLACE INTO",
    // INSERT OR REPLACE INTO is the rule above, so it is not refused twice.
    pattern: /(?<!\bor\s+)\breplace\s+into\b/giu,
    instead: "Write ON CONFLICT (...) DO UPDATE, which Postgres reads too.",
  },
  { name: "datetime(", pattern: func("datetime"), instead: dateText },
  { name: "date(", pattern: func("date"), instead: dateText },
  { name: "time(", pattern: func("time"), instead: dateText },
  { name: "julianday(", pattern: func("julianday"), instead: dateText },
  { name: "strftime(", pattern: func("strftime"), instead: dateText },
  { name: "unixepoch(", pattern: func("unixepoch"), instead: dateText },
  { name: "json_each", pattern: word("json_each"), instead: jsonText },
  { name: "json_tree", pattern: word("json_tree"), instead: jsonText },
  { name: "json_extract", pattern: word("json_extract"), instead: jsonText },
  { name: "json_set", pattern: word("json_set"), instead: jsonText },
  { name: "->>", pattern: /->>/gu, instead: jsonText },
  {
    name: "GLOB",
    pattern: func("glob", String.raw`\b`),
    instead: "Postgres has no GLOB. Use LIKE, or filter in the code.",
  },
];

export const untypedColumn = "column without a type";

export interface Offence {
  readonly line: number;
  readonly rule: string;
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

const quoteMarks = `'"\``;

interface Part {
  readonly start: number;
  readonly text: string;
}

/**
 * The comma separated parts of the parentheses that open at `open`, or undefined when they never
 * close. A comma or a parenthesis in a quoted name or string does not split or close anything.
 */
const partsOfParentheses = (text: string, open: number): Part[] | undefined => {
  const parts: Part[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = open + 1;
  for (const [offset, char] of text.slice(open).split("").entries()) {
    const index = open + offset;
    if (quote !== undefined) {
      quote = char === quote ? undefined : quote;
    } else if (quoteMarks.includes(char)) {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return [...parts, { start, text: text.slice(start, index) }];
      }
    } else if (char === "," && depth === 1) {
      parts.push({ start, text: text.slice(start, index) });
      start = index + 1;
    }
  }
  return undefined;
};

const createTable =
  /\bcreate\s+(?:temp(?:orary)?\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:`[^`]*`|"[^"]*"|\[[^\]]*\]|[^\s(]+)\s*\(/giu;
const tableConstraint = /^(?:constraint|primary|foreign|unique|check)\b/iu;
const columnAndWord = /^(?:`[^`]*`|"[^"]*"|\[[^\]]*\]|[^\s`"[]+)\s+([a-z_]\w*)/iu;
const notATypeName =
  /^(?:primary|not|null|default|unique|check|references|collate|generated|as|constraint)$/iu;

/** The columns a CREATE TABLE in `text` declares with no type, as SQLite allows and Postgres does not. */
const untypedColumns = (text: string): Offence[] =>
  [...text.matchAll(createTable)].flatMap((table) =>
    (partsOfParentheses(text, table.index + table[0].length - 1) ?? [])
      .filter((part) => !tableConstraint.test(part.text.trim()))
      .filter((part) => {
        const next = columnAndWord.exec(part.text.trim())?.[1];
        return next === undefined || notATypeName.test(next);
      })
      .map((part) => ({
        line: lineAt(text, part.start + part.text.length - part.text.trimStart().length),
        rule: untypedColumn,
      })),
  );

/** Every rule `text` breaks, once for each place, in the order of the lines. */
export const offencesIn = (text: string): Offence[] =>
  [
    ...rules.flatMap((rule) =>
      [...text.matchAll(rule.pattern)].map((match) => ({
        line: lineAt(text, match.index),
        rule: rule.name,
      })),
    ),
    ...untypedColumns(text),
  ].toSorted((left, right) => left.line - right.line || left.rule.localeCompare(right.rule, "en"));

const reason = (rule: string): string =>
  rules.find((candidate) => candidate.name === rule)?.instead ??
  "Give the column a type, as Postgres requires.";

const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      return filesUnder(path);
    }
    return /\.(?:ts|sql)$/u.test(entry.name) ? [path] : [];
  });

const numberOf = (name: string): number | undefined => {
  const digits = /^(\d+)_/u.exec(name)?.[1];
  return digits === undefined ? undefined : Number(digits);
};

const migrationFiles = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .filter((entry) => (numberOf(entry.name) ?? firstCheckedMigration) >= firstCheckedMigration)
    .map((entry) => join(folder, entry.name));

/**
 * The files under `root` the rules read, and what they refuse in them, as `path:line: rule. instead`.
 * `sources` are the folders read whole, `src` for a service.
 */
export const checkTree = (
  root: string,
  sources: readonly string[] = ["src"],
): { files: string[]; offences: string[] } => {
  const inside = (folder: string, list: (folder: string) => string[]): string[] =>
    existsSync(join(root, folder)) ? list(join(root, folder)) : [];
  const files = [
    ...sources.flatMap((folder) => inside(folder, filesUnder)),
    ...inside("migrations/d1", migrationFiles),
  ];
  return {
    files,
    offences: files.flatMap((file) =>
      offencesIn(readFileSync(file, "utf8")).map(
        ({ line, rule }) => `${relative(root, file)}:${line}: ${rule}. ${reason(rule)}`,
      ),
    ),
  };
};

export interface Io {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Checks the project at `root`, says what it found through `io`, and returns the exit code. */
export const main = (root: string, io: Io): number => {
  const { files, offences } = checkTree(root);
  for (const offence of offences) {
    io.stderr(`portable-sql: ${offence}\n`);
  }
  if (offences.length > 0) {
    io.stderr(`portable-sql: FAIL (${offences.length} refused)\n`);
    return 1;
  }
  io.stdout(`portable-sql: ${files.length} files read, no SQLite-only construct\n`);
  return 0;
};

/** `service-kit portable-sql`: the SQL of the service at `root`. */
export const run = (_argv: readonly string[], root: string): number =>
  main(root, {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
