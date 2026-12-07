import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { DeliveryStore, Subscription } from "../../src/core/events/delivery.ts";
import { type EventVersions, eventVersionsOf } from "../../src/core/events/event-versions.ts";
import type { EventDraft, EventFeed, StoredEvent } from "../../src/core/events/outbox.ts";
import { TimestampSchema, type Ulid, UlidSchema } from "../../src/core/schemas/brands.ts";
import { inOrder } from "../support/in-order.ts";

/**
 * How a suite reaches an adapter of the outbox that serves two versions of an event type: the
 * store, and a function that stores an event the way a repository does, in one step. The adapter is
 * made for the subscriptions the test names and the versions it is told to serve.
 */
export interface VersionsHarness {
  readonly store: EventFeed & DeliveryStore;
  readonly append: (event: EventDraft) => Promise<void>;
}

/** What v1 keeps of the newest data. */
const NewestSchema = z.object({ name: z.string() });

/** The type that serves v1 and v2, and one that serves only v1, as a publisher in the middle of a change does. */
export const changed = "fixture.thing.changed";
export const deleted = "fixture.thing.deleted";

/**
 * The versions the harness serves: `changed` at v1 and v2, `deleted` at v1. v1 of `changed` is
 * derived from v2 by keeping the `name` and dropping the `label` that v2 added.
 */
export const fixtureVersions: EventVersions = eventVersionsOf(
  { [changed]: { 1: true, 2: true }, [deleted]: { 1: true } },
  { [changed]: { 1: (newest) => ({ name: NewestSchema.parse(newest).name }) } },
);

export const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const muchLater = TimestampSchema.parse("2026-11-27T13:00:00.000Z");
const thing = UlidSchema.parse("01JZ0000000000000000000001");

export const subscriptionTo = (subscriber: string, types: readonly string[]): Subscription => ({
  subscriber,
  types,
  transport: "queue",
  binding: `TO_${subscriber.toUpperCase()}`,
});

let eventCount = 0;

/** An event id no other event of this run has, because the outbox keeps every (id, version) unique. */
const nextEventId = (): Ulid => {
  eventCount += 1;
  return UlidSchema.parse(`01JV${eventCount.toString().padStart(22, "0")}`);
};

/** An event as a handler builds it: at the newest version, which is v2 for `changed`. */
export const built = (type: string, seq: number, id: Ulid = nextEventId()): EventDraft => ({
  id,
  type,
  version: type === changed ? 2 : 1,
  occurredAt: at,
  subject: { type: "thing", id: thing, seq },
  data: { name: `Name ${seq}`, label: `Label ${seq}` },
});

const everything = 1000;

const rowOf = (event: StoredEvent): readonly [number, string, number] => [
  event.pos,
  event.type,
  event.version,
];

const feedOf = (
  store: EventFeed,
  types?: readonly { type: string; version: number }[],
  after = 0,
): Promise<readonly StoredEvent[]> => store.read({ after, types, limit: everything });

/**
 * What a store of the outbox must do when the service serves two versions of an event type: one
 * row of the outbox for each version with the same `id` and `occurredAt` and a `pos` of its own,
 * one delivery for each version a subscriber is owed, the feed asked for one version at a time,
 * and a version of an event that is sent or pruned apart from the other.
 */
export const versionsSuite = (
  name: string,
  make: (subscriptions: readonly Subscription[], versions: EventVersions) => VersionsHarness,
): void => {
  describe(`the ${name} outbox that serves two versions`, () => {
    const both = [subscriptionTo("alpha", [changed, deleted]), subscriptionTo("beta", [changed])];

    /** A store holding a change, a deletion and a change, in that order. */
    const fill = async () => {
      const harness = make(both, fixtureVersions);
      await harness.append(built(changed, 1));
      await harness.append(built(deleted, 2));
      await harness.append(built(changed, 3));
      return harness.store;
    };

    it("stores a row for each served version, with the id and time of the event and a pos each", async () => {
      const { store, append } = make(both, fixtureVersions);
      const event = built(changed, 1);
      await append(event);
      const rows = await feedOf(store);
      expect(rows.map((row) => rowOf(row))).toEqual([
        [1, changed, 1],
        [2, changed, 2],
      ]);
      expect(rows.map((row) => [row.id, row.occurredAt, row.subject])).toEqual([
        [event.id, at, event.subject],
        [event.id, at, event.subject],
      ]);
    });

    it("stores v2 as the handler built it and v1 as the older data derived from it", async () => {
      const { store, append } = make(both, fixtureVersions);
      await append(built(changed, 4));
      const rows = await feedOf(store);
      expect(rows.map((row) => row.data)).toEqual([
        { name: "Name 4" },
        { name: "Name 4", label: "Label 4" },
      ]);
    });

    it("stores one row for a type that serves one version, and numbers the next event after the pair", async () => {
      const { store, append } = make(both, fixtureVersions);
      await append(built(deleted, 1));
      await append(built(changed, 2));
      await append(built(deleted, 3));
      expect((await feedOf(store)).map((row) => rowOf(row))).toEqual([
        [1, deleted, 1],
        [2, changed, 1],
        [3, changed, 2],
        [4, deleted, 1],
      ]);
    });

    it("refuses an event built at a version that is not the newest, and stores nothing", async () => {
      const { store, append } = make(both, fixtureVersions);
      await expect(append({ ...built(changed, 1), version: 1 })).rejects.toThrow(
        `${changed} was built at v1 and the service serves up to v2.`,
      );
      expect(await feedOf(store)).toEqual([]);
    });

    it("refuses the same event a second time, and stores nothing of the second", async () => {
      const { store, append } = make(both, fixtureVersions);
      const event = built(changed, 1);
      await append(event);
      await expect(append(event)).rejects.toThrow();
      expect((await feedOf(store)).map((row) => rowOf(row))).toEqual([
        [1, changed, 1],
        [2, changed, 2],
      ]);
      const due = await store.due(muchLater, ["alpha", "beta"], everything);
      expect(due.pending).toHaveLength(4);
    });

    it("takes the same id at a version it does not hold yet, in a later step, because the key is the id and the version", async () => {
      const { store, append } = make(both, fixtureVersions);
      const first = built(changed, 1);
      await append(first);
      await append({ ...built(deleted, 9), id: first.id, type: "fixture.thing.other", version: 3 });
      expect((await feedOf(store)).map((row) => rowOf(row))).toEqual([
        [1, changed, 1],
        [2, changed, 2],
        [3, "fixture.thing.other", 3],
      ]);
    });

    it("ignores a mark and a failure for a delivery it does not hold, and leaves the ones it does", async () => {
      const { store, append } = make(both, fixtureVersions);
      const event = built(changed, 1);
      await append(event);
      await store.markSent(event.id, 3, "alpha");
      await store.markSent(event.id, 1, "gamma");
      await store.recordFailure(event.id, 3, "alpha", muchLater);
      await store.recordFailure(event.id, 1, "gamma", muchLater);
      const due = await store.due(at, ["alpha", "beta"], everything);
      expect(
        due.pending.map((owed) => [owed.event.version, owed.subscriber, owed.attempts]),
      ).toEqual([
        [1, "alpha", 0],
        [1, "beta", 0],
        [2, "alpha", 0],
        [2, "beta", 0],
      ]);
    });

    it("owes each subscriber one delivery for each served version of the types it lists", async () => {
      const { store, append } = make(both, fixtureVersions);
      await append(built(changed, 1));
      await append(built(deleted, 2));
      const due = await store.due(muchLater, ["alpha", "beta"], everything);
      expect(
        due.pending.map((owed) => [owed.event.pos, owed.event.version, owed.subscriber]),
      ).toEqual([
        [1, 1, "alpha"],
        [1, 1, "beta"],
        [2, 2, "alpha"],
        [2, 2, "beta"],
        [3, 1, "alpha"],
      ]);
    });

    it("sends one version of an event without touching the delivery of the other", async () => {
      const { store, append } = make(both, fixtureVersions);
      const event = built(changed, 1);
      await append(event);
      await store.markSent(event.id, 1, "alpha");
      const due = await store.due(muchLater, ["alpha", "beta"], everything);
      expect(
        due.pending.map((owed) => [owed.event.version, owed.subscriber, owed.attempts]),
      ).toEqual([
        [1, "beta", 0],
        [2, "alpha", 0],
        [2, "beta", 0],
      ]);
    });

    it("holds back one version after a refusal and leaves the other due", async () => {
      const { store, append } = make(both, fixtureVersions);
      const event = built(changed, 1);
      await append(event);
      await store.recordFailure(event.id, 2, "beta", muchLater);
      const due = await store.due(at, ["alpha", "beta"], everything);
      expect(
        due.pending.map((owed) => [owed.event.version, owed.subscriber, owed.attempts]),
      ).toEqual([
        [1, "alpha", 0],
        [1, "beta", 0],
        [2, "alpha", 0],
      ]);
      const later = await store.due(muchLater, ["beta"], everything);
      expect(
        later.pending.map((owed) => [owed.event.version, owed.subscriber, owed.attempts]),
      ).toEqual([
        [1, "beta", 0],
        [2, "beta", 1],
      ]);
    });

    describe("the feed asked for a version", () => {
      it("gives only the rows of the version, in pos order", async () => {
        const store = await fill();
        expect(
          (await feedOf(store, [{ type: changed, version: 1 }])).map((row) => rowOf(row)),
        ).toEqual([
          [1, changed, 1],
          [4, changed, 1],
        ]);
        expect(
          (await feedOf(store, [{ type: changed, version: 2 }])).map((row) => rowOf(row)),
        ).toEqual([
          [2, changed, 2],
          [5, changed, 2],
        ]);
      });

      it("gives the versions and the types asked for together, in pos order", async () => {
        const store = await fill();
        expect(
          (
            await feedOf(store, [
              { type: deleted, version: 1 },
              { type: changed, version: 2 },
            ])
          ).map((row) => rowOf(row)),
        ).toEqual([
          [2, changed, 2],
          [3, deleted, 1],
          [5, changed, 2],
        ]);
      });

      it("gives every row when it is asked for none in particular, and none when it is asked for nothing", async () => {
        const store = await fill();
        expect(await feedOf(store)).toHaveLength(5);
        expect(await feedOf(store, [])).toEqual([]);
      });

      it("gives nothing of a version the service does not serve", async () => {
        const store = await fill();
        expect(await feedOf(store, [{ type: changed, version: 3 }])).toEqual([]);
      });

      it("resumes after a pos within the version asked for", async () => {
        const store = await fill();
        expect(
          (await feedOf(store, [{ type: changed, version: 1 }], 1)).map((row) => rowOf(row)),
        ).toEqual([[4, changed, 1]]);
      });
    });

    describe("prune", () => {
      it("deletes the row of a version whose deliveries are all sent, and keeps the other that is still owed", async () => {
        const { store, append } = make(both, fixtureVersions);
        const event = built(changed, 1);
        await append(event);
        await store.markSent(event.id, 1, "alpha");
        await store.markSent(event.id, 1, "beta");
        expect(await store.prune(muchLater)).toEqual({ pruned: 1, prunedThrough: 1 });
        expect((await feedOf(store)).map((row) => rowOf(row))).toEqual([[2, changed, 2]]);
        const due = await store.due(muchLater, ["alpha", "beta"], everything);
        expect(
          due.pending.map((owed) => [owed.event.pos, owed.event.version, owed.subscriber]),
        ).toEqual([
          [2, 2, "alpha"],
          [2, 2, "beta"],
        ]);
      });

      it("deletes both versions once every delivery of both is sent", async () => {
        const { store, append } = make(both, fixtureVersions);
        const event = built(changed, 1);
        await append(event);
        await inOrder([1, 2], async (version) => {
          await store.markSent(event.id, version, "alpha");
          await store.markSent(event.id, version, "beta");
        });
        expect(await store.prune(muchLater)).toEqual({ pruned: 2, prunedThrough: 2 });
        expect(await feedOf(store)).toEqual([]);
      });

      it("keeps both versions while the delivery of one is owed", async () => {
        const { store, append } = make(both, fixtureVersions);
        const event = built(changed, 1);
        await append(event);
        await store.markSent(event.id, 2, "alpha");
        await store.markSent(event.id, 2, "beta");
        await store.markSent(event.id, 1, "alpha");
        expect(await store.prune(muchLater)).toEqual({ pruned: 1, prunedThrough: 2 });
        expect((await feedOf(store)).map((row) => rowOf(row))).toEqual([[1, changed, 1]]);
      });
    });
  });
};
