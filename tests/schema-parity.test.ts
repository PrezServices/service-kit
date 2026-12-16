import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import {
  bigint,
  check as pgCheck,
  index as pgIndex,
  integer as pgInteger,
  primaryKey as pgPrimaryKey,
  pgTable,
  text as pgText,
  unique as pgUnique,
  uniqueIndex as pgUniqueIndex,
} from "drizzle-orm/pg-core";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { afterAll, describe, expect, it } from "vitest";
import * as kitSqlite from "../src/core/adapters/d1/schema.ts";
import {
  differences,
  type Io,
  main,
  run as runSchemaParity,
  shapeOfPostgres,
  shapeOfSqlite,
  shippedTables,
} from "../src/gates/schema-parity.ts";
import { captured } from "./support/capture.ts";
import { serviceKit, writeStubConfig } from "./support/cli.ts";

const project = join(import.meta.dirname, "..");
const fixtureService = join(import.meta.dirname, "fixtures", "service");
const itemsSchema = join("src", "adapters", "d1", "schema.ts");
const itemsMirror = join("src", "adapters", "d1", "schema.pg.ts");

const said = (
  original: Parameters<typeof shapeOfSqlite>[0],
  mirror: Parameters<typeof shapeOfPostgres>[0],
): string[] => differences([shapeOfSqlite(original)], [shapeOfPostgres(mirror)]);

const plain = sqliteTable("t", { id: text("id").primaryKey(), n: integer("n").notNull() });
const plainMirror = pgTable("t", { id: pgText("id").primaryKey(), n: pgInteger("n").notNull() });

describe("schema-parity: tables", () => {
  it("passes a mirror with the same tables, columns and keys", () => {
    expect(said(plain, plainMirror)).toEqual([]);
  });

  it("names a table that has no mirror, and a mirror that has no table", () => {
    const other = pgTable("other", { id: pgText("id").primaryKey() });
    expect(differences([shapeOfSqlite(plain)], [])).toEqual([
      "t: a table in schema.ts with no mirror",
    ]);
    expect(differences([], [shapeOfPostgres(other)])).toEqual([
      "other: a table in a schema.pg.ts with no table in schema.ts",
    ]);
  });

  it("matches tables by name, not by position", () => {
    const second = sqliteTable("second", { id: text("id").primaryKey() });
    const secondMirror = pgTable("second", { id: pgText("id").primaryKey() });
    expect(
      differences(
        [shapeOfSqlite(plain), shapeOfSqlite(second)],
        [shapeOfPostgres(secondMirror), shapeOfPostgres(plainMirror)],
      ),
    ).toEqual([]);
  });
});

describe("schema-parity: columns", () => {
  it("names a column the mirror lacks", () => {
    const mirror = pgTable("t", { id: pgText("id").primaryKey() });
    expect(said(plain, mirror)).toEqual(["t.n: in schema.ts and not in the mirror"]);
  });

  it("names a column the mirror has and schema.ts does not", () => {
    const mirror = pgTable("t", {
      id: pgText("id").primaryKey(),
      n: pgInteger("n").notNull(),
      extra: pgText("extra"),
    });
    expect(said(plain, mirror)).toEqual(["t.extra: in the mirror and not in schema.ts"]);
  });

  it("names columns in another order, which an insert without a column list reads by position", () => {
    const mirror = pgTable("t", { n: pgInteger("n").notNull(), id: pgText("id").primaryKey() });
    expect(said(plain, mirror)).toEqual([
      't: schema.ts has the columns in the order "id", "n" and the mirror has "n", "id"',
    ]);
  });

  it("does not call a missing column an order difference too", () => {
    const mirror = pgTable("t", { id: pgText("id").primaryKey() });
    expect(said(plain, mirror).filter((line) => line.includes("in the order"))).toEqual([]);
    const swapped = pgTable("t", { n: pgInteger("n").notNull(), other: pgText("other") });
    expect(said(plain, swapped).filter((line) => line.includes("in the order"))).toEqual([]);
  });

  it("names a type that differs", () => {
    const mirror = pgTable("t", { id: pgText("id").primaryKey(), n: pgText("n").notNull() });
    expect(said(plain, mirror)).toEqual([
      "t.n: schema.ts has the type integer and the mirror has text, where integer is expected",
    ]);
  });

  it("names nullability that differs, both ways", () => {
    const nullable = pgTable("t", { id: pgText("id").primaryKey(), n: pgInteger("n") });
    expect(said(plain, nullable)).toEqual([
      "t.n: schema.ts has notNull true and the mirror has false",
    ]);
    const optional = sqliteTable("t", { id: text("id").primaryKey(), n: integer("n") });
    expect(said(optional, plainMirror)).toEqual([
      "t.n: schema.ts has notNull false and the mirror has true",
    ]);
  });

  it("names a default that differs, whichever side has none", () => {
    const withZero = sqliteTable("t", { n: integer("n").notNull().default(0) });
    const withNone = sqliteTable("t", { n: integer("n").notNull() });
    const mirrorZero = pgTable("t", { n: pgInteger("n").notNull().default(0) });
    const mirrorOne = pgTable("t", { n: pgInteger("n").notNull().default(1) });
    const mirrorNone = pgTable("t", { n: pgInteger("n").notNull() });
    expect(said(withZero, mirrorZero)).toEqual([]);
    expect(said(withNone, mirrorNone)).toEqual([]);
    expect(said(withZero, mirrorNone)).toEqual([
      "t.n: schema.ts has the default 0 and the mirror has none",
    ]);
    expect(said(withNone, mirrorOne)).toEqual([
      "t.n: schema.ts has the default none and the mirror has 1",
    ]);
    expect(said(withZero, mirrorOne)).toEqual([
      "t.n: schema.ts has the default 0 and the mirror has 1",
    ]);
  });

  it("compares a default written as SQL by the SQL it renders", () => {
    const original = sqliteTable("t", { n: integer("n").default(sql`1 + 1`) });
    expect(said(original, pgTable("t", { n: pgInteger("n").default(sql`1 + 1`) }))).toEqual([]);
    expect(said(original, pgTable("t", { n: pgInteger("n").default(sql`1 + 2`) }))).toEqual([
      "t.n: schema.ts has the default 1 + 1 and the mirror has 1 + 2",
    ]);
  });
});

describe("schema-parity: bigint", () => {
  it("takes bigint for the positions that grow without bound", () => {
    expect(
      said(
        sqliteTable("outbox", { pos: integer("pos").primaryKey() }),
        pgTable("outbox", { pos: bigint("pos", { mode: "number" }).primaryKey() }),
      ),
    ).toEqual([]);
    expect(
      said(
        sqliteTable("deliveries", { eventPos: integer("event_pos").notNull() }),
        pgTable("deliveries", { eventPos: bigint("event_pos", { mode: "number" }).notNull() }),
      ),
    ).toEqual([]);
    expect(
      said(
        sqliteTable("pruned_through", { pos: integer("pos").notNull() }),
        pgTable("pruned_through", { pos: bigint("pos", { mode: "number" }).notNull() }),
      ),
    ).toEqual([]);
  });

  it("refuses a listed position the mirror holds as integer", () => {
    expect(
      said(
        sqliteTable("outbox", { pos: integer("pos").primaryKey() }),
        pgTable("outbox", { pos: pgInteger("pos").primaryKey() }),
      ),
    ).toEqual([
      "outbox.pos: schema.ts has the type integer and the mirror has integer, where bigint is expected",
    ]);
  });

  it("refuses a bigint the list does not name", () => {
    expect(
      said(
        sqliteTable("other", { pos: integer("pos").primaryKey() }),
        pgTable("other", { pos: bigint("pos", { mode: "number" }).primaryKey() }),
      ),
    ).toEqual([
      "other.pos: schema.ts has the type integer and the mirror has bigint, where integer is expected",
    ]);
  });

  it("does not take a bigint for a text column the list names", () => {
    expect(
      said(
        sqliteTable("outbox", { pos: text("pos").primaryKey() }),
        pgTable("outbox", { pos: bigint("pos", { mode: "number" }).primaryKey() }),
      ),
    ).toEqual([
      "outbox.pos: schema.ts has the type text and the mirror has bigint, where text is expected",
    ]);
  });
});

describe("schema-parity: keys", () => {
  it("names a primary key that differs, on a column or across several", () => {
    const original = sqliteTable("t", { a: text("a").notNull(), b: text("b").notNull() }, (t) => [
      primaryKey({ columns: [t.a, t.b] }),
    ]);
    const same = pgTable("t", { a: pgText("a").notNull(), b: pgText("b").notNull() }, (t) => [
      pgPrimaryKey({ columns: [t.a, t.b] }),
    ]);
    const narrower = pgTable("t", { a: pgText("a").notNull(), b: pgText("b").notNull() }, (t) => [
      pgPrimaryKey({ columns: [t.a] }),
    ]);
    const reversed = pgTable("t", { a: pgText("a").notNull(), b: pgText("b").notNull() }, (t) => [
      pgPrimaryKey({ columns: [t.b, t.a] }),
    ]);
    const none = pgTable("t", { a: pgText("a").notNull(), b: pgText("b").notNull() });
    expect(said(original, same)).toEqual([]);
    expect(said(original, narrower)).toEqual([
      't: schema.ts has the primary key "a", "b" and the mirror has "a"',
    ]);
    expect(said(original, reversed)).toEqual([
      't: schema.ts has the primary key "a", "b" and the mirror has "b", "a"',
    ]);
    expect(said(original, none)).toEqual([
      't: schema.ts has the primary key "a", "b" and the mirror has none',
    ]);
    expect(
      said(plain, pgTable("t", { id: pgText("id").notNull(), n: pgInteger("n").notNull() })),
    ).toEqual(['t: schema.ts has the primary key "id" and the mirror has none']);
  });

  it("names a unique constraint that differs, on a column or across several", () => {
    const original = sqliteTable(
      "t",
      { a: text("a").unique(), b: text("b"), c: text("c") },
      (t) => [unique("t_b_c").on(t.b, t.c)],
    );
    const same = pgTable("t", { a: pgText("a").unique(), b: pgText("b"), c: pgText("c") }, (t) => [
      pgUnique("t_b_c").on(t.b, t.c),
    ]);
    const lost = pgTable("t", { a: pgText("a"), b: pgText("b"), c: pgText("c") }, (t) => [
      pgUnique("t_b_c").on(t.b, t.c),
    ]);
    const narrower = pgTable(
      "t",
      { a: pgText("a").unique(), b: pgText("b"), c: pgText("c") },
      (t) => [pgUnique("t_b").on(t.b)],
    );
    expect(said(original, same)).toEqual([]);
    expect(said(original, lost)).toEqual([
      't: schema.ts has the unique constraints "a", "b,c" and the mirror has "b,c"',
    ]);
    expect(said(original, narrower)).toEqual([
      't: schema.ts has the unique constraints "a", "b,c" and the mirror has "a", "b"',
    ]);
    expect(
      said(sqliteTable("t", { a: text("a") }), pgTable("t", { a: pgText("a").unique() })),
    ).toEqual(['t: schema.ts has the unique constraints none and the mirror has "a"']);
  });

  it("refuses a table with a foreign key or a check, which it does not compare", () => {
    const parent = sqliteTable("parent", { id: text("id").primaryKey() });
    const parentMirror = pgTable("parent", { id: pgText("id").primaryKey() });
    const child = sqliteTable("child", { parentId: text("parent_id").references(() => parent.id) });
    const childMirror = pgTable("child", {
      parentId: pgText("parent_id").references(() => parentMirror.id),
    });
    expect(said(child, childMirror)).toEqual([
      "child: has a foreign key, which this check does not compare",
      "child: has a foreign key, which this check does not compare",
    ]);
    const checked = sqliteTable("c", { n: integer("n") }, (t) => [check("c_n", sql`${t.n} > 0`)]);
    const checkedMirror = pgTable("c", { n: pgInteger("n") }, (t) => [
      pgCheck("c_n", sql`${t.n} > 0`),
    ]);
    expect(said(checked, checkedMirror)).toEqual([
      "c: has a check constraint, which this check does not compare",
      "c: has a check constraint, which this check does not compare",
    ]);
  });
});

describe("schema-parity: indexes", () => {
  const original = sqliteTable(
    "t",
    { a: text("a").notNull(), b: integer("b").notNull(), c: text("c").notNull() },
    (t) => [
      uniqueIndex("t_a_b").on(t.a, t.b),
      index("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
    ],
  );
  const columns = {
    a: pgText("a").notNull(),
    b: pgInteger("b").notNull(),
    c: pgText("c").notNull(),
  };

  it("passes the same indexes, however they are ordered in the table", () => {
    const mirror = pgTable("t", columns, (t) => [
      pgIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
      pgUniqueIndex("t_a_b").on(t.a, t.b),
    ]);
    expect(said(original, mirror)).toEqual([]);
  });

  it("names an index the mirror lacks, and one it has that schema.ts does not", () => {
    const lacking = pgTable("t", columns, (t) => [pgUniqueIndex("t_a_b").on(t.a, t.b)]);
    expect(said(original, lacking)).toEqual([
      "t: index t_pending is in schema.ts and not in the mirror",
    ]);
    const extra = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.a, t.b),
      pgIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
      pgIndex("t_extra").on(t.c),
    ]);
    expect(said(original, extra)).toEqual([
      "t: index t_extra is in the mirror and not in schema.ts",
    ]);
  });

  it("names an index that stopped being unique, or became unique", () => {
    const loose = pgTable("t", columns, (t) => [
      pgIndex("t_a_b").on(t.a, t.b),
      pgIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
    ]);
    expect(said(original, loose)).toEqual([
      "t: index t_a_b: schema.ts has unique true and the mirror has false",
    ]);
    const strict = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.a, t.b),
      pgUniqueIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
    ]);
    expect(said(original, strict)).toEqual([
      "t: index t_pending: schema.ts has unique false and the mirror has true",
    ]);
  });

  it("names an index over other columns, or the same ones in another order", () => {
    const other = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.a, t.c),
      pgIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
    ]);
    expect(said(original, other)).toEqual([
      't: index t_a_b: schema.ts has the columns "a", "b" and the mirror has "a", "c"',
    ]);
    const reversed = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.b, t.a),
      pgIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
    ]);
    expect(said(original, reversed)).toEqual([
      't: index t_a_b: schema.ts has the columns "a", "b" and the mirror has "b", "a"',
    ]);
  });

  it("names a partial index whose where was dropped or changed, and a full index that gained one", () => {
    const dropped = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.a, t.b),
      pgIndex("t_pending").on(t.a),
    ]);
    expect(said(original, dropped)).toEqual([
      't: index t_pending: schema.ts has the where "t"."c" <> \'sent\' and the mirror has none',
    ]);
    const changed = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.a, t.b),
      pgIndex("t_pending").on(t.a).where(sql`${t.c} = 'pending'`),
    ]);
    expect(said(original, changed)).toEqual([
      't: index t_pending: schema.ts has the where "t"."c" <> \'sent\' and the mirror has "t"."c" = \'pending\'',
    ]);
    const gained = pgTable("t", columns, (t) => [
      pgUniqueIndex("t_a_b").on(t.a, t.b).where(sql`${t.c} <> 'sent'`),
      pgIndex("t_pending").on(t.a).where(sql`${t.c} <> 'sent'`),
    ]);
    expect(said(original, gained)).toEqual([
      't: index t_a_b: schema.ts has the where none and the mirror has "t"."c" <> \'sent\'',
    ]);
  });

  it("reads an expression in an index by the SQL it renders", () => {
    const withExpression = sqliteTable("t", { a: text("a") }, (t) => [
      index("t_lower").on(sql`lower(${t.a})`),
    ]);
    const same = pgTable("t", { a: pgText("a") }, (t) => [
      pgIndex("t_lower").on(sql`lower(${t.a})`),
    ]);
    const other = pgTable("t", { a: pgText("a") }, (t) => [
      pgIndex("t_lower").on(sql`upper(${t.a})`),
    ]);
    expect(said(withExpression, same)).toEqual([]);
    expect(said(withExpression, other)).toEqual([
      't: index t_lower: schema.ts has the columns "lower("t"."a")" and the mirror has "upper("t"."a")"',
    ]);
  });
});

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A copy of the fixture service's own schemas, with `edits` made to them, in a folder that is a
 * service root and finds the project's `node_modules`, where drizzle-orm is installed.
 */
const fixture = (edits: Record<string, (source: string) => string>): string => {
  const root = mkdtempSync(join(tmpdir(), "schema-parity-test-"));
  roots.push(root);
  cpSync(join(fixtureService, "src"), join(root, "src"), { recursive: true });
  writeStubConfig(root);
  symlinkSync(join(project, "node_modules"), join(root, "node_modules"));
  for (const [file, edit] of Object.entries(edits)) {
    const before = readFileSync(join(root, file), "utf8");
    const after = edit(before);
    expect(after, `the edit to ${file} changed nothing`).not.toBe(before);
    writeFileSync(join(root, file), after);
  }
  return root;
};

const gate = (root: string): { readonly status: number | null; readonly output: string } => {
  const run = serviceKit("schema-parity", [], { cwd: root });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
};

/** An `Io` that keeps what the check says, in order, as one string. */
const collect = (): { readonly io: Io; readonly heard: () => string } => {
  const lines: string[] = [];
  const keep = (line: string): void => {
    lines.push(line);
  };
  return { io: { stdout: keep, stderr: keep }, heard: () => lines.join("") };
};

/**
 * The kit's Postgres mirror with `edit` made to its source, loaded from a folder of its own, as the
 * kit tables a check is run with. The kit's tables are in the package, so a test cannot edit them in
 * place the way it edits a service's files.
 */
const withKitMirror = async (
  edit: (source: string) => string,
): Promise<{ readonly status: number; readonly output: string }> => {
  const root = mkdtempSync(join(tmpdir(), "schema-parity-kit-"));
  roots.push(root);
  symlinkSync(join(project, "node_modules"), join(root, "node_modules"));
  const before = readFileSync(
    join(project, "src", "core", "adapters", "d1", "schema.pg.ts"),
    "utf8",
  );
  const after = edit(before);
  expect(after, "the edit to the kit's mirror changed nothing").not.toBe(before);
  const file = join(root, "schema.pg.ts");
  writeFileSync(file, after);
  const postgres: unknown = await import(pathToFileURL(file).href);
  const { io, heard } = collect();
  const status = await main(fixtureService, io, { sqlite: kitSqlite, postgres });
  return { status, output: heard() };
};

describe("the schema parity check, run on the fixture service", () => {
  it("passes on the schemas and mirrors this package ships, and the service's own", async () => {
    const { io, heard } = collect();
    const status = await main(fixtureService, io, shippedTables);
    expect(heard()).toContain("11 tables");
    expect(status).toBe(0);
  });

  it("passes on the schemas of a service, run as the command from a folder below its root", () => {
    const root = fixture({});
    const run = serviceKit("schema-parity", [], { cwd: join(root, "src", "adapters") });
    expect(run.stdout).toContain("11 tables");
    expect(run.status).toBe(0);
  });

  it("compares the kit's tables the package ships, when it is given no others", async () => {
    const { io, heard } = collect();
    const without = await main(fixtureService, io);
    expect(without).toBe(0);
    expect(heard()).toContain("11 tables");
  });

  it("refuses a column dropped from the kit's mirror", async () => {
    const run = await withKitMirror((source) =>
      source.replace('  revokedAt: text("revoked_at"),\n', ""),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("api_keys.revoked_at: in schema.ts and not in the mirror");
    expect(run.output).toContain("schema-parity: FAIL (1 differences)");
  });

  it("refuses the partial index of the deliveries when its where is taken off", async () => {
    const run = await withKitMirror((source) => source.replace(/\s+\.where\(sql`[^`]*`\)/u, ""));
    expect(run.status).toBe(1);
    expect(run.output).toContain("deliveries: index deliveries_pending: schema.ts has the where");
  });

  it("refuses a unique index that lost its columns' uniqueness", async () => {
    const run = await withKitMirror((source) =>
      source.replace('uniqueIndex("outbox_subject_unique")', 'index("outbox_subject_unique")'),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain(
      "outbox: index outbox_subject_unique: schema.ts has unique true and the mirror has false",
    );
  });

  it("refuses a context table that has no mirror", () => {
    const run = gate(
      fixture({ [itemsMirror]: (source) => source.replace('pgTable("items"', 'pgTable("things"') }),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("items: a table in schema.ts with no mirror");
    expect(run.output).toContain("things: a table in a schema.pg.ts with no table in schema.ts");
  });

  it("refuses a position held as integer where it grows without bound", async () => {
    const run = await withKitMirror((source) =>
      source.replace('bigint("pos", { mode: "number" })', 'integer("pos")'),
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain(
      "outbox.pos: schema.ts has the type integer and the mirror has integer, where bigint is expected",
    );
  });
});

/** A folder with nothing in it, which no schema parity check has a service in. */
const emptyFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "schema-parity-empty-"));
  roots.push(folder);
  return folder;
};

const parityLine = (tables: number): string =>
  `schema-parity: ${tables} tables, each mirrored in a schema.pg.ts with the same columns, keys and indexes\n`;

describe("the schema-parity run, as the CLI calls it", () => {
  it("compares the schemas of the root it is given, and says on stdout how many tables it found", async () => {
    expect(await captured(() => runSchemaParity([], fixture({})))).toEqual({
      code: 0,
      stdout: parityLine(11),
      stderr: "",
    });
  });

  it("reads the folder --root names, from the root it is given, over the root itself", async () => {
    const service = fixture({});
    expect(await captured(() => runSchemaParity(["--root", service], emptyFolder()))).toEqual({
      code: 0,
      stdout: parityLine(11),
      stderr: "",
    });
    expect(
      await captured(() => runSchemaParity(["--root", basename(service)], dirname(service))),
    ).toEqual({ code: 0, stdout: parityLine(11), stderr: "" });
  });

  it("holds the kit's own tables alone when the root has no schema files", async () => {
    expect(await captured(() => runSchemaParity([], emptyFolder()))).toEqual({
      code: 0,
      stdout: parityLine(10),
      stderr: "",
    });
  });

  it("leaves an export that is not a table out of both schemas", async () => {
    const root = fixture({
      [itemsSchema]: (source) => `${source}\nexport const label = "not a table";\n`,
      [itemsMirror]: (source) => `${source}\nexport const label = "not a table either";\n`,
    });
    expect(await captured(() => runSchemaParity([], root))).toEqual({
      code: 0,
      stdout: parityLine(11),
      stderr: "",
    });
  });

  it("names each difference on stderr, and returns 1", async () => {
    const root = fixture({
      [itemsMirror]: (source) => source.replace('pgTable("items"', 'pgTable("things"'),
    });
    const ran = await captured(() => runSchemaParity([], root));
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("schema-parity: items: a table in schema.ts with no mirror\n");
  });
});
