import type { ProjectionRow } from "../../src/core/adapters/memory/inbox.ts";
import type { FeedEvent, FeedReader } from "../../src/core/events/backfill.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import {
  type Snapshot,
  type SnapshotReader,
  snapshotEntry,
} from "../../src/core/events/snapshot.ts";
import type { Ulid } from "../../src/core/schemas/brands.ts";
import { probeEvent } from "./probe.ts";

/** What a probe subject holds: its personal fields are `name` and `email`. */
type ProbeFields = Readonly<{
  name: string | null;
  email: string | null;
  score: number;
}>;

/**
 * A publisher of probe events, in memory: an outbox that can be pruned, the feed over it, and the
 * snapshot of the subjects it holds. It is the shape of a real publisher that a test of the rebuild
 * needs, and none of its code, so a test can say what the publisher does at each step.
 */
export interface ProbePublisher {
  readonly feed: FeedReader;
  /** A feed that never says it was pruned: it gives whatever rows remain above `after`. */
  readonly silent: FeedReader;
  readonly snapshot: SnapshotReader;
  /** The event a change of subject `subject` makes, appended to the outbox. */
  change(subject: number, fields?: Partial<ProbeFields>): StoredEvent;
  /** One change for each of `subjects`, in order. */
  changes(...subjects: readonly number[]): void;
  /** The event the deletion of subject `subject` makes. */
  remove(subject: number): StoredEvent;
  /** Deletes the events with a `pos` up to `through`, as the prune job does, and remembers it. */
  prune(through: number): void;
  /** Deletes the event with `pos`, and remembers the highest `pos` deleted, which may leave holes below it. */
  pruneRow(pos: number): void;
  /** What the snapshot lists of the subjects as the feed had them after its first `asOfPos` events. */
  snapshotAt(asOfPos: number): Snapshot;
  /** The row each subject has now, as a copy that was given every event holds it, in the order the subjects first changed. */
  held(): readonly ProjectionRow[];
  /** Every event ever appended, pruned or not, for a copy that was never pruned to read. */
  readonly everything: () => readonly StoredEvent[];
  /** The `pos` of the newest event, 0 for none. */
  readonly head: () => number;
  /** How many feed reads and snapshot reads were made. */
  readonly reads: () => { readonly feed: number; readonly snapshot: number };
}

const personal = ["name", "email"];

/** The id of probe subject `subject`, as its events and its snapshot entry carry it. */
export const idOf = (subject: number): Ulid =>
  probeEvent({ number: 1, subject, seq: 1 }).subject.id;

/**
 * `pageSize` is how many events one read of the feed serves, and `afterSnapshot` runs once each
 * snapshot has been taken, where a test can change the publisher after the cut the snapshot is.
 */
export const createProbePublisher = (
  pageSize = 50,
  afterSnapshot: (read: number) => void = () => undefined,
  source = "alpha",
): ProbePublisher => {
  const events: StoredEvent[] = [];
  const records: { subject: number; fields: ProbeFields; deleted: boolean }[] = [];
  const seqs = new Map<number, number>();
  const gone = new Set<number>();
  let prunedThrough = 0;
  const reads = { feed: 0, snapshot: 0 };

  const append = (subject: number, fields: ProbeFields, deleted: boolean): StoredEvent => {
    const seq = (seqs.get(subject) ?? 0) + 1;
    seqs.set(subject, seq);
    const event = probeEvent({
      number: events.length + 1,
      subject,
      seq,
      source,
      data: deleted ? { ...fields, deleted: true } : fields,
    });
    events.push(event);
    records.push({ subject, fields, deleted });
    return event;
  };

  const lastOf = (subject: number, asOfPos: number) => {
    const index = records.findLastIndex((record, at) => at < asOfPos && record.subject === subject);
    const record = records[index];
    const event = events[index];
    return record === undefined || event === undefined ? undefined : { record, event };
  };

  const remaining = (after: number): readonly FeedEvent[] =>
    Array.from(
      events.filter((event) => event.pos > after && !gone.has(event.pos)).slice(0, pageSize),
      (event) => ({ ...event }),
    );

  const snapshotAt = (asOfPos: number): Snapshot => ({
    asOfPos,
    entries: [...seqs.keys()].flatMap((subject) => {
      const last = lastOf(subject, asOfPos);
      if (last === undefined) {
        return [];
      }
      return [
        snapshotEntry(
          {
            id: last.event.subject.id,
            seq: last.event.subject.seq,
            deleted: last.record.deleted,
            fields: last.record.fields,
          },
          personal,
        ),
      ];
    }),
  });

  const publisher: ProbePublisher = {
    feed: {
      read: (after) => {
        reads.feed += 1;
        return Promise.resolve(
          after < prunedThrough
            ? { kind: "pruned", prunedThrough }
            : { kind: "events", events: remaining(after) },
        );
      },
    },
    silent: {
      read: (after) => {
        reads.feed += 1;
        return Promise.resolve({ kind: "events", events: remaining(after) });
      },
    },
    snapshot: {
      read: (): Promise<Snapshot> => {
        reads.snapshot += 1;
        const snapshot = snapshotAt(events.length);
        afterSnapshot(reads.snapshot);
        return Promise.resolve(snapshot);
      },
    },
    change: (subject, fields = {}) => {
      const seq = (seqs.get(subject) ?? 0) + 1;
      return append(
        subject,
        { name: `Name ${seq}`, email: `name${seq}@example.test`, score: seq, ...fields },
        false,
      );
    },
    changes: (...subjects) => {
      for (const subject of subjects) {
        publisher.change(subject);
      }
    },
    remove: (subject) =>
      append(
        subject,
        {
          name: null,
          email: null,
          score: lastOf(subject, events.length)?.record.fields.score ?? 0,
        },
        true,
      ),
    prune: (through) => {
      for (const event of events) {
        if (event.pos <= through) {
          gone.add(event.pos);
        }
      }
      prunedThrough = Math.max(prunedThrough, through);
    },
    pruneRow: (pos) => {
      gone.add(pos);
      prunedThrough = Math.max(prunedThrough, pos);
    },
    snapshotAt,
    held: () =>
      [...seqs.keys()].flatMap((subject) => {
        const last = lastOf(subject, events.length);
        return last === undefined
          ? []
          : [
              {
                id: last.event.subject.id,
                seq: last.event.subject.seq,
                deleted: last.record.deleted,
                fields: last.record.fields,
              },
            ];
      }),
    everything: () => events,
    head: () => events.length,
    reads: () => ({ ...reads }),
  };
  return publisher;
};
