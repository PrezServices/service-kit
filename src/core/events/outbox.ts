import type { Timestamp, Ulid } from "../schemas/brands.ts";

/** A value an event's `data` is made of. */
export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };

/**
 * What a change says happened to its subject. A repository stores it in the same write as the
 * change, and the outbox gives it its `pos`, so an event exists exactly when its change does.
 */
export interface EventDraft {
  readonly id: Ulid;
  /** `<context>.<subject>.<what happened>`, for example `example.item.created`. */
  readonly type: string;
  /**
   * Raised when `data` changes in a way a reader of the old shape cannot take. A handler builds the
   * newest version the service serves, and the outbox stores a row for each older one it still serves.
   */
  readonly version: number;
  readonly occurredAt: Timestamp;
  readonly subject: { readonly type: string; readonly id: Ulid; readonly seq: number };
  /** The full subject after the change. */
  readonly data: Json;
}

/**
 * An event the feed hands out, which is also the envelope a subscriber is sent. `pos` is where it
 * sits in the feed, and a reader resumes from it. `source` names the service that published it, the
 * Worker `name`, so an inbox can tell two publishers' events apart even when their ids collide.
 */
export interface StoredEvent extends EventDraft {
  readonly pos: number;
  readonly source: string;
}

/** One version of one event type, which is what a feed read asks for. */
export interface EventSelector {
  readonly type: string;
  readonly version: number;
}

interface EventFeedQuery {
  /** Only events with a `pos` above this one. 0 reads from the start. */
  readonly after: number;
  /** Only events of these types at these versions, or every row when undefined. */
  readonly types: readonly EventSelector[] | undefined;
  readonly limit: number;
}

/** What one run of the prune job did to the feed. */
interface PruneSummary {
  /** The events it deleted. */
  readonly pruned: number;
  /** The highest `pos` the feed has been pruned of after the run, 0 when it never was. */
  readonly prunedThrough: number;
}

export interface EventFeed {
  /** Events in `pos` order, so in the order their changes were stored. */
  read(query: EventFeedQuery): Promise<readonly StoredEvent[]>;
  /**
   * The highest `pos` the prune job has deleted, 0 when it has deleted none. It never goes down. A
   * reader that asked for events from below it has missed some, and the feed says so.
   */
  prunedThrough(): Promise<number>;
  /**
   * Deletes every event that occurred before `cutoff` and whose deliveries are all sent, with those
   * deliveries, and records the highest `pos` it deleted. An event with a delivery that is not sent
   * is never deleted, and neither is one that occurred at `cutoff` or later. It deletes every such
   * event and not only a run of the oldest, so the feed may have holes below the pruned `pos`. The
   * deletes and the record are one step.
   */
  prune(cutoff: Timestamp): Promise<PruneSummary>;
}
