import type { DeliveryStore, Subscription } from "../../events/delivery.ts";
import { type EventVersions, expandVersions } from "../../events/event-versions.ts";
import type { EventDraft, EventFeed, StoredEvent } from "../../events/outbox.ts";
import { parseStoredEvent } from "../../schemas/stored-event.ts";

export interface MemoryOutbox extends EventFeed, DeliveryStore {
  /**
   * Stores an event after the ones before it, one for each version the service serves of its type,
   * and a pending delivery of each for every subscriber that reads its type. The memory unit of work
   * calls this in the step that keeps the change it commits. An id that is already stored at a version it would store
   * throws, as the unique (id, version) of the outbox table does, and stores nothing.
   */
  append(event: EventDraft): void;
  /** Every event stored and not yet pruned, in `pos` order. */
  all(): readonly StoredEvent[];
  /**
   * The `pos` of the head of the feed: the higher of the newest event stored and the `pos` the feed
   * was pruned through, 0 for a feed that never held an event. The next event takes one more.
   */
  head(): number;
}

interface DeliveryRow {
  readonly eventId: string;
  readonly version: number;
  readonly subscriber: string;
  status: "pending" | "sent";
  attempts: number;
  nextAttemptAt: string;
}

/** What the outbox is made of: the name every event carries, and who each type is delivered to. */
export interface MemoryOutboxOptions {
  readonly source: string;
  readonly subscriptions: readonly Subscription[];
  /** The versions the service serves of each type. Without it every event is stored at the version it was built at. */
  readonly versions?: EventVersions;
}

/** One stored event, which is one row of the outbox table: an event id at a version. */
const keyOf = (id: string, version: number): string => `${id}@${version}`;

/**
 * The outbox in memory. An event is read back through `parseStoredEvent`, as a row of D1 is, so
 * what a reader gets is a copy of what was appended and not the caller's own object.
 */
export const createMemoryOutbox = ({
  source,
  subscriptions,
  versions,
}: MemoryOutboxOptions): MemoryOutbox => {
  const stored: StoredEvent[] = [];
  const rows: DeliveryRow[] = [];
  let through = 0;
  const head = (): number => Math.max(stored.at(-1)?.pos ?? 0, through);
  const find = (eventId: string, version: number, subscriber: string): DeliveryRow | undefined =>
    rows.find(
      (row) => row.eventId === eventId && row.version === version && row.subscriber === subscriber,
    );
  return {
    append: (event) => {
      const expanded = expandVersions(versions, event);
      for (const draft of expanded) {
        if (
          stored.some((existing) => existing.id === draft.id && existing.version === draft.version)
        ) {
          throw new Error(`Event ${draft.id} is already stored.`);
        }
      }
      for (const draft of expanded) {
        stored.push(parseStoredEvent({ ...draft, source, pos: head() + 1 }));
        for (const subscription of subscriptions) {
          if (subscription.types.includes(draft.type)) {
            rows.push({
              eventId: draft.id,
              version: draft.version,
              subscriber: subscription.subscriber,
              status: "pending",
              attempts: 0,
              nextAttemptAt: draft.occurredAt,
            });
          }
        }
      }
    },
    all: () => [...stored],
    head,
    prunedThrough: () => Promise.resolve(through),
    prune: (cutoff) => {
      const owed = new Set(
        rows.filter((row) => row.status !== "sent").map((row) => keyOf(row.eventId, row.version)),
      );
      const goes = stored.filter(
        (event) => event.occurredAt < cutoff && !owed.has(keyOf(event.id, event.version)),
      );
      const gone = new Set<string>(goes.map((event) => keyOf(event.id, event.version)));
      through = Math.max(through, ...goes.map((event) => event.pos));
      stored.splice(
        0,
        stored.length,
        ...stored.filter((event) => !gone.has(keyOf(event.id, event.version))),
      );
      rows.splice(
        0,
        rows.length,
        ...rows.filter((row) => !gone.has(keyOf(row.eventId, row.version))),
      );
      return Promise.resolve({ pruned: goes.length, prunedThrough: through });
    },
    read: ({ after, types, limit }) =>
      Promise.resolve(
        stored
          .filter(
            (event) =>
              event.pos > after &&
              (types === undefined ||
                types.some(
                  (selector) => selector.type === event.type && selector.version === event.version,
                )),
          )
          .slice(0, limit),
      ),
    due: (now, subscribers, perSubscriber) => {
      const listed = new Set(subscribers);
      const placed = new Map<string, number>();
      const pending = stored
        .flatMap((event) =>
          rows
            .filter(
              (row) =>
                row.eventId === event.id &&
                row.version === event.version &&
                row.status === "pending" &&
                row.nextAttemptAt <= now &&
                listed.has(row.subscriber),
            )
            .toSorted((left, right) => (left.subscriber < right.subscriber ? -1 : 1))
            .map((row) => ({ event, subscriber: row.subscriber, attempts: row.attempts })),
        )
        .filter((owed) => {
          const place = (placed.get(owed.subscriber) ?? 0) + 1;
          placed.set(owed.subscriber, place);
          return place <= perSubscriber;
        });
      const owedToUnlisted = new Map<string, number>();
      for (const row of rows) {
        if (row.status === "pending" && !listed.has(row.subscriber)) {
          owedToUnlisted.set(row.subscriber, (owedToUnlisted.get(row.subscriber) ?? 0) + 1);
        }
      }
      const unlisted = [...owedToUnlisted]
        .map(([subscriber, count]) => ({ subscriber, count }))
        .toSorted((left, right) => (left.subscriber < right.subscriber ? -1 : 1));
      return Promise.resolve({ pending, unreadable: [], unlisted });
    },
    markSent: (eventId, version, subscriber) => {
      const row = find(eventId, version, subscriber);
      if (row !== undefined) {
        row.status = "sent";
      }
      return Promise.resolve();
    },
    recordFailure: (eventId, version, subscriber, nextAttemptAt) => {
      const row = find(eventId, version, subscriber);
      if (row?.status === "pending") {
        row.attempts += 1;
        row.nextAttemptAt = nextAttemptAt;
      }
      return Promise.resolve();
    },
  };
};
