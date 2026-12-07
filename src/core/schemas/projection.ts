import type { z } from "zod";
import type { Projection, Scalar } from "../events/projection.ts";

/** The columns the kit writes itself, so an event's `data` cannot name them. */
const kitColumns: ReadonlySet<string> = new Set(["id", "seq", "deleted"]);

const identifier = /^[a-z][a-z0-9_]*$/u;

interface ProjectionSpec<Column extends string> {
  readonly table: string;
  readonly subjectType: string;
  readonly types: readonly string[];
  /** The columns the table holds besides `id`, `seq` and `deleted`. */
  readonly columns: readonly Column[];
  /** The columns a tombstone empties. */
  readonly personal: readonly Column[];
  /**
   * Reads an event's `data` into a value for each of `columns`, and a column it leaves out is read
   * as null. It is not strict: it ignores a field of `data` it does not name, as every reader of an
   * event must.
   */
  readonly schema: z.ZodType<Readonly<Partial<Record<Column, Scalar | undefined>>>>;
}

const refuse = (table: string, problem: string): never => {
  throw new Error(`Projection ${table}: ${problem}.`);
};

/**
 * A projection that reads an event's `data` through a zod schema. It throws when the declaration
 * cannot work, so a mistake stops the Worker where it starts and not at the first event: a name
 * that is not a plain lowercase identifier, a column that the kit writes itself, a column twice, a
 * personal column that is not one of the columns, or no event type.
 */
export const defineProjection = <const Column extends string>(
  spec: ProjectionSpec<Column>,
): Projection => {
  const names = [spec.table, ...spec.columns];
  const badName = names.find((name) => !identifier.test(name));
  if (badName !== undefined) {
    refuse(spec.table, `${badName} is not a lowercase identifier`);
  }
  const reserved = spec.columns.find((column) => kitColumns.has(column));
  if (reserved !== undefined) {
    refuse(spec.table, `column ${reserved} is written by the kit`);
  }
  if (new Set(spec.columns).size !== spec.columns.length) {
    refuse(spec.table, "a column is declared twice");
  }
  const stray = spec.personal.find((column) => !spec.columns.includes(column));
  if (stray !== undefined) {
    refuse(spec.table, `personal column ${stray} is not one of its columns`);
  }
  if (spec.types.length === 0) {
    refuse(spec.table, "it reads no event type");
  }
  return {
    table: spec.table,
    subjectType: spec.subjectType,
    types: spec.types,
    columns: spec.columns,
    personal: spec.personal,
    read: (data) => {
      const parsed = spec.schema.safeParse(data);
      return parsed.success
        ? Object.fromEntries(spec.columns.map((column) => [column, parsed.data[column] ?? null]))
        : undefined;
    },
  };
};
