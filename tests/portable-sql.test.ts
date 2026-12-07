import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkTree,
  main,
  offencesIn,
  rules,
  run as runPortableSql,
  untypedColumn,
} from "../src/gates/portable-sql.ts";
import { capturedSync } from "./support/capture.ts";
import { serviceKit, writeStubConfig } from "./support/cli.ts";

const root = join(import.meta.dirname, "..");

const found = (text: string): string[] =>
  offencesIn(text).map((offence) => `${offence.line}: ${offence.rule}`);

describe("the portable SQL rules, by example", () => {
  it("tell a statement SQLite alone runs from one Postgres runs too", () => {
    expect(found("insert or ignore into t (a) values (1)")).toEqual(["1: INSERT OR IGNORE"]);
    expect(found("insert into t (a) values (1) on conflict do nothing")).toEqual([]);
    expect(found("insert or replace into t (a) values (1)")).toEqual(["1: INSERT OR REPLACE"]);
    expect(found("replace into t (a) values (1)")).toEqual(["1: REPLACE INTO"]);
    expect(found("insert\n  or  replace\n into t (a) values (1)")).toEqual([
      "1: INSERT OR REPLACE",
    ]);
    expect(found("select replace(a, 'b', 'c') from t")).toEqual([]);
    expect(found("select a from t where changes() = 1")).toEqual(["1: changes()"]);
    expect(found("select a from t where a ->> 'b' = 1")).toEqual(["1: ->>"]);
    expect(found("select a from t where a glob 'x*'")).toEqual(["1: GLOB"]);
    expect(found("select a from t where a like 'x%'")).toEqual([]);
  });

  it("refuse the TypeScript word for the same thing", () => {
    expect(found("id: integer('id').primaryKey({ autoIncrement: true }),")).toEqual([
      "1: autoIncrement",
    ]);
  });

  it("refuse the time functions by their name and the parenthesis, and not a Date", () => {
    expect(found("select datetime('now'), date(a), time(a)")).toEqual([
      "1: date(",
      "1: datetime(",
      "1: time(",
    ]);
    expect(found("select julianday(a), strftime('%s', a), unixepoch(a)")).toEqual([
      "1: julianday(",
      "1: strftime(",
      "1: unixepoch(",
    ]);
    expect(found("new Date(0)")).toEqual([]);
    expect(found("new\n  Date(0)")).toEqual([]);
    expect(found("z.iso.datetime()")).toEqual([]);
    expect(found("import.meta.glob('./x.ts')")).toEqual([]);
    expect(found("db.update(t); candidate(1); lifetime(2)")).toEqual([]);
    expect(found("Date(0)")).toEqual(["1: date("]);
  });

  it("read a rule's word as a whole word", () => {
    expect(found("select rowid, _rowid_ from t")).toEqual(["1: rowid", "1: rowid"]);
    expect(found("select rowids, my_rowid from t")).toEqual([]);
    expect(found("select json_each(a), json_tree(a) from t")).toEqual([
      "1: json_each",
      "1: json_tree",
    ]);
    expect(found("select json_extract(a, '$.b'), json_set(a, '$.b', 1)")).toEqual([
      "1: json_extract",
      "1: json_set",
    ]);
    expect(found("delete from sqlite_sequence")).toEqual(["1: sqlite_sequence"]);
    expect(found("pos integer primary key autoincrement")).toEqual(["1: autoIncrement"]);
    expect(found("pos integer primary key autoincrements")).toEqual([]);
  });

  it("number the lines from 1, and list a line's rules in the order of their names", () => {
    expect(found("select 1;\nselect rowid;\n\nselect datetime(a), date(b) from rowid;")).toEqual([
      "2: rowid",
      "4: date(",
      "4: datetime(",
      "4: rowid",
    ]);
  });

  it("read a comment and a string as they would a statement", () => {
    expect(found("// the outbox needs no AUTOINCREMENT")).toEqual(["1: autoIncrement"]);
    expect(found("const a = 'select rowid from t';")).toEqual(["1: rowid"]);
  });

  it("explain each rule in a sentence that says what to write instead", () => {
    for (const rule of rules) {
      expect(rule.instead, rule.name).toMatch(/^[A-Z].+\.$/u);
    }
  });
});

describe("a column without a type, by example", () => {
  it("is refused where SQLite lets it be and Postgres does not", () => {
    expect(found("create table t (a, b integer)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table t (a integer, b)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table t (\n  a integer,\n  b not null,\n  c text\n)")).toEqual([
      `3: ${untypedColumn}`,
    ]);
    expect(found("create table t (a primary key)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table t (`a` default 1)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table t ([a] unique)")).toEqual([`1: ${untypedColumn}`]);
    expect(found('create table t ("a b")')).toEqual([`1: ${untypedColumn}`]);
    expect(found('create table "my table" ("a b")')).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table main.t (a)")).toEqual([`1: ${untypedColumn}`]);
  });

  it("is refused in a table whose name is quoted around a space, or has no space before its columns", () => {
    expect(found("create table `my table` (a)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table [my table] (a)")).toEqual([`1: ${untypedColumn}`]);
    expect(found('create table "my table" (a)')).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table t(a)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table t \n (a)")).toEqual([`2: ${untypedColumn}`]);
  });

  it("passes a typed column, a table constraint and a comma or parenthesis in a default or a type", () => {
    expect(
      found(
        "create table t (a integer, `b` text default 'x,y)', c numeric(10,2) not null, d varchar(5), e double precision)",
      ),
    ).toEqual([]);
    expect(
      found(
        "create table t (a integer, b integer, primary key (a, b), unique (a), foreign key (a) references u (id), check (a > 0), constraint k unique (b))",
      ),
    ).toEqual([]);
    expect(found('create table "my table" ("a b" integer, `c,d` text, [e f] text)')).toEqual([]);
  });

  it("passes a column spaced wide from its type, and a type whose name starts or ends like a keyword", () => {
    expect(found("create table t (a   text, b\n\tinteger)")).toEqual([]);
    expect(found("create table t (a checksum, b asset, c canvas, d nullable, e notes)")).toEqual(
      [],
    );
  });

  it("reads each CREATE TABLE of a text, in any spelling of the statement", () => {
    expect(
      found(
        "create table a (x integer);\nCREATE TEMP TABLE b (y);\ncreate table if not exists c (z)",
      ),
    ).toEqual([`2: ${untypedColumn}`, `3: ${untypedColumn}`]);
    expect(found("create temporary table b (y)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create temp \n table b (y)")).toEqual([`2: ${untypedColumn}`]);
    expect(found("create temporary  table b (y)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table if  not  exists  c (z)")).toEqual([`1: ${untypedColumn}`]);
    expect(found("create table if\nnot\nexists\nc (z)")).toEqual([`4: ${untypedColumn}`]);
  });

  it("looks at nothing that is not a column list, and does not fail on one that never closes", () => {
    expect(found("create table t as select a from u")).toEqual([]);
    expect(found("create table t (a integer, b")).toEqual([]);
    expect(found("create index i on t (a, b)")).toEqual([]);
    expect(found("recreate table t (a)")).toEqual([]);
  });
});

const inProject = <T>(files: Readonly<Record<string, string>>, run: (folder: string) => T): T => {
  const folder = mkdtempSync(join(tmpdir(), "portable-sql-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(folder, path, ".."), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
    return run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

/** The files `checkTree` reads, relative to a folder that holds one offending file in `src` and one in `lib`. */
const filesRead = (sources?: readonly string[]): string[] =>
  inProject({ "src/a.ts": "select rowid", "lib/b.ts": "select rowid" }, (folder) =>
    (sources === undefined ? checkTree(folder) : checkTree(folder, sources)).files.map((file) =>
      relative(folder, file),
    ),
  );

describe("the tree the rules read", () => {
  it("holds nothing that Postgres lacks, in the kit's core", () => {
    const { files, offences } = checkTree(root, [join("src", "core")]);
    expect(offences).toEqual([]);
    expect(files.length).toBeGreaterThan(70);
    expect(files).toContain(join(root, "src", "core", "adapters", "d1", "outbox.ts"));
    expect(files).not.toContain(join(root, "src", "gates", "portable-sql.ts"));
  });

  it("reads the folders it is given whole, and src alone when it is given none", () => {
    expect(filesRead()).toEqual([join("src", "a.ts")]);
    expect(filesRead(["lib"])).toEqual([join("lib", "b.ts")]);
    expect(new Set(filesRead(["src", "lib", "absent"]))).toEqual(
      new Set([join("src", "a.ts"), join("lib", "b.ts")]),
    );
  });

  it("sets the migrations that came before the rules aside, and only those, since 0002 has AUTOINCREMENT", () => {
    const before = inProject(
      { "migrations/d1/0006_x.sql": "pos integer primary key autoincrement" },
      (folder) => checkTree(folder),
    );
    expect(before).toEqual({ files: [], offences: [] });
    const from = inProject(
      { "migrations/d1/0007_x.sql": "pos integer primary key autoincrement" },
      (folder) => checkTree(folder),
    );
    expect(from.offences).toEqual([
      "migrations/d1/0007_x.sql:1: autoIncrement. Postgres has no AUTOINCREMENT. Number the row in the INSERT, as outbox.pos does.",
    ]);
  });

  it("reads a migration whose name has no number", () => {
    const { offences } = inProject({ "migrations/d1/extra.sql": "select rowid" }, (folder) =>
      checkTree(folder),
    );
    expect(offences).toEqual([
      "migrations/d1/extra.sql:1: rowid. Postgres has no rowid. Name a primary key column and use it.",
    ]);
  });

  it("says what to write for a column that has no type", () => {
    const { offences } = inProject({ "src/t.sql": "\ncreate table t (a)" }, (folder) =>
      checkTree(folder),
    );
    expect(offences).toEqual([
      "src/t.sql:2: column without a type. Give the column a type, as Postgres requires.",
    ]);
  });

  it("reads a migration whose number is not at the start of its name, which is no migration number", () => {
    const { offences } = inProject({ "migrations/d1/draft_0003_x.sql": "select rowid" }, (folder) =>
      checkTree(folder),
    );
    expect(offences).toEqual([
      "migrations/d1/draft_0003_x.sql:1: rowid. Postgres has no rowid. Name a primary key column and use it.",
    ]);
  });

  it("reads a .ts and a .sql file under src, at any depth, and no other file", () => {
    const files = inProject(
      {
        "src/a.ts": "const a = 1;",
        "src/deep/er/b.sql": "select 1;",
        "src/c.ts.map": "select rowid",
        "src/d.sqlite": "select rowid",
        "src/e.md": "select rowid",
        "src/sql": "select rowid",
      },
      (folder) => checkTree(folder).files.map((file) => relative(folder, file)),
    );
    expect(new Set(files)).toEqual(
      new Set([join("src", "a.ts"), join("src", "deep", "er", "b.sql")]),
    );
  });

  it("copes with a project that has no src or no migrations folder", () => {
    expect(inProject({}, (folder) => checkTree(folder))).toEqual({ files: [], offences: [] });
    expect(
      inProject({ "src/a.ts": "const a = 1;" }, (folder) => checkTree(folder)).files,
    ).toHaveLength(1);
  });
});

const mainOn = (folder: string) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = main(folder, {
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout, stderr };
};

describe("main", () => {
  it("returns 0 and counts the files it read when nothing is refused", () => {
    expect(
      inProject({ "src/a.ts": "const a = 1;", "migrations/d1/0007_a.sql": "select 1;" }, mainOn),
    ).toEqual({
      code: 0,
      stdout: ["portable-sql: 2 files read, no SQLite-only construct\n"],
      stderr: [],
    });
  });

  it("returns 1, names each offence on stderr and counts them, and says nothing on stdout", () => {
    expect(
      inProject(
        {
          "src/a.ts": "const q = sql`select rowid from t`;",
          "migrations/d1/0008_a.sql": "select 1;\nreplace into t (a) values (1);",
        },
        mainOn,
      ),
    ).toEqual({
      code: 1,
      stdout: [],
      stderr: [
        "portable-sql: src/a.ts:1: rowid. Postgres has no rowid. Name a primary key column and use it.\n",
        "portable-sql: migrations/d1/0008_a.sql:2: REPLACE INTO. Write ON CONFLICT (...) DO UPDATE, which Postgres reads too.\n",
        "portable-sql: FAIL (2 refused)\n",
      ],
    });
  });
});

const run = (files: Readonly<Record<string, string>>) =>
  inProject(files, (folder) => {
    writeStubConfig(folder);
    return serviceKit("portable-sql", [], { cwd: folder });
  });

describe("service-kit portable-sql", () => {
  it("passes a project that holds nothing SQLite-only, and says how many files it read", () => {
    expect(run({ "src/a.ts": "const a = 1;", "migrations/d1/0007_a.sql": "select 1;" })).toEqual({
      status: 0,
      stdout: "portable-sql: 2 files read, no SQLite-only construct\n",
      stderr: "",
    });
  });

  it("fails on a project that does, naming each offence and counting them", () => {
    expect(
      run({
        "src/a.ts": "const q = sql`select rowid from t`;",
        "migrations/d1/0008_a.sql": "select 1;\nreplace into t (a) values (1);",
      }),
    ).toEqual({
      status: 1,
      stdout: "",
      stderr: [
        "portable-sql: src/a.ts:1: rowid. Postgres has no rowid. Name a primary key column and use it.",
        "portable-sql: migrations/d1/0008_a.sql:2: REPLACE INTO. Write ON CONFLICT (...) DO UPDATE, which Postgres reads too.",
        "portable-sql: FAIL (2 refused)",
        "",
      ].join("\n"),
    });
  });

  it("passes the fixture service, from a folder below its root", () => {
    const { status, stdout, stderr } = serviceKit("portable-sql", [], {
      cwd: join(root, "tests", "fixtures", "service", "src"),
    });
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(stdout).toMatch(/^portable-sql: \d+ files read, no SQLite-only construct\n$/u);
  });

  it("refuses to run outside a service, and says so", () => {
    const { status, stdout, stderr } = inProject({ "src/a.ts": "const a = 1;" }, (folder) =>
      serviceKit("portable-sql", [], { cwd: folder }),
    );
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("no kit.config.ts");
  });
});

describe("the portable-sql run, as the CLI calls it", () => {
  it("reads the SQL of the root it is given, and says on stdout how many files it read", () => {
    expect(
      inProject({ "src/a.ts": "const a = 1;", "migrations/d1/0007_a.sql": "select 1;" }, (folder) =>
        capturedSync(() => runPortableSql([], folder)),
      ),
    ).toEqual({
      code: 0,
      stdout: "portable-sql: 2 files read, no SQLite-only construct\n",
      stderr: "",
    });
  });

  it("names each offence on stderr, and returns 1", () => {
    expect(
      inProject({ "src/a.ts": "const q = sql`select rowid from t`;" }, (folder) =>
        capturedSync(() => runPortableSql([], folder)),
      ),
    ).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "portable-sql: src/a.ts:1: rowid. Postgres has no rowid. Name a primary key column and use it.\nportable-sql: FAIL (1 refused)\n",
    });
  });
});
