import { describe, expect, it } from "vitest";
import type { EventDraft, EventFeed } from "../../src/core/events/outbox.ts";
import { testSource } from "../support/outbox.ts";
import { thingEvent, thingTypes } from "../support/thing-events.ts";

/**
 * How a suite reaches an adapter of the feed: the feed, and a function that stores an event the way a
 * repository does, in one step, into the outbox the feed reads.
 */
export interface EventFeedHarness {
  readonly feed: EventFeed;
  readonly append: (event: EventDraft) => Promise<void>;
}

const everything = { after: 0, types: undefined, limit: 1000 } as const;

const v1 = (type: string) => ({ type, version: 1 });

/** Stores the event of a thing that was made, at its first `seq`. */
const create = (harness: EventFeedHarness, position: number): Promise<void> =>
  harness.append(thingEvent(thingTypes.created, position, 1));

/** Stores the event of a thing that was changed, at its second `seq`. */
const change = (harness: EventFeedHarness, position: number): Promise<void> =>
  harness.append(thingEvent(thingTypes.changed, position, 2));

/** What an adapter of `EventFeed` has to do, over the events a repository stored. */
export const eventFeedSuite = (name: string, make: () => EventFeedHarness): void => {
  describe(`EventFeed: ${name}`, () => {
    it("reads nothing from a feed that holds no event", async () => {
      expect(await make().feed.read(everything)).toEqual([]);
    });

    it("numbers the events from 1 and reads them in the order their changes were stored", async () => {
      const harness = make();
      const { feed } = harness;
      await create(harness, 1);
      await change(harness, 1);
      await create(harness, 2);
      const events = await feed.read(everything);
      expect(events.map((event) => event.pos)).toEqual([1, 2, 3]);
      expect(events.map((event) => [event.type, event.subject.type, event.subject.seq])).toEqual([
        [thingTypes.created, "thing", 1],
        [thingTypes.changed, "thing", 2],
        [thingTypes.created, "thing", 1],
      ]);
      expect(events.map((event) => event.subject.id)).toEqual([
        thingEvent(thingTypes.created, 1, 1).subject.id,
        thingEvent(thingTypes.created, 1, 1).subject.id,
        thingEvent(thingTypes.created, 2, 1).subject.id,
      ]);
    });

    it("hands back an event whole, as it was stored", async () => {
      const harness = make();
      const event = thingEvent(thingTypes.created, 1, 1, undefined, {
        name: `Quote " and \\ and 'tick' and é and 日本`,
      });
      await harness.append(event);
      expect(await harness.feed.read(everything)).toEqual([
        { ...event, pos: 1, source: testSource },
      ]);
    });

    it("reads only the events after a pos, so a reader carries on where it stopped", async () => {
      const harness = make();
      const { feed } = harness;
      await Promise.all([1, 2, 3, 4].map((position) => create(harness, position)));
      const all = await feed.read(everything);
      const [, second] = all;
      expect(second).toBeDefined();
      const rest = await feed.read({ ...everything, after: second?.pos ?? 0 });
      expect(rest).toEqual(all.slice(2));
      expect(await feed.read({ ...everything, after: all.length })).toEqual([]);
      expect(await feed.read({ ...everything, after: all.length + 10 })).toEqual([]);
    });

    it("reads only the types it is asked for, and none for an empty list of types", async () => {
      const harness = make();
      const { feed } = harness;
      await create(harness, 1);
      await change(harness, 1);
      const onlyChanged = await feed.read({ ...everything, types: [v1(thingTypes.changed)] });
      expect(onlyChanged.map((event) => event.type)).toEqual([thingTypes.changed]);
      const both = await feed.read({
        ...everything,
        types: [v1(thingTypes.changed), v1(thingTypes.created)],
      });
      expect(both.map((event) => event.pos)).toEqual([1, 2]);
      expect(await feed.read({ ...everything, types: [v1(thingTypes.unrelated)] })).toEqual([]);
      expect(await feed.read({ ...everything, types: [] })).toEqual([]);
    });

    it("keeps pos after the types filter: a later page still starts after the last event it read", async () => {
      const harness = make();
      const { feed } = harness;
      await create(harness, 1);
      await create(harness, 2);
      await change(harness, 1);
      await change(harness, 2);
      const page = await feed.read({
        after: 2,
        types: [v1(thingTypes.changed)],
        limit: 1000,
      });
      expect(page.map((event) => event.pos)).toEqual([3, 4]);
    });

    it("reads at most the limit, the earliest first, and the next page starts after the last", async () => {
      const harness = make();
      const { feed } = harness;
      await Promise.all([1, 2, 3, 4, 5].map((position) => create(harness, position)));
      const firstPage = await feed.read({ ...everything, limit: 2 });
      expect(firstPage.map((event) => event.pos)).toEqual([1, 2]);
      const nextPage = await feed.read({ ...everything, after: 2, limit: 2 });
      expect(nextPage.map((event) => event.pos)).toEqual([3, 4]);
      const lastPage = await feed.read({ ...everything, after: 4, limit: 2 });
      expect(lastPage.map((event) => event.pos)).toEqual([5]);
    });

    it("reads the same events again when it is asked the same thing twice", async () => {
      const harness = make();
      await create(harness, 1);
      expect(await harness.feed.read(everything)).toEqual(await harness.feed.read(everything));
    });
  });
};
