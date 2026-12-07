import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox, type MemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import { createBackfill, type FeedReader } from "../../src/core/events/backfill.ts";
import type { DeliveryStore, Publisher, Subscription } from "../../src/core/events/delivery.ts";
import type { EventVersions } from "../../src/core/events/event-versions.ts";
import type { EventDraft, StoredEvent } from "../../src/core/events/outbox.ts";
import { createRelay } from "../../src/core/events/relay.ts";
import { createHandle, type Handle, type Outcome } from "../../src/core/http/handle.ts";
import { UlidSchema } from "../../src/core/schemas/brands.ts";
import { defineProjection } from "../../src/core/schemas/projection.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { feedEventOf } from "../support/feed-event.ts";
import { inOrder } from "../support/in-order.ts";
import {
  at,
  built,
  changed,
  fixtureVersions,
  subscriptionTo,
  type VersionsHarness,
} from "./versions.suite.ts";

const none = { sent: 0, refused: 0, unknownSubscriber: 0, unreadable: 0, unrecorded: 0 };

const silent = createLogger(() => undefined, "versions-pipeline");

/** What a subscriber that reads v1 holds of `changed`, and what one that reads v2 holds. */
const thingOf = (version: number) =>
  defineProjection({
    table: "thing",
    subjectType: "thing",
    types: [changed],
    columns: ["name", "label"],
    personal: [],
    schema:
      version === 2
        ? z.object({ name: z.string(), label: z.string() })
        : z.object({ name: z.string() }),
  });

const subjectOf = (event: number) => UlidSchema.parse(`01JZ${event.toString().padStart(22, "0")}`);

/** The event a handler builds on its `n`th change: its own subject, and the newest version. */
const eventOf = (event: number): EventDraft => ({
  ...built(changed, event),
  subject: { type: "thing", id: subjectOf(event), seq: event },
});

/** A subscriber over memory that reads `version` of `changed`, and the outcome of every copy it was given. */
const subscriber = (inbox: MemoryInbox) => {
  const outcomes: Outcome["kind"][] = [];
  const clock = createManualClock(at);
  const ids = createIds(clock, systemRandomBytes);
  const reading = (version: number): Handle => {
    const handle = createHandle({
      inbox,
      projections: [thingOf(version)],
      reads: [{ type: changed, version }],
      clock,
      ids,
    });
    return async (body) => {
      const outcome = await handle(body);
      outcomes.push(outcome.kind);
      return outcome;
    };
  };
  return { reading, outcomes };
};

const counts = (outcomes: readonly Outcome["kind"][]) => ({
  applied: outcomes.filter((kind) => kind === "applied").length,
  duplicate: outcomes.filter((kind) => kind === "duplicate").length,
  ignored: outcomes.filter((kind) => kind === "ignored").length,
});

/** A message as the queue carries it: the event, which the consumer reads back from JSON. */
const wire = (event: StoredEvent): unknown => JSON.parse(JSON.stringify(event));

/**
 * The feed at `version` of `changed` as a join backfill reads it. The rows are copies, as a
 * response body would be.
 */
const feedAt = (store: VersionsHarness["store"], version: number): FeedReader => ({
  read: async (after) => ({
    kind: "events",
    events: (await store.read({ after, types: [{ type: changed, version }], limit: 100 })).map(
      (row) => feedEventOf(row),
    ),
  }),
});

const relayOver = (
  deliveries: DeliveryStore,
  publisher: Publisher,
  subscribers: readonly string[],
) => createRelay({ deliveries, publisher, subscribers, clock: createManualClock(at) });

/** A publisher whose subscribers handle each event the moment it is sent, as the queue would. */
const direct = (
  handles: Readonly<Record<string, Handle>>,
  sent: [string, number][] = [],
): Publisher => ({
  publish: async (event, to) => {
    sent.push([to, event.version]);
    const handle = handles[to];
    if (handle === undefined) {
      throw new Error(`No subscriber ${to}.`);
    }
    const outcome = await handle(wire(event));
    if (outcome.kind === "retryable" || outcome.kind === "poison") {
      throw new Error(`The subscriber answered ${outcome.kind}.`);
    }
  },
});

/** The rows of a projection table by `seq`. */
const bySeq = (inbox: MemoryInbox) =>
  inbox.rows("thing").toSorted((left, right) => left.seq - right.seq);

const everything = () => true;

/**
 * What a publisher that serves `changed` at v1 and v2 and a subscriber that reads one of them do
 * end to end, on the store of an adapter: the relay sends each version, the subscriber's `handle`
 * takes its own and ignores the other, a switch from v1 to v2 follows the order the model found,
 * and a relay that stops between a send and the write that marks it sent sends that version again.
 * The subscriber is the kit's `handle` over the memory inbox in every case, because the inbox is
 * where the claim is made and the claim is not what changed.
 */
export const versionsPipelineSuite = (
  name: string,
  make: (subscriptions: readonly Subscription[], versions: EventVersions) => VersionsHarness,
): void => {
  describe(`the ${name} outbox, relay and handle with two versions of an event type`, () => {
    it("sends a reader of v1 and a reader of v2 every event once, each in its own version", async () => {
      const { store, append } = make(
        [subscriptionTo("alpha", [changed]), subscriptionTo("beta", [changed])],
        fixtureVersions,
      );
      const alphaInbox = createMemoryInbox([thingOf(1)]);
      const betaInbox = createMemoryInbox([thingOf(2)]);
      const alpha = subscriber(alphaInbox);
      const beta = subscriber(betaInbox);
      await inOrder([1, 2, 3], (event) => append(eventOf(event)));

      const run = relayOver(store, direct({ alpha: alpha.reading(1), beta: beta.reading(2) }), [
        "alpha",
        "beta",
      ]);
      expect(await run(silent)).toEqual({ ...none, sent: 12 });
      expect(await run(silent)).toEqual(none);

      expect(counts(alpha.outcomes)).toEqual({ applied: 3, duplicate: 0, ignored: 3 });
      expect(counts(beta.outcomes)).toEqual({ applied: 3, duplicate: 0, ignored: 3 });
      expect(alphaInbox.claimed()).toBe(3);
      expect(betaInbox.claimed()).toBe(3);
      expect(bySeq(alphaInbox).map((row) => row.fields)).toEqual(
        [1, 2, 3].map((event) => ({ name: `Name ${event}`, label: null })),
      );
      expect(bySeq(betaInbox).map((row) => row.fields)).toEqual(
        [1, 2, 3].map((event) => ({ name: `Name ${event}`, label: `Label ${event}` })),
      );
    });

    it("moves a subscriber from v1 to v2 in one deploy and misses no event, even the one whose v2 copy the old code took", async () => {
      const { store, append } = make([subscriptionTo("alpha", [changed])], fixtureVersions);
      const inbox = createMemoryInbox([thingOf(1)]);
      const { reading, outcomes } = subscriber(inbox);
      const queue: StoredEvent[] = [];
      const run = relayOver(
        store,
        { publish: (event) => Promise.resolve().then(() => void queue.push(event)) },
        ["alpha"],
      );
      const drain = async (
        handle: Handle,
        which: (event: StoredEvent) => boolean,
      ): Promise<void> => {
        const these = queue.filter((event) => which(event));
        queue.splice(0, queue.length, ...queue.filter((event) => !which(event)));
        await inOrder(these, (event) => handle(wire(event)));
      };
      await inOrder([1, 2], (event) => append(eventOf(event)));
      expect(await run(silent)).toEqual({ ...none, sent: 4 });
      await drain(reading(1), everything);
      expect(inbox.claimed()).toBe(2);

      await append(eventOf(3));
      expect(await run(silent)).toEqual({ ...none, sent: 2 });
      expect(queue.map((event) => event.version)).toEqual([1, 2]);

      await drain(reading(1), (event) => event.version === 2);
      expect(inbox.claimed()).toBe(2);

      const v2 = reading(2);
      const summary = await createBackfill({ feed: feedAt(store, 2), handle: v2 })(0, silent);
      expect(summary.counts).toEqual({
        applied: 1,
        duplicate: 2,
        ignored: 0,
        retryable: 0,
        poison: 0,
      });
      expect(summary.stopped).toEqual({ by: "end" });
      await drain(v2, everything);

      await append(eventOf(4));
      expect(await run(silent)).toEqual({ ...none, sent: 2 });
      await drain(v2, everything);

      expect(inbox.claimed()).toBe(4);
      expect(counts(outcomes).applied).toBe(4);
      expect(bySeq(inbox).map((row) => [row.seq, row.fields])).toEqual([
        [1, { name: "Name 1", label: null }],
        [2, { name: "Name 2", label: null }],
        [3, { name: "Name 3", label: "Label 3" }],
        [4, { name: "Name 4", label: "Label 4" }],
      ]);
    });

    describe("a relay stopped between a send and the write that marks it sent", () => {
      const cases = [
        { reads: 1, stopped: 1 },
        { reads: 1, stopped: 2 },
        { reads: 2, stopped: 1 },
        { reads: 2, stopped: 2 },
      ] as const;

      it.each(cases)(
        "sends the v$stopped copy again for a reader of v$reads, and the inbox applies the event once",
        async ({ reads, stopped }) => {
          const { store, append } = make([subscriptionTo("alpha", [changed])], fixtureVersions);
          const inbox = createMemoryInbox([thingOf(reads)]);
          const { reading, outcomes } = subscriber(inbox);
          const sent: [string, number][] = [];
          const publisher = direct({ alpha: reading(reads) }, sent);
          const flaky: DeliveryStore = {
            ...store,
            markSent: (eventId, version, to) =>
              version === stopped
                ? Promise.reject(new Error("The relay stopped before it marked the delivery."))
                : store.markSent(eventId, version, to),
          };
          await append(eventOf(1));

          expect(await relayOver(flaky, publisher, ["alpha"])(silent)).toEqual({
            ...none,
            sent: 1,
            unrecorded: 1,
          });
          expect(sent).toEqual([
            ["alpha", 1],
            ["alpha", 2],
          ]);

          expect(await relayOver(store, publisher, ["alpha"])(silent)).toEqual({
            ...none,
            sent: 1,
          });
          expect(sent.slice(2)).toEqual([["alpha", stopped]]);
          expect(await relayOver(store, publisher, ["alpha"])(silent)).toEqual(none);

          expect(inbox.claimed()).toBe(1);
          expect(counts(outcomes)).toEqual(
            stopped === reads
              ? { applied: 1, duplicate: 1, ignored: 1 }
              : { applied: 1, duplicate: 0, ignored: 2 },
          );
          expect(inbox.rows("thing")).toHaveLength(1);
        },
      );
    });
  });
};
