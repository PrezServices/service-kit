import type { Ulid } from "../schemas/brands.ts";
import type { Fields } from "./projection.ts";

/**
 * One subject in a snapshot, as its publisher lists it: `id`, the `seq` of the last event the
 * feed gave it, `deleted` when it was deleted, and one field for each column its events carry in
 * `data`. A subscriber reads the entry the way it reads an event's `data`, so the entry of a
 * deleted subject is a tombstone: `deleted` is true and each personal field is null.
 */
export interface SnapshotEntry {
  readonly id: Ulid;
  readonly seq: number;
  readonly [field: string]: unknown;
}

/** What a publisher holds of one subject when it takes a snapshot. */
export interface SnapshotSubject {
  readonly id: Ulid;
  readonly seq: number;
  readonly deleted: boolean;
  readonly fields: Fields;
}

/**
 * The entry a snapshot lists for a subject. A deleted subject is listed as deleted with each of
 * `personal` null, whatever `fields` holds for it, so a snapshot never gives back a personal value
 * the feed has taken away. A subject is never left out for being deleted: a subscriber that was
 * told of its deletion keeps the tombstone, and one that was not has to learn of it.
 */
export const snapshotEntry = (
  { id, seq, deleted, fields }: SnapshotSubject,
  personal: readonly string[],
): SnapshotEntry => ({
  ...Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [
      name,
      deleted && personal.includes(name) ? null : value,
    ]),
  ),
  id,
  seq,
  deleted,
});

/**
 * The subjects of a publisher as the feed had them at `asOfPos`: each at the state its events up
 * to that pos gave it, and none at a state a later event gave it. A reader that goes on from
 * `asOfPos` neither skips a change nor repeats one.
 */
export interface Snapshot {
  readonly asOfPos: number;
  readonly entries: readonly SnapshotEntry[];
}

/** Reads a publisher's snapshot. Throws when it cannot be read. */
export interface SnapshotReader {
  read(): Promise<Snapshot>;
}
