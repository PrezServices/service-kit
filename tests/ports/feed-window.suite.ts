import { describe, expect, it } from "vitest";
import type { DeliveryStore, Subscription } from "../../src/core/events/delivery.ts";
import type { EventDraft, EventFeed } from "../../src/core/events/outbox.ts";
import { type Timestamp, TimestampSchema, type Ulid } from "../../src/core/schemas/brands.ts";
import { thingEvent, thingTypes } from "../support/thing-events.ts";

/**
 * How a suite reaches an adapter of the feed window: a function that stores an event the way a
 * repository does, the feed it is read through, the deliveries it owes, and the head of the feed as
 * a repository reads it, for the subscriptions the test names.
 */
export interface FeedWindowHarness {
  readonly append: (event: EventDraft) => Promise<void>;
  readonly feed: EventFeed;
  readonly deliveries: DeliveryStore;
  /** The `pos` of the head of the feed: the newest event, or the `pos` it was pruned through. */
  readonly head: () => Promise<number>;
}

const cutoff = TimestampSchema.parse("2026-11-01T00:00:00.000Z");
const justBefore = TimestampSchema.parse("2026-10-31T23:59:59.999Z");
const old = TimestampSchema.parse("2026-10-01T00:00:00.000Z");
const recent = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const subscriptionTo = (subscriber: string): Subscription => ({
  subscriber,
  types: [thingTypes.created, thingTypes.changed],
  transport: "queue",
  binding: `TO_${subscriber.toUpperCase()}`,
});

const everything = { after: 0, types: undefined, limit: 1000 } as const;

/** Stores the event of a thing that occurred at `when`, and marks its delivery to each of `sentTo` sent. */
const write = async (
  { append, deliveries }: FeedWindowHarness,
  position: number,
  when: Timestamp,
  sentTo: readonly string[],
): Promise<Ulid> => {
  const event = thingEvent(thingTypes.created, position, 1, when);
  await append(event);
  await Promise.all(sentTo.map((subscriber) => deliveries.markSent(event.id, 1, subscriber)));
  return event.id;
};

const positions = async ({ feed }: FeedWindowHarness): Promise<readonly number[]> =>
  (await feed.read(everything)).map((event) => event.pos);

/** What an adapter does to a feed that has a window: the prune, the `pos` it leaves, and the head. */
export const feedWindowSuite = (
  name: string,
  make: (subscriptions: readonly Subscription[]) => FeedWindowHarness,
): void => {
  describe(`Feed window: ${name}`, () => {
    it("has pruned nothing and a head of 0 before any event", async () => {
      const harness = make([subscriptionTo("alpha")]);
      expect(await harness.feed.prunedThrough()).toBe(0);
      expect(await harness.head()).toBe(0);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 0, prunedThrough: 0 });
      expect(await harness.feed.prunedThrough()).toBe(0);
    });

    it("deletes an old event whose deliveries are all sent, and says how far the feed was pruned", async () => {
      const harness = make([subscriptionTo("alpha"), subscriptionTo("beta")]);
      await write(harness, 1, old, ["alpha", "beta"]);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 1, prunedThrough: 1 });
      expect(await harness.feed.prunedThrough()).toBe(1);
      expect(await positions(harness)).toEqual([]);
    });

    it("keeps an event that occurred at the cutoff and deletes one a millisecond before it", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, justBefore, ["alpha"]);
      await write(harness, 2, cutoff, ["alpha"]);
      await write(harness, 3, recent, ["alpha"]);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 1, prunedThrough: 1 });
      expect(await positions(harness)).toEqual([2, 3]);
    });

    it("keeps an old event while any one of its deliveries is not sent", async () => {
      const harness = make([subscriptionTo("alpha"), subscriptionTo("beta")]);
      const eventId = await write(harness, 1, old, ["alpha"]);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 0, prunedThrough: 0 });
      expect(await positions(harness)).toEqual([1]);
      await harness.deliveries.markSent(eventId, 1, "beta");
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 1, prunedThrough: 1 });
      expect(await positions(harness)).toEqual([]);
    });

    it("keeps an old event whose delivery was tried and refused, because it is still owed", async () => {
      const harness = make([subscriptionTo("alpha")]);
      const eventId = await write(harness, 1, old, []);
      await harness.deliveries.recordFailure(eventId, 1, "alpha", recent);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 0, prunedThrough: 0 });
      expect(await positions(harness)).toEqual([1]);
    });

    it("deletes an old event that no subscriber takes", async () => {
      const harness = make([]);
      await write(harness, 1, old, []);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 1, prunedThrough: 1 });
    });

    it("deletes every event that qualifies and not only a run of the oldest, leaving the one that is owed", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, old, ["alpha"]);
      await write(harness, 2, old, []);
      await write(harness, 3, old, ["alpha"]);
      await write(harness, 4, recent, ["alpha"]);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 2, prunedThrough: 3 });
      expect(await positions(harness)).toEqual([2, 4]);
    });

    it("records the highest pos it deleted and never lowers it", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, old, ["alpha"]);
      const owed = await write(harness, 2, old, []);
      await write(harness, 3, old, ["alpha"]);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 2, prunedThrough: 3 });
      await harness.deliveries.markSent(owed, 1, "alpha");
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 1, prunedThrough: 3 });
      expect(await harness.feed.prunedThrough()).toBe(3);
      expect(await positions(harness)).toEqual([]);
    });

    it("deletes nothing the second time it is asked the same thing", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, old, ["alpha"]);
      await write(harness, 2, recent, ["alpha"]);
      await harness.feed.prune(cutoff);
      expect(await harness.feed.prune(cutoff)).toEqual({ pruned: 0, prunedThrough: 1 });
      expect(await positions(harness)).toEqual([2]);
    });

    it("gives the next event a pos above the newest one that was pruned, so no pos is given twice", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, old, ["alpha"]);
      await write(harness, 2, old, ["alpha"]);
      await harness.feed.prune(cutoff);
      expect(await positions(harness)).toEqual([]);
      await write(harness, 3, recent, []);
      await write(harness, 4, recent, []);
      expect(await positions(harness)).toEqual([3, 4]);
    });

    it("gives the next event a pos above the pruned one when the newest was pruned and an older one stays", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, recent, []);
      await write(harness, 2, old, ["alpha"]);
      await harness.feed.prune(cutoff);
      await write(harness, 3, recent, []);
      expect(await positions(harness)).toEqual([1, 3]);
    });

    it("has a head that is the newest event, or the pos it was pruned through when that is higher", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, old, ["alpha"]);
      await write(harness, 2, old, ["alpha"]);
      expect(await harness.head()).toBe(2);
      await harness.feed.prune(cutoff);
      expect(await harness.head()).toBe(2);
      await write(harness, 3, recent, []);
      expect(await harness.head()).toBe(3);
    });

    it("keeps the head at the newest event when only an older one was pruned", async () => {
      const harness = make([subscriptionTo("alpha")]);
      await write(harness, 1, old, ["alpha"]);
      await write(harness, 2, recent, []);
      await harness.feed.prune(cutoff);
      expect(await harness.head()).toBe(2);
    });
  });
};
