import {
  array,
  assert,
  asyncProperty,
  boolean,
  constantFrom,
  integer,
  record,
  tuple,
} from "fast-check";
import { describe, expect, it } from "vitest";
import { createMemoryInbox, type ProjectionRow } from "../../src/core/adapters/memory/inbox.ts";
import type { RebuildInbox } from "../../src/core/events/inbox.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import { createRebuild } from "../../src/core/events/rebuild.ts";
import { createHandle } from "../../src/core/http/handle.ts";
import { systemClock } from "../../src/core/jobs/clock.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { type PersonDetails, producerSource } from "../fixtures/producer.ts";
import { peopleProjection } from "../fixtures/subscriber/projections.ts";
import { inOrder } from "./in-order.ts";
import { createPeoplePublisher } from "./people-publisher.ts";
import { readsOf } from "./reads.ts";

/** The people table of a subscriber, with the inbox that writes it. */
export interface PeopleStore {
  readonly inbox: RebuildInbox;
  readonly rows: () => Promise<readonly ProjectionRow[]>;
}

const ids = createIds(systemClock, systemRandomBytes);

const handleOf = (inbox: RebuildInbox) =>
  createHandle({
    inbox,
    projections: [peopleProjection],
    reads: readsOf([peopleProjection]),
    clock: systemClock,
    ids,
  });

const byId = (rows: readonly ProjectionRow[]): readonly ProjectionRow[] =>
  rows.toSorted((left, right) => (left.id < right.id ? -1 : 1));

const rebuildPeople = (
  store: PeopleStore,
  publisher: ReturnType<typeof createPeoplePublisher>,
  lag: number,
) =>
  createRebuild({
    source: producerSource,
    targets: [{ projection: peopleProjection, snapshot: publisher.snapshot(lag) }],
    inbox: store.inbox,
    feed: publisher.feed,
    handle: handleOf(store.inbox),
  })(createLogger(() => undefined, ids.next()));

interface Op {
  readonly kind: "write" | "delete";
  readonly person: number;
  /** Whether the copy was given the event before it was rebuilt. */
  readonly heard: boolean;
}

const histories = array(
  record({
    kind: constantFrom("write" as const, "delete" as const),
    person: integer({ min: 1, max: 4 }),
    heard: boolean(),
  }),
  { maxLength: 16 },
);

/**
 * Runs `ops` on a publisher of persons, a person that was deleted getting no event after. It
 * gives each event to the live oracle, and to the copy where it `heard` it, and answers the events,
 * what each deleted person last held, and which person each id is.
 */
const publish = async (
  publisher: ReturnType<typeof createPeoplePublisher>,
  ops: readonly Op[],
  oracle: RebuildInbox,
  copy: RebuildInbox,
) => {
  const held = new Map<number, PersonDetails>();
  const stale = new Map<number, PersonDetails>();
  const personOf = new Map<string, number>();
  const events: { event: StoredEvent; heard: boolean }[] = [];
  for (const [index, op] of ops.entries()) {
    const last = held.get(op.person);
    const details = { name: `name-${index}`, email: `address-${index}@example.test` };
    if (op.kind === "delete" && last !== undefined) {
      const event = publisher.deleted(op.person, last);
      events.push({ event, heard: op.heard });
      personOf.set(event.subject.id, op.person);
      held.delete(op.person);
      stale.set(op.person, last);
    } else if (op.kind === "write" && !stale.has(op.person)) {
      const event =
        last === undefined
          ? publisher.created(op.person, details)
          : publisher.changed(op.person, details);
      events.push({ event, heard: op.heard });
      personOf.set(event.subject.id, op.person);
      held.set(op.person, details);
    }
  }
  await inOrder(events, ({ event }) => handleOf(oracle)(event));
  await inOrder(
    events.filter(({ heard }) => heard),
    ({ event }) => handleOf(copy)(event),
  );
  return { events, stale, personOf };
};

/**
 * The properties of a snapshot of deleted subjects, over the fixture producer's persons, whose
 * `name` and `email` are personal. `build` gives an empty people table with its inbox, in memory or
 * over D1.
 */
export const tombstoneSuite = (
  name: string,
  build: () => Promise<PeopleStore>,
  numRuns: number,
): void => {
  describe(`${name}: the snapshot of deleted subjects`, () => {
    it("lists a deleted person as deleted with no personal field, and a copy that missed the deletion ends with the tombstone", async () => {
      const publisher = createPeoplePublisher();
      const store = await build();
      const ada = { name: "Ada", email: "ada@example.test" };
      const bo = { name: "Bo", email: "bo@example.test" };
      const created = publisher.created(1, ada);
      const other = publisher.created(2, bo);
      publisher.deleted(1, ada);
      await handleOf(store.inbox)(created);
      publisher.prune(3);

      const summary = await rebuildPeople(store, publisher, 0);

      expect(summary.stopped).toEqual({ by: "end" });
      const entries = [
        { id: created.subject.id, seq: 2, deleted: true, name: null, email: null },
        { id: other.subject.id, seq: 1, deleted: false, ...bo },
      ];
      expect(publisher.served().map((snapshot) => snapshot.entries)).toEqual([entries]);
      expect(JSON.stringify(publisher.served())).not.toContain("ada@example.test");
      expect(byId(await store.rows())).toEqual([
        {
          id: created.subject.id,
          seq: 2,
          deleted: true,
          fields: { name: null, email: null },
        },
        { id: other.subject.id, seq: 1, deleted: false, fields: bo },
      ]);
    });

    it("keeps the tombstone against an older event of the person that arrives after the rebuild", async () => {
      const publisher = createPeoplePublisher();
      const store = await build();
      const ada = { name: "Ada", email: "ada@example.test" };
      const created = publisher.created(1, ada);
      publisher.deleted(1, ada);
      publisher.prune(2);
      await rebuildPeople(store, publisher, 0);

      await handleOf(store.inbox)(created);

      expect(await store.rows()).toEqual([
        { id: created.subject.id, seq: 2, deleted: true, fields: { name: null, email: null } },
      ]);
    });

    it("replays a deletion that came after the snapshot, so the copy ends with the tombstone", async () => {
      const publisher = createPeoplePublisher();
      const store = await build();
      const ada = { name: "Ada", email: "ada@example.test" };
      const created = publisher.created(1, ada);
      publisher.created(2, { name: "Bo", email: "bo@example.test" });
      publisher.deleted(1, ada);

      const summary = await rebuildPeople(store, publisher, 1);

      expect(summary.stopped).toEqual({ by: "end" });
      expect(summary.asOfPos).toBe(2);
      expect(publisher.served()[0]?.entries.map((entry) => entry["deleted"])).toEqual([
        false,
        false,
      ]);
      expect(
        byId(await store.rows()).map(({ id, deleted, fields }) => [id, deleted, fields]),
      ).toEqual([
        [created.subject.id, true, { name: null, email: null }],
        [expect.any(String), false, { name: "Bo", email: "bo@example.test" }],
      ]);
    });

    it("rebuilds to the live copy whatever the history, and no deleted person has a personal field in the snapshot or the copy", async () => {
      await assert(
        asyncProperty(
          tuple(histories, integer({ min: 0, max: 16 }), integer({ min: 0, max: 4 })),
          async ([ops, pruned, lag]) => {
            const publisher = createPeoplePublisher();
            const store = await build();
            const oracle = createMemoryInbox([peopleProjection]);
            const { stale, personOf } = await publish(publisher, ops, oracle, store.inbox);
            publisher.prune(pruned);

            const summary = await rebuildPeople(store, publisher, lag);

            expect(summary.stopped).toEqual({ by: "end" });
            const rows = byId(await store.rows());
            expect(rows).toEqual(byId(oracle.rows(peopleProjection.table)));
            expect(
              rows.filter(
                (row) =>
                  row.deleted && (row.fields["name"] !== null || row.fields["email"] !== null),
              ),
            ).toEqual([]);
            expect(rows.filter((row) => row.deleted).map((row) => personOf.get(row.id))).toEqual(
              [...stale.keys()].toSorted((left, right) => left - right),
            );
            const listed = publisher
              .served()
              .flatMap((snapshot) => snapshot.entries)
              .filter((entry) => entry["deleted"] === true);
            expect(
              listed.filter((entry) => {
                const gone = stale.get(personOf.get(entry.id) ?? 0);
                const text = JSON.stringify(entry);
                return (
                  entry["name"] !== null ||
                  entry["email"] !== null ||
                  (gone !== undefined &&
                    (text.includes(JSON.stringify(gone.name)) ||
                      text.includes(JSON.stringify(gone.email))))
                );
              }),
            ).toEqual([]);
          },
        ),
        { numRuns },
      );
    });
  });
};
