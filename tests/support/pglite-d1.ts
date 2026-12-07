import type { PGlite, QueryOptions, Results } from "@electric-sql/pglite";
import type { D1Binding, D1Session } from "../../src/core/adapters/d1/database.ts";
import { inOrder } from "./in-order.ts";

/*
 * A D1 binding over PGlite, so the D1 adapters can run against Postgres in the tests. It is a test
 * double and nothing else: it implements `D1Binding`, which is all that Drizzle's d1 driver needs
 * from D1, and it ships nowhere. The adapters under test are the production ones, handed this
 * binding through `openDatabase`, and the schema is the Postgres one, from `migrations/pg/`.
 *
 * The one translation it makes: `?` placeholders become `$1`, `$2` and so on, in the order they
 * appear. A `?` inside a string literal ('...') or a quoted name ("...") is left alone. SQLite
 * numbers its parameters by position and Postgres by name, and Drizzle's sqlite dialect writes `?`
 * for each. It does not write `?1` or `:name`, so those are not handled.
 *
 * What it does not translate, because production SQL is meant to run on both without it: `INSERT OR
 * IGNORE`, `rowid`, `changes()`, date functions, `->>` and the rest of what `service-kit portable-sql`
 * refuses. A statement that uses one fails here with Postgres's own error, which is the point.
 *
 * Its results are shaped like D1's: when two columns share a name, the later one wins in an object,
 * as in D1, and a Postgres bigint comes back as a number, as D1 answers an integer.
 */

/** What both PGlite and a PGlite transaction can run. */
interface Runner {
  query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>>;
}

/**
 * `query` with its `?` placeholders numbered, as Postgres wants them. A `?` in a string literal or a
 * quoted name stays as it is. A doubled quote inside either closes it and opens it again, so the
 * text between the two stays quoted.
 */
export const numberPlaceholders = (query: string): string => {
  let numbered = "";
  let count = 0;
  let quote: string | undefined;
  for (const char of query) {
    if (quote !== undefined) {
      quote = char === quote ? undefined : quote;
      numbered += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      numbered += char;
    } else if (char === "?") {
      count += 1;
      numbered += `$${count}`;
    } else {
      numbered += char;
    }
  }
  return numbered;
};

interface Answer {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly changes: number;
}

const objectsOf = (answer: Answer): Record<string, unknown>[] =>
  answer.rows.map((row) =>
    Object.fromEntries(answer.columns.map((column, index) => [column, row[index]])),
  );

/** What D1 answers to `all()` and `run()`, and to each statement of a `batch`. */
const resultOf = (answer: Answer) => ({
  success: true,
  results: objectsOf(answer),
  meta: { changes: answer.changes, rows_read: answer.rows.length },
});

/** A D1 prepared statement, with `execute`, which is not D1's: how `batch` runs it in its transaction. */
interface Statement {
  readonly bind: (...values: readonly unknown[]) => Statement;
  readonly all: () => Promise<ReturnType<typeof resultOf>>;
  readonly run: () => Promise<ReturnType<typeof resultOf>>;
  readonly first: (column?: string) => Promise<unknown>;
  readonly raw: () => Promise<readonly (readonly unknown[])[]>;
  readonly execute: (runner: Runner) => Promise<Answer>;
}

const isStatement = (value: unknown): value is Statement =>
  typeof value === "object" &&
  value !== null &&
  "execute" in value &&
  typeof value.execute === "function";

/**
 * A D1 binding over `database`. A session it hands out shares the database and is a thin wrapper:
 * D1 keeps a session's reads in order across replicas, and there is one copy here.
 */
export const createPgliteD1 = (database: PGlite): D1Binding => {
  let queriesRun = 0;
  const queryable = (onRun: (count: number) => void) => {
    const counted = <T>(answered: T): T => {
      queriesRun += 1;
      onRun(queriesRun);
      return answered;
    };
    const statementOf = (query: string, values: readonly unknown[]): Statement => {
      const execute = async (runner: Runner): Promise<Answer> => {
        const results = await runner.query<unknown[]>(numberPlaceholders(query), [...values], {
          rowMode: "array",
        });
        return {
          columns: results.fields.map((field) => field.name),
          rows: results.rows,
          changes: results.affectedRows ?? 0,
        };
      };
      const answer = async (): Promise<Answer> => counted(await execute(database));
      return {
        bind: (...bound) => statementOf(query, bound),
        all: async () => resultOf(await answer()),
        run: async () => resultOf(await answer()),
        first: async (column) => {
          const [row] = objectsOf(await answer());
          if (row === undefined) {
            return null;
          }
          return column === undefined ? row : row[column];
        },
        raw: async () => (await answer()).rows,
        execute,
      };
    };
    return {
      prepare: (query: string): Statement => statementOf(query, []),
      batch: async (given: readonly unknown[]): Promise<unknown[]> => {
        const statements = given.filter((candidate) => isStatement(candidate));
        if (statements.length !== given.length) {
          throw new TypeError("batch takes statements that prepare() made.");
        }
        const answers = await database.transaction((transaction) =>
          inOrder(statements, (statement) => statement.execute(transaction)),
        );
        return counted(answers.map((answered) => resultOf(answered)));
      },
    };
  };
  return {
    ...queryable(() => undefined),
    withSession: (): D1Session => {
      let last: number | undefined;
      return {
        ...queryable((count) => {
          last = count;
        }),
        getBookmark: () => (last === undefined ? null : `pglite-${last}`),
      };
    },
  };
};
