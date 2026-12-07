import type { Ulid } from "../schemas/brands.ts";
import type { StoredEvent } from "./outbox.ts";

/** A value one column of a projection holds. */
export type Scalar = string | number | null;

/** The columns of a projection row that come from an event's `data`, by column name. */
export type Fields = Readonly<Record<string, Scalar>>;

/**
 * What a subscriber keeps of a publisher's subject: a table in its own database, holding the
 * subject's latest state. The table has the columns `id` (the subject's id), `seq` and `deleted`,
 * which the kit writes, and one column for each of `columns`, which come from the event's `data`.
 *
 * `personal` names the columns a tombstone empties. They are a subset of `columns`.
 *
 * `read` takes an event's `data` and answers its columns, or undefined when `data` is not what
 * this projection reads. `defineProjection` makes one from a zod schema.
 */
export interface Projection {
  readonly table: string;
  readonly subjectType: string;
  /** The event types this projection applies, which are the types the subscriber reads. */
  readonly types: readonly string[];
  readonly columns: readonly string[];
  readonly personal: readonly string[];
  readonly read: (data: unknown) => Fields | undefined;
}

/**
 * The row an event or a snapshot's entry leaves in a projection, before the guard on `seq` decides
 * whether it is written. `fields` holds every column of the projection, in the order it declares them.
 */
export interface ProjectionWrite {
  readonly table: string;
  readonly id: Ulid;
  readonly seq: number;
  readonly deleted: boolean;
  readonly fields: Fields;
}

const isTombstone = (data: unknown): boolean =>
  typeof data === "object" && data !== null && "deleted" in data && data.deleted === true;

/** What a publisher says of one subject at a `seq`: `data` is an event's `data` or a snapshot's entry. */
export interface SubjectState {
  readonly id: Ulid;
  readonly seq: number;
  readonly data: unknown;
}

/**
 * The write a subject's state makes, or undefined when its `data` is not what the projection reads
 * and the state is not a deletion. A deletion is always a tombstone: `deleted` is true and each
 * personal column is null, whatever `data` holds for it. Its other columns come from `data` when
 * `data` is readable and are null when it is not, so a deletion that cannot be read still leaves the
 * subject deleted and without its personal fields. An event and a snapshot's entry are read alike.
 */
export const subjectWrite = (
  projection: Projection,
  { id, seq, data }: SubjectState,
): ProjectionWrite | undefined => {
  const deleted = isTombstone(data);
  const read = projection.read(data);
  if (read === undefined && !deleted) {
    return undefined;
  }
  return {
    table: projection.table,
    id,
    seq,
    deleted,
    fields: Object.fromEntries(
      projection.columns.map((column) => [
        column,
        deleted && projection.personal.includes(column) ? null : (read?.[column] ?? null),
      ]),
    ),
  };
};

/** The write an event makes, which is the write of its subject's state at its `seq`. */
export const projectionWrite = (
  projection: Projection,
  event: StoredEvent,
): ProjectionWrite | undefined =>
  subjectWrite(projection, {
    id: event.subject.id,
    seq: event.subject.seq,
    data: event.data,
  });
