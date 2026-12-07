import type { FeedEvent, FeedReader } from "../../src/core/events/backfill.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import {
  type Snapshot,
  type SnapshotReader,
  snapshotEntry,
} from "../../src/core/events/snapshot.ts";
import { createFixtureProducer, type PersonDetails } from "../fixtures/producer.ts";

const personal = ["name", "email"];

interface Held {
  readonly event: StoredEvent;
  readonly person: number;
  readonly deleted: boolean;
  readonly details: PersonDetails;
}

/**
 * A publisher of the fixture producer's persons, in memory: its outbox, a feed over it that can be
 * pruned, and a snapshot of the persons it holds. A deleted person keeps the name and address it
 * last had in its record, as a store that marks a row deleted and leaves its columns does, so the
 * snapshot has a personal value to leave out and the test has one to look for.
 */
export const createPeoplePublisher = (pageSize = 50) => {
  const producer = createFixtureProducer();
  const records: Held[] = [];
  const served: Snapshot[] = [];
  let prunedThrough = 0;

  const append = (person: number, deleted: boolean, details: PersonDetails, event: StoredEvent) => {
    records.push({ event, person, deleted, details });
    return event;
  };

  const lastOf = (person: number, asOfPos: number): Held | undefined =>
    records.findLast((record) => record.event.pos <= asOfPos && record.person === person);

  const snapshotAt = (asOfPos: number): Snapshot => ({
    asOfPos,
    entries: [...new Set(records.map((record) => record.person))].flatMap((person) => {
      const last = lastOf(person, asOfPos);
      return last === undefined
        ? []
        : [
            snapshotEntry(
              {
                id: last.event.subject.id,
                seq: last.event.subject.seq,
                deleted: last.deleted,
                fields: { ...last.details },
              },
              personal,
            ),
          ];
    }),
  });

  const feed: FeedReader = {
    read: (after) =>
      Promise.resolve(
        after < prunedThrough
          ? { kind: "pruned", prunedThrough }
          : {
              kind: "events",
              events: records
                .map((record): FeedEvent => ({ ...record.event }))
                .filter((event) => event.pos > after)
                .slice(0, pageSize),
            },
      ),
  };

  return {
    feed,
    created: (person: number, details: PersonDetails): StoredEvent =>
      append(person, false, details, producer.created(person, details)),
    changed: (person: number, details: PersonDetails): StoredEvent =>
      append(person, false, details, producer.changed(person, details)),
    /** The deletion of `person`, which the record of what it last held stays under. */
    deleted: (person: number, last: PersonDetails): StoredEvent =>
      append(person, true, last, producer.deleted(person)),
    /** Deletes the events up to `through`, as the prune job does. */
    prune: (through: number): void => {
      prunedThrough = Math.max(prunedThrough, Math.min(through, records.length));
    },
    /** The snapshot reader of a replica that is `lag` events behind on its first read, and current on each after. */
    snapshot: (lag: number): SnapshotReader => ({
      read: () => {
        const head = records.length;
        const taken = snapshotAt(served.length === 0 ? Math.max(0, head - lag) : head);
        served.push(taken);
        return Promise.resolve(taken);
      },
    }),
    /** Every snapshot the reader gave, as the body a publisher would serve. */
    served: (): readonly Snapshot[] => served,
  };
};
