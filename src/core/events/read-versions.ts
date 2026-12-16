import type { ReadVersion } from "../http/handle.ts";

/**
 * A catch-up that stopped before the end of the feed: the version it was reading and the `pos` of
 * the last event it dealt with, which the next run asks the feed to go on from.
 */
export interface PendingCatchUp {
  readonly version: number;
  readonly after: number;
}

/** What the store holds for one event type of one source. */
export interface ReadVersionRow {
  readonly type: string;
  /** The version a catch-up last finished at, or nothing when none has. */
  readonly saved: number | undefined;
  /** The catch-up that stopped short, or nothing when none is under way. */
  readonly pending: PendingCatchUp | undefined;
}

/**
 * Where a subscriber keeps, for each `(source, type)`, the version it has caught up at and the
 * cursor of a catch-up that has not finished. Every method throws when the store cannot take the
 * step, and then nothing was stored.
 */
export interface ReadVersions {
  /** The rows of `source` for `types`. A type with no row is left out. */
  rows(source: string, types: readonly string[]): Promise<readonly ReadVersionRow[]>;
  /**
   * Stores each read's version as the one caught up at and clears its cursor, in one step. A
   * version never lowers a saved one, so a run of an older deploy that ends late leaves the saved
   * version as it is, but it still clears the cursor, even a newer one, which costs only a reread.
   * A subscriber that rebuilt from a snapshot calls it too, because the snapshot holds the state
   * the events it could not read would have given.
   */
  save(source: string, reads: readonly ReadVersion[]): Promise<void>;
  /**
   * Stores that a catch-up of each read stopped after the event at `after`, and leaves the saved
   * versions as they are. It makes a row for a type that has none.
   */
  keep(source: string, reads: readonly ReadVersion[], after: number): Promise<void>;
}
