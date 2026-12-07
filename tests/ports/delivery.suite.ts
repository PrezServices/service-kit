import { describe, expect, it } from "vitest";
import type { DeliveryStore, Subscription } from "../../src/core/events/delivery.ts";
import type { EventDraft } from "../../src/core/events/outbox.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { testSource } from "../support/outbox.ts";
import {
  changedAt,
  nextEventId,
  occurredAt,
  thingEvent,
  thingTypes,
} from "../support/thing-events.ts";

/**
 * How a suite reaches an adapter of the delivery store: the store, and a function that stores an
 * event the way a repository does, in one step, into the outbox the store reads. The adapter is
 * made for the subscriptions the test names.
 */
export interface DeliveryHarness {
  readonly deliveries: DeliveryStore;
  readonly append: (event: EventDraft) => Promise<void>;
}

const later = TimestampSchema.parse("2026-11-27T12:00:09.000Z");
const muchLater = TimestampSchema.parse("2026-11-27T13:00:00.000Z");
const beforeAll = TimestampSchema.parse("2026-11-27T11:59:59.999Z");

const subscriptionTo = (subscriber: string, types: readonly string[]): Subscription => ({
  subscriber,
  types,
  transport: "queue",
  binding: `TO_${subscriber.toUpperCase()}`,
});

const reads = {
  both: [thingTypes.created, thingTypes.changed],
  createdOnly: [thingTypes.created],
  changedOnly: [thingTypes.changed],
  neither: [thingTypes.unrelated],
} as const;

/** Stores the event of a thing that was made, at its first `seq`. */
const create = (harness: DeliveryHarness, position: number, when = occurredAt): Promise<void> =>
  harness.append(thingEvent(thingTypes.created, position, 1, when));

/** Stores the event of a thing that was changed, at its second `seq`. */
const change = (harness: DeliveryHarness, position: number): Promise<void> =>
  harness.append(thingEvent(thingTypes.changed, position, 2, changedAt));

const everything = 1000;

const owed = async (
  store: DeliveryStore,
  subscribers: readonly string[],
  now = muchLater,
): Promise<readonly (readonly [number, string, number])[]> =>
  (await store.due(now, subscribers, everything)).pending.map((delivery) => [
    delivery.event.pos,
    delivery.subscriber,
    delivery.attempts,
  ]);

export const deliverySuite = (
  name: string,
  make: (subscriptions: readonly Subscription[]) => DeliveryHarness,
): void => {
  /** The harness for `subscriptions`, with the names that the relay would pass as the list. */
  const open = (subscriptions: readonly Subscription[]) => ({
    harness: make(subscriptions),
    names: subscriptions.map((subscription) => subscription.subscriber),
  });

  describe(`DeliveryStore: ${name}`, () => {
    it("owes a stored event to each subscriber that reads its type, pending and with no attempt yet", async () => {
      const { harness, names } = open([
        subscriptionTo("alpha", reads.both),
        subscriptionTo("beta", reads.both),
      ]);
      const event = thingEvent(thingTypes.created, 1, 1);
      await harness.append(event);
      const due = await harness.deliveries.due(muchLater, names, everything);
      expect(due.unreadable).toEqual([]);
      expect(due.pending).toEqual([
        { event: { ...event, pos: 1, source: testSource }, subscriber: "alpha", attempts: 0 },
        { event: { ...event, pos: 1, source: testSource }, subscriber: "beta", attempts: 0 },
      ]);
    });

    it("owes an event only to the subscribers that read its type", async () => {
      const { harness, names } = open([
        subscriptionTo("alpha", reads.createdOnly),
        subscriptionTo("beta", reads.both),
        subscriptionTo("gamma", reads.neither),
      ]);
      await create(harness, 1);
      await change(harness, 1);
      expect(await owed(harness.deliveries, names)).toEqual([
        [1, "alpha", 0],
        [1, "beta", 0],
        [2, "beta", 0],
      ]);
    });

    it("owes nothing when nobody reads any type", async () => {
      const { harness, names } = open([]);
      await create(harness, 1);
      expect(await owed(harness.deliveries, names)).toEqual([]);
    });

    it("hands back the deliveries by the pos of their event, and then by subscriber", async () => {
      const { harness, names } = open([
        subscriptionTo("beta", reads.both),
        subscriptionTo("alpha", reads.both),
      ]);
      await create(harness, 1);
      await create(harness, 2);
      await change(harness, 1);
      expect(await owed(harness.deliveries, names)).toEqual([
        [1, "alpha", 0],
        [1, "beta", 0],
        [2, "alpha", 0],
        [2, "beta", 0],
        [3, "alpha", 0],
        [3, "beta", 0],
      ]);
    });

    it("hands back at most the limit, the earliest events first", async () => {
      const { harness, names } = open([subscriptionTo("alpha", reads.both)]);
      await Promise.all([1, 2, 3, 4].map((position) => create(harness, position)));
      const first = await harness.deliveries.due(muchLater, names, 2);
      expect(first.pending.map((delivery) => delivery.event.pos)).toEqual([1, 2]);
      expect((await harness.deliveries.due(muchLater, names, 0)).pending).toEqual([]);
    });

    it("hands back at most the limit for each subscriber, so the earliest events of one take no place from another", async () => {
      const { harness, names } = open([
        subscriptionTo("alpha", reads.both),
        subscriptionTo("beta", reads.changedOnly),
      ]);
      await create(harness, 1);
      await create(harness, 2);
      await create(harness, 3);
      await change(harness, 1);
      const due = await harness.deliveries.due(muchLater, names, 2);
      expect(due.pending.map((delivery) => [delivery.event.pos, delivery.subscriber])).toEqual([
        [1, "alpha"],
        [2, "alpha"],
        [4, "beta"],
      ]);
    });

    it("takes no place for a subscriber that is not listed, leaves its deliveries as they were, and counts them", async () => {
      const { harness } = open([
        subscriptionTo("alpha", reads.both),
        subscriptionTo("ghost", reads.both),
        subscriptionTo("zed", reads.createdOnly),
      ]);
      const { deliveries } = harness;
      await create(harness, 1);
      await create(harness, 2);
      await create(harness, 3);
      await change(harness, 1);

      const due = await deliveries.due(muchLater, ["alpha"], 2);
      expect(due.pending.map((delivery) => [delivery.event.pos, delivery.subscriber])).toEqual([
        [1, "alpha"],
        [2, "alpha"],
      ]);
      expect(due.unlisted).toEqual([
        { subscriber: "ghost", count: 4 },
        { subscriber: "zed", count: 3 },
      ]);
      expect((await deliveries.due(beforeAll, ["alpha"], 2)).unlisted).toEqual(due.unlisted);

      const [firstOfGhost] = (await deliveries.due(muchLater, ["ghost"], 1)).pending;
      if (firstOfGhost === undefined) {
        throw new Error("The event was owed to nobody.");
      }
      await deliveries.markSent(firstOfGhost.event.id, 1, "ghost");
      expect((await deliveries.due(muchLater, ["alpha"], 2)).unlisted).toEqual([
        { subscriber: "ghost", count: 3 },
        { subscriber: "zed", count: 3 },
      ]);
      expect((await deliveries.due(muchLater, ["alpha", "ghost", "zed"], 2)).unlisted).toEqual([]);
      expect((await deliveries.due(muchLater, [], 2)).pending).toEqual([]);
    });

    it("hands back a delivery from the moment its event occurred, and not before", async () => {
      const { harness, names } = open([subscriptionTo("alpha", reads.both)]);
      await create(harness, 1);
      expect(await owed(harness.deliveries, names, beforeAll)).toEqual([]);
      expect(await owed(harness.deliveries, names, occurredAt)).toEqual([[1, "alpha", 0]]);
    });

    it("stops owing a delivery once it is marked sent, to that subscriber only", async () => {
      const { harness, names } = open([
        subscriptionTo("alpha", reads.both),
        subscriptionTo("beta", reads.both),
      ]);
      await create(harness, 1);
      const [first] = (await harness.deliveries.due(muchLater, names, everything)).pending;
      if (first === undefined) {
        throw new Error("The event was owed to nobody.");
      }
      await harness.deliveries.markSent(first.event.id, 1, "alpha");
      expect(await owed(harness.deliveries, names)).toEqual([[1, "beta", 0]]);
    });

    it("marking a delivery sent twice, or one that does not exist, changes nothing more", async () => {
      const { harness, names } = open([subscriptionTo("alpha", reads.both)]);
      const { deliveries } = harness;
      await create(harness, 1);
      const [only] = (await deliveries.due(muchLater, names, everything)).pending;
      if (only === undefined) {
        throw new Error("The event was owed to nobody.");
      }
      await deliveries.markSent(only.event.id, 1, "alpha");
      await deliveries.markSent(only.event.id, 1, "alpha");
      await deliveries.markSent(only.event.id, 1, "nobody");
      await deliveries.markSent(nextEventId(), 1, "alpha");
      expect(await owed(deliveries, names)).toEqual([]);
    });

    it("holds a failed delivery back until the time it was given, and counts the attempt", async () => {
      const { harness, names } = open([subscriptionTo("alpha", reads.both)]);
      const { deliveries } = harness;
      await create(harness, 1);
      const [only] = (await deliveries.due(muchLater, names, everything)).pending;
      if (only === undefined) {
        throw new Error("The event was owed to nobody.");
      }
      await deliveries.recordFailure(only.event.id, 1, "alpha", later);
      expect(await owed(deliveries, names, occurredAt)).toEqual([]);
      expect(await owed(deliveries, names, later)).toEqual([[1, "alpha", 1]]);
      await deliveries.recordFailure(only.event.id, 1, "alpha", muchLater);
      expect(await owed(deliveries, names, later)).toEqual([]);
      expect(await owed(deliveries, names, muchLater)).toEqual([[1, "alpha", 2]]);
    });

    it("keeps one subscriber's failure away from the others", async () => {
      const { harness, names } = open([
        subscriptionTo("alpha", reads.both),
        subscriptionTo("beta", reads.both),
      ]);
      await create(harness, 1);
      const [first] = (await harness.deliveries.due(muchLater, names, everything)).pending;
      if (first === undefined) {
        throw new Error("The event was owed to nobody.");
      }
      await harness.deliveries.recordFailure(first.event.id, 1, "alpha", muchLater);
      expect(await owed(harness.deliveries, names, later)).toEqual([[1, "beta", 0]]);
    });

    it("does not count a failure against a delivery that was sent, nor bring it back", async () => {
      const { harness, names } = open([subscriptionTo("alpha", reads.both)]);
      const { deliveries } = harness;
      await create(harness, 1);
      const [only] = (await deliveries.due(muchLater, names, everything)).pending;
      if (only === undefined) {
        throw new Error("The event was owed to nobody.");
      }
      await deliveries.markSent(only.event.id, 1, "alpha");
      await deliveries.recordFailure(only.event.id, 1, "alpha", later);
      expect(await owed(deliveries, names)).toEqual([]);
    });
  });
};
