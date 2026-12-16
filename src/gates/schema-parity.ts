import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { is, SQL } from "drizzle-orm";
import { getTableConfig as getPostgresConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";
import {
  getTableConfig as getSqliteConfig,
  SQLiteSyncDialect,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import * as kitPostgres from "../core/adapters/d1/schema.pg.ts";
import * as kitSqlite from "../core/adapters/d1/schema.ts";

/**
 * Fails when a `schema.pg.ts` is not the mirror of the `schema.ts` beside it. The Postgres mirror
 * is what `migrations/pg/` is generated from and what the PGlite suites run on, so a mirror that
 * drifts proves nothing about the SQLite schema the Worker runs on.
 *
 * It compares what a schema says, table by table: the columns in order, each one's type,
 * nullability and default, the primary key, the unique constraints, and every index by name with
 * its columns in order, whether it is unique and its `where`. The order of the columns counts
 * because an `insert ... select` without a column list takes them by position. Foreign keys and
 * check constraints are not compared, so a table that has one is refused rather than passed.
 *
 * `integer` in a `schema.ts` is `integer` in its mirror, with the exceptions in `bigints`: a
 * position that grows without bound, which SQLite's 64-bit integer holds and Postgres's 32-bit
 * `integer` does not. A listed column that is not a `bigint`, and a `bigint` that is not listed,
 * are both refused.
 *
 * The tables of the kit (`core/adapters/d1/schema.ts` and its mirror) are compared as well as the service's own,
 * which are the `schema.ts` and `schema.pg.ts` of `src/adapters/d1/`.
 *
 * `--root` is the service's own folder unless given.
 */

/** The columns the mirror holds as `bigint` where `schema.ts` has an `integer`, as `table.column`. */
export const bigints: ReadonlySet<string> = new Set([
  "outbox.pos",
  "deliveries.event_pos",
  "pruned_through.pos",
  "read_versions.pending_after",
]);

export interface ColumnShape {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  /** The default value as text, or an empty string for a column with none. */
  readonly defaultValue: string;
}

export interface IndexShape {
  readonly name: string;
  readonly unique: boolean;
  readonly columns: readonly string[];
  /** The `where` of a partial index as SQL, or an empty string for an index over every row. */
  readonly where: string;
}

export interface TableShape {
  readonly name: string;
  readonly columns: readonly ColumnShape[];
  readonly primaryKey: readonly string[];
  /** One entry for each unique constraint, its columns joined with a comma, in a stable order. */
  readonly uniques: readonly string[];
  readonly indexes: readonly IndexShape[];
  /** What the shape does not compare and the table has anyway: a foreign key or a check. */
  readonly unsupported: readonly string[];
}

interface ColumnLike {
  readonly name: string;
  readonly notNull: boolean;
  readonly primary: boolean;
  readonly isUnique: boolean;
  readonly default: unknown;
  getSQLType(): string;
}

interface IndexLike {
  readonly config: {
    readonly name?: string | undefined;
    readonly unique: boolean;
    readonly columns: readonly unknown[];
    readonly where?: SQL | undefined;
  };
}

interface ConfigLike {
  readonly name: string;
  readonly columns: readonly ColumnLike[];
  readonly indexes: readonly IndexLike[];
  readonly primaryKeys: readonly { readonly columns: readonly { readonly name: string }[] }[];
  readonly uniqueConstraints: readonly { readonly columns: readonly { readonly name: string }[] }[];
  readonly foreignKeys: readonly unknown[];
  readonly checks: readonly unknown[];
}

/** The name of an indexed column, which drizzle types as possibly missing. */
const nameOf = (column: unknown): string =>
  typeof column === "object" &&
  column !== null &&
  "name" in column &&
  typeof column.name === "string"
    ? column.name
    : "(unnamed)";

const squash = (text: string): string => text.replaceAll(/\s+/gu, " ").trim();

const shapeOf = (config: ConfigLike, render: (sql: SQL) => string): TableShape => {
  const text = (value: unknown): string => (is(value, SQL) ? render(value) : JSON.stringify(value));
  const singlePrimary = config.columns.filter((column) => column.primary).map(({ name }) => name);
  return {
    name: config.name,
    columns: config.columns.map((column) => ({
      name: column.name,
      type: column.getSQLType(),
      notNull: column.notNull,
      defaultValue: column.default === undefined ? "" : text(column.default),
    })),
    primaryKey: [
      ...singlePrimary,
      ...config.primaryKeys.flatMap(({ columns }) => columns.map(({ name }) => name)),
    ],
    uniques: [
      ...config.columns.filter((column) => column.isUnique).map(({ name }) => name),
      ...config.uniqueConstraints.map(({ columns }) => columns.map(({ name }) => name).join(",")),
    ].toSorted((left, right) => left.localeCompare(right, "en")),
    indexes: config.indexes
      .map(({ config: index }) => ({
        name: index.name ?? "(unnamed)",
        unique: index.unique,
        columns: index.columns.map((column) =>
          is(column, SQL) ? squash(render(column)) : nameOf(column),
        ),
        where: index.where === undefined ? "" : squash(render(index.where)),
      }))
      .toSorted((left, right) => left.name.localeCompare(right.name, "en")),
    unsupported: [
      ...(config.foreignKeys.length > 0 ? ["a foreign key"] : []),
      ...(config.checks.length > 0 ? ["a check constraint"] : []),
    ],
  };
};

const sqliteDialect = new SQLiteSyncDialect();
const postgresDialect = new PgDialect();

/** What a `sqliteTable` says, in the terms `differences` compares. */
export const shapeOfSqlite = (table: SQLiteTable): TableShape =>
  shapeOf(getSqliteConfig(table), (sql) => sqliteDialect.sqlToQuery(sql).sql);

/** What a `pgTable` says, in the terms `differences` compares. */
export const shapeOfPostgres = (table: PgTable): TableShape =>
  shapeOf(getPostgresConfig(table), (sql) => postgresDialect.sqlToQuery(sql).sql);

const list = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

const byName = <T extends { readonly name: string }>(shapes: readonly T[]): Map<string, T> =>
  new Map(shapes.map((shape) => [shape.name, shape]));

const columnDifferences = (table: string, sqlite: ColumnShape, pg: ColumnShape): string[] => {
  const where = `${table}.${sqlite.name}`;
  const expectedType = bigints.has(where) && sqlite.type === "integer" ? "bigint" : sqlite.type;
  return [
    ...(pg.type === expectedType
      ? []
      : [
          `${where}: schema.ts has the type ${sqlite.type} and the mirror has ${pg.type}, where ${expectedType} is expected`,
        ]),
    ...(pg.notNull === sqlite.notNull
      ? []
      : [`${where}: schema.ts has notNull ${sqlite.notNull} and the mirror has ${pg.notNull}`]),
    ...(pg.defaultValue === sqlite.defaultValue
      ? []
      : [
          `${where}: schema.ts has the default ${sqlite.defaultValue || "none"} and the mirror has ${pg.defaultValue || "none"}`,
        ]),
  ];
};

const indexDifferences = (table: string, sqlite: IndexShape, pg: IndexShape): string[] => {
  const where = `${table}: index ${sqlite.name}`;
  return [
    ...(pg.unique === sqlite.unique
      ? []
      : [`${where}: schema.ts has unique ${sqlite.unique} and the mirror has ${pg.unique}`]),
    ...(pg.columns.join(",") === sqlite.columns.join(",")
      ? []
      : [
          `${where}: schema.ts has the columns ${list(sqlite.columns)} and the mirror has ${list(pg.columns)}`,
        ]),
    ...(pg.where === sqlite.where
      ? []
      : [
          `${where}: schema.ts has the where ${sqlite.where || "none"} and the mirror has ${pg.where || "none"}`,
        ]),
  ];
};

const orderDifferences = (sqlite: TableShape, pg: TableShape): string[] => {
  const sqliteOrder = sqlite.columns.map(({ name }) => name);
  const pgOrder = pg.columns.map(({ name }) => name);
  const sameColumns =
    sqliteOrder.length === pgOrder.length && sqliteOrder.every((name) => pgOrder.includes(name));
  return sameColumns && sqliteOrder.join(",") !== pgOrder.join(",")
    ? [
        `${sqlite.name}: schema.ts has the columns in the order ${list(sqliteOrder)} and the mirror has ${list(pgOrder)}`,
      ]
    : [];
};

const tableDifferences = (sqlite: TableShape, pg: TableShape): string[] => {
  const columns = byName(pg.columns);
  const mirrored = byName(sqlite.columns);
  const indexes = byName(pg.indexes);
  const sqliteIndexes = byName(sqlite.indexes);
  return [
    ...[...sqlite.unsupported, ...pg.unsupported].map(
      (what) => `${sqlite.name}: has ${what}, which this check does not compare`,
    ),
    ...sqlite.columns
      .filter((column) => !columns.has(column.name))
      .map((column) => `${sqlite.name}.${column.name}: in schema.ts and not in the mirror`),
    ...pg.columns
      .filter((column) => !mirrored.has(column.name))
      .map((column) => `${sqlite.name}.${column.name}: in the mirror and not in schema.ts`),
    ...sqlite.columns.flatMap((column) => {
      const other = columns.get(column.name);
      return other === undefined ? [] : columnDifferences(sqlite.name, column, other);
    }),
    ...orderDifferences(sqlite, pg),
    ...(sqlite.primaryKey.join(",") === pg.primaryKey.join(",")
      ? []
      : [
          `${sqlite.name}: schema.ts has the primary key ${list(sqlite.primaryKey) || "none"} and the mirror has ${list(pg.primaryKey) || "none"}`,
        ]),
    ...(sqlite.uniques.join(";") === pg.uniques.join(";")
      ? []
      : [
          `${sqlite.name}: schema.ts has the unique constraints ${list(sqlite.uniques) || "none"} and the mirror has ${list(pg.uniques) || "none"}`,
        ]),
    ...sqlite.indexes
      .filter((index) => !indexes.has(index.name))
      .map((index) => `${sqlite.name}: index ${index.name} is in schema.ts and not in the mirror`),
    ...pg.indexes
      .filter((index) => !sqliteIndexes.has(index.name))
      .map((index) => `${sqlite.name}: index ${index.name} is in the mirror and not in schema.ts`),
    ...sqlite.indexes.flatMap((index) => {
      const other = indexes.get(index.name);
      return other === undefined ? [] : indexDifferences(sqlite.name, index, other);
    }),
  ];
};

/** Every way the mirror's tables differ from the SQLite tables, one sentence each. Empty when none does. */
export const differences = (
  sqlite: readonly TableShape[],
  postgres: readonly TableShape[],
): string[] => {
  const mirrors = byName(postgres);
  const originals = byName(sqlite);
  return [
    ...sqlite
      .filter((table) => !mirrors.has(table.name))
      .map((table) => `${table.name}: a table in schema.ts with no mirror`),
    ...postgres
      .filter((table) => !originals.has(table.name))
      .map((table) => `${table.name}: a table in a schema.pg.ts with no table in schema.ts`),
    ...sqlite.flatMap((table) => {
      const mirror = mirrors.get(table.name);
      return mirror === undefined ? [] : tableDifferences(table, mirror);
    }),
  ];
};

/** The schema file of the service's context, as drizzle's configs name it. */
const schemaFiles = (root: string, name: string): string[] =>
  [join(root, "src", "adapters", "d1", name)].filter((file) => existsSync(file));

const valuesOf = (module: unknown): unknown[] => {
  if (typeof module !== "object" || module === null) {
    return [];
  }
  const values: unknown[] = Object.values(module);
  return values;
};

const load = async (file: string): Promise<unknown> => {
  const module: unknown = await import(pathToFileURL(file).href);
  return module;
};

const exportsOf = async (files: readonly string[], kit: unknown): Promise<unknown[]> => [
  ...valuesOf(kit),
  ...(await Promise.all(files.map((file) => load(file)))).flatMap((module) => valuesOf(module)),
];

/** The modules that export the kit's own tables, for SQLite and for the Postgres mirror. */
export interface KitTables {
  readonly sqlite: unknown;
  readonly postgres: unknown;
}

/** The kit's tables as this package ships them. */
export const shippedTables: KitTables = { sqlite: kitSqlite, postgres: kitPostgres };

export interface Io {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/**
 * Compares the schemas under `root` with the kit's tables, says what it found through `io`, and returns
 * the exit code. `kit` is the kit's own tables, which are the ones this package ships unless a test
 * hands in others.
 */
export const main = async (
  root: string,
  io: Io,
  kit: KitTables = shippedTables,
): Promise<number> => {
  const sqlite = (await exportsOf(schemaFiles(root, "schema.ts"), kit.sqlite))
    .filter((value) => is(value, SQLiteTable))
    .map((table) => shapeOfSqlite(table));
  const postgres = (await exportsOf(schemaFiles(root, "schema.pg.ts"), kit.postgres))
    .filter((value) => is(value, PgTable))
    .map((table) => shapeOfPostgres(table));
  const found = differences(sqlite, postgres);
  for (const difference of found) {
    io.stderr(`schema-parity: ${difference}\n`);
  }
  if (found.length > 0) {
    io.stderr(
      `schema-parity: FAIL (${found.length} differences). Change the schema.pg.ts to match the schema.ts beside it, then run \`pnpm exec drizzle-kit generate --config drizzle.pg.config.ts --name <what_it_does>\` to bring migrations/pg/ up to it.\n`,
    );
    return 1;
  }
  io.stdout(
    `schema-parity: ${sqlite.length} tables, each mirrored in a schema.pg.ts with the same columns, keys and indexes\n`,
  );
  return 0;
};

/** `service-kit schema-parity`: the schemas of the service at `root`, or of the folder `--root` names. */
export const run = (argv: readonly string[], root: string): Promise<number> => {
  const { values } = parseArgs({ args: [...argv], options: { root: { type: "string" } } });
  return main(values.root === undefined ? root : resolve(root, values.root), {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
};
