import { describe, expect, it, vi } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import { createMemoryQueue, type MemoryQueue } from "../../src/core/adapters/memory/queue.ts";
import { createQueuePublisher } from "../../src/core/adapters/workers/queue-publisher.ts";
import type {
  DeliveryStore,
  DueDeliveries,
  Publisher,
  Subscription,
} from "../../src/core/events/delivery.ts";
import type { EventDraft, StoredEvent } from "../../src/core/events/outbox.ts";
import {
  createRelay,
  createRelayJob,
  relayCron,
  relayLimit,
  relaysAfter,
} from "../../src/core/events/relay.ts";
import { runDueJobs } from "../../src/core/jobs/scheduled.ts";
import {
  type Timestamp,
  TimestampSchema,
  type Ulid,
  UlidSchema,
} from "../../src/core/schemas/brands.ts";
import { StoredEventSchema } from "../../src/core/schemas/stored-event.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { inOrder } from "../support/in-order.ts";
import { collectLines } from "../support/lines.ts";
import { runsUntil } from "../support/runs-until.ts";
import { wiredOf } from "../support/wired.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const runId = "01JZ0000000000000000000001";

const ulid = (prefix: string, position: number): Ulid =>
  UlidSchema.parse(`${prefix}${position.toString().padStart(22, "0")}`);

const draft = (position: number): EventDraft => ({
  id: ulid("01JD", position),
  type: "example.item.created",
  version: 1,
  occurredAt: start,
  subject: { type: "item", id: ulid("01JZ", position), seq: 1 },
  data: { position },
});

const subscriptionTo = (subscriber: string): Subscription => ({
  subscriber,
  types: ["example.item.created"],
  transport: "queue",
  binding: `TO_${subscriber.toUpperCase()}`,
});

const plus = (moment: Timestamp, milliseconds: number): Timestamp =>
  TimestampSchema.parse(new Date(Date.parse(moment) + milliseconds).toISOString());

/** The service's relay over a memory outbox and one memory queue for each subscriber named. */
const build = (names: readonly string[]) => {
  const subscriptions = names.map((name) => subscriptionTo(name));
  const clock = createManualClock(start);
  const outbox = createMemoryOutbox({ source: "example-service", subscriptions });
  const queues = Object.fromEntries(
    subscriptions.map((subscription) => [subscription.binding, createMemoryQueue()]),
  );
  const lines = collectLines();
  const log = createLogger(lines.sink, runId);
  const publisher = createQueuePublisher(subscriptions, queues);
  const relayWith = (
    over: Partial<{
      deliveries: DeliveryStore;
      publisher: Publisher;
      subscribers: readonly string[];
    }> = {},
  ) =>
    createRelay({
      deliveries: over.deliveries ?? outbox,
      publisher: over.publisher ?? publisher,
      subscribers: over.subscribers ?? names,
      clock,
    });
  const queueOf = (name: string): MemoryQueue => {
    const queue = queues[subscriptionTo(name).binding];
    if (queue === undefined) {
      throw new Error(`The test built no queue for ${name}.`);
    }
    return queue;
  };
  const relay = relayWith();
  return { outbox, clock, lines, log, queueOf, relayWith, run: () => relay(log) };
};

const received = (queue: MemoryQueue): readonly StoredEvent[] =>
  queue.messages().map((message) => StoredEventSchema.parse(message));

const positions = (queue: MemoryQueue): readonly number[] =>
  received(queue).map((event) => event.pos);

const sentNone = { sent: 0, refused: 0, unknownSubscriber: 0, unreadable: 0, unrecorded: 0 };

/** The runs, a minute apart, that `alpha` needs to hold three runs' worth of events, while `beta` refuses every send or takes them. */
const runsUntilAlphaHasAll = (betaRefuses: boolean): Promise<number> => {
  const { outbox, clock, run, queueOf } = build(["alpha", "beta"]);
  const events = 3 * relayLimit;
  for (let position = 1; position <= events; position += 1) {
    outbox.append(draft(position));
  }
  if (betaRefuses) {
    queueOf("beta").refuse(new Error("beta is down"));
  }
  return runsUntil(
    () => positions(queueOf("alpha")).length >= events,
    async () => {
      await run();
      clock.advance(60_000);
    },
  );
};

describe("relaysAfter, decision table over the request and the answer", () => {
  it.each([
    ["POST", 201, true],
    ["PUT", 200, true],
    ["PATCH", 200, true],
    ["DELETE", 204, true],
    ["POST", 400, false],
    ["POST", 401, false],
    ["POST", 429, false],
    ["POST", 500, false],
    ["PATCH", 404, false],
    ["GET", 200, false],
    ["HEAD", 200, false],
    ["OPTIONS", 204, false],
  ])("%s answered %i gives %s", (method, status, expected) => {
    const request = new Request("http://service.test/items", { method });
    expect(relaysAfter(request, new Response(null, { status }))).toBe(expected);
  });
});

describe("the relay", () => {
  it("sends each owed event to the queue of each subscriber that reads it, in pos order, and marks it sent", async () => {
    const { outbox, run, queueOf, lines } = build(["alpha", "beta"]);
    for (const position of [1, 2, 3]) {
      outbox.append(draft(position));
    }

    expect(await run()).toEqual({ ...sentNone, sent: 6 });

    for (const name of ["alpha", "beta"]) {
      expect(positions(queueOf(name))).toEqual([1, 2, 3]);
      expect(received(queueOf(name))[0]).toEqual({
        pos: 1,
        source: "example-service",
        ...draft(1),
      });
    }
    expect((await outbox.due(plus(start, 1e9), ["alpha", "beta"], relayLimit)).pending).toEqual([]);
    expect(lines.entries).toMatchObject([
      { level: "info", fields: { msg: "relay finished", sent: 6, refused: 0 } },
    ]);
  });

  it("sends nothing and logs nothing when nothing is due, and nothing a second time", async () => {
    const { outbox, run, queueOf, lines } = build(["alpha"]);
    expect(await run()).toEqual(sentNone);
    outbox.append(draft(1));
    await run();
    lines.entries.length = 0;
    expect(await run()).toEqual(sentNone);
    expect(positions(queueOf("alpha"))).toEqual([1]);
    expect(lines.entries).toEqual([]);
  });

  it("holds a refused delivery back by the backoff for the sends that had thrown, and not a moment less", async () => {
    const { outbox, clock, run, queueOf } = build(["alpha"]);
    outbox.append(draft(1));
    queueOf("alpha").refuse(new Error("the queue is down"));
    const schedule = [30, 60, 120, 240, 480, 960, 1920, 3600, 3600];
    await inOrder(schedule, async (wait, thrown) => {
      expect(await run()).toEqual({ ...sentNone, refused: 1 });
      const justBefore = await outbox.due(
        plus(clock.now(), wait * 1000 - 1),
        ["alpha"],
        relayLimit,
      );
      expect(justBefore.pending).toEqual([]);
      const atTheTime = await outbox.due(plus(clock.now(), wait * 1000), ["alpha"], relayLimit);
      expect(atTheTime.pending.map((owed) => owed.attempts)).toEqual([thrown + 1]);
      clock.advance(wait * 1000);
    });
    expect(positions(queueOf("alpha"))).toEqual([]);
  });

  it("does not try a refused delivery before its time, and sends it once its time has come and the queue takes it", async () => {
    const { outbox, clock, run, queueOf } = build(["alpha"]);
    outbox.append(draft(1));
    queueOf("alpha").refuse(new Error("the queue is down"));
    await run();
    queueOf("alpha").accept();

    clock.advance(29_999);
    expect(await run()).toEqual(sentNone);
    expect(positions(queueOf("alpha"))).toEqual([]);

    clock.advance(1);
    expect(await run()).toEqual({ ...sentNone, sent: 1 });
    expect(positions(queueOf("alpha"))).toEqual([1]);
  });

  it("logs a refusal with the event, the subscriber, how many sends had thrown and the error", async () => {
    const { outbox, run, queueOf, lines } = build(["alpha"]);
    outbox.append(draft(1));
    queueOf("alpha").refuse(new Error("the queue is down"));
    await run();
    expect(lines.entries).toMatchObject([
      {
        level: "warn",
        fields: {
          msg: "send refused",
          eventId: draft(1).id,
          subscriber: "alpha",
          attempts: 0,
          error: "Error: the queue is down",
        },
      },
      { level: "info", fields: { msg: "relay finished", refused: 1 } },
    ]);
  });

  it("does not let a subscriber that refuses hold up another, and loses nothing for the one that refused", async () => {
    const { outbox, clock, run, queueOf } = build(["alpha", "beta"]);
    for (const position of [1, 2, 3]) {
      outbox.append(draft(position));
    }
    queueOf("beta").refuse(new Error("beta is down"));

    expect(await run()).toEqual({ ...sentNone, sent: 3, refused: 3 });
    expect(positions(queueOf("alpha"))).toEqual([1, 2, 3]);
    expect(positions(queueOf("beta"))).toEqual([]);

    queueOf("beta").accept();
    clock.advance(30_000);
    expect(await run()).toEqual({ ...sentNone, sent: 3 });
    expect(positions(queueOf("alpha"))).toEqual([1, 2, 3]);
    expect(positions(queueOf("beta"))).toEqual([1, 2, 3]);
  });

  it("takes at most the limit in one run, the earliest first, and the rest in the runs after", async () => {
    const { outbox, run, queueOf } = build(["alpha"]);
    for (let position = 1; position <= relayLimit + 50; position += 1) {
      outbox.append(draft(position));
    }
    expect(await run()).toEqual({ ...sentNone, sent: relayLimit });
    expect(positions(queueOf("alpha"))).toHaveLength(relayLimit);
    expect(await run()).toEqual({ ...sentNone, sent: 50 });
    expect(positions(queueOf("alpha"))).toEqual(
      Array.from({ length: relayLimit + 50 }, (_, index) => index + 1),
    );
  });

  it("takes the limit for each subscriber, so the backlog of one takes no place from another", async () => {
    const { outbox, run, queueOf } = build(["alpha", "beta"]);
    for (let position = 1; position <= relayLimit + 50; position += 1) {
      outbox.append(draft(position));
    }
    expect(await run()).toEqual({ ...sentNone, sent: 2 * relayLimit });
    for (const name of ["alpha", "beta"]) {
      expect(positions(queueOf(name))).toEqual(
        Array.from({ length: relayLimit }, (_, index) => index + 1),
      );
    }
    expect(await run()).toEqual({ ...sentNone, sent: 100 });
    for (const name of ["alpha", "beta"]) {
      expect(positions(queueOf(name))).toHaveLength(relayLimit + 50);
    }
  });

  it("gives a subscriber its events in as many runs when another subscriber refuses every send as when it takes them", async () => {
    expect(await runsUntilAlphaHasAll(true)).toBe(await runsUntilAlphaHasAll(false));
  });

  it("leaves a delivery for a subscriber that subscriptions.json does not list pending, and says how many for each", async () => {
    const { outbox, run, lines, log, relayWith, queueOf } = build(["alpha", "ghost", "zed"]);
    outbox.append(draft(1));
    outbox.append(draft(2));
    const withoutThem = relayWith({ subscribers: ["alpha"] });
    expect(await withoutThem(log)).toEqual({ ...sentNone, sent: 2, unknownSubscriber: 4 });
    expect(lines.entries).toMatchObject([
      {
        level: "warn",
        fields: {
          msg: "deliveries are owed to a subscriber that subscriptions.json does not list",
          subscriber: "ghost",
          count: 2,
        },
      },
      {
        level: "warn",
        fields: {
          msg: "deliveries are owed to a subscriber that subscriptions.json does not list",
          subscriber: "zed",
          count: 2,
        },
      },
      { level: "info", fields: { msg: "relay finished", sent: 2, unknownSubscriber: 4 } },
    ]);
    const owed = await outbox.due(start, ["alpha", "ghost", "zed"], relayLimit);
    expect(owed.pending.map((delivery) => [delivery.subscriber, delivery.attempts])).toEqual([
      ["ghost", 0],
      ["zed", 0],
      ["ghost", 0],
      ["zed", 0],
    ]);
    expect(positions(queueOf("ghost"))).toEqual([]);
    expect(await run()).toEqual({ ...sentNone, sent: 4 });
  });

  it("sends the live subscribers everything they are owed while a subscriber that left holds more than a run's limit", async () => {
    const { outbox, run, lines, log, relayWith, queueOf } = build(["alpha", "ghost"]);
    for (let position = 1; position <= relayLimit + 20; position += 1) {
      outbox.append(draft(position));
    }
    const withoutGhost = relayWith({ subscribers: ["alpha"] });
    expect(await withoutGhost(log)).toEqual({
      ...sentNone,
      sent: relayLimit,
      unknownSubscriber: relayLimit + 20,
    });
    expect(await withoutGhost(log)).toEqual({
      ...sentNone,
      sent: 20,
      unknownSubscriber: relayLimit + 20,
    });
    expect(positions(queueOf("alpha"))).toHaveLength(relayLimit + 20);
    expect(lines.entries.filter((entry) => entry.level === "warn")).toMatchObject([
      { fields: { subscriber: "ghost", count: relayLimit + 20 } },
      { fields: { subscriber: "ghost", count: relayLimit + 20 } },
    ]);
    expect(await run()).toEqual({ ...sentNone, sent: relayLimit });
  });

  it("sends the readable deliveries and logs each row it cannot read with the event, the subscriber and the problem", async () => {
    const { outbox, lines, log, clock } = build(["alpha"]);
    outbox.append(draft(1));
    const owed = (await outbox.due(start, ["alpha"], relayLimit)).pending;
    const sent: string[] = [];
    const store: DeliveryStore = {
      due: () =>
        Promise.resolve<DueDeliveries>({
          pending: owed,
          unreadable: [
            {
              eventId: ulid("01JD", 7),
              version: 1,
              subscriber: "alpha",
              problem: "status is neither",
            },
          ],
          unlisted: [],
        }),
      markSent: (eventId, _version, subscriber) => {
        sent.push(`${eventId}:${subscriber}`);
        return Promise.resolve();
      },
      recordFailure: () => Promise.resolve(),
    };
    const relay = createRelay({
      deliveries: store,
      publisher: { publish: () => Promise.resolve() },
      subscribers: ["alpha"],
      clock,
    });

    expect(await relay(log)).toEqual({ ...sentNone, sent: 1, unreadable: 1 });
    expect(sent).toEqual([`${draft(1).id}:alpha`]);
    expect(lines.entries[0]).toMatchObject({
      level: "error",
      fields: {
        msg: "delivery row cannot be read, skipped",
        eventId: ulid("01JD", 7),
        version: 1,
        subscriber: "alpha",
        problem: "status is neither",
      },
    });
    expect(lines.entries.at(-1)).toMatchObject({
      level: "info",
      fields: { msg: "relay finished", sent: 1, unreadable: 1 },
    });
  });

  it("says a run finished when the only rows it found were unreadable", async () => {
    const { lines, log, clock } = build(["alpha"]);
    const store: DeliveryStore = {
      due: () =>
        Promise.resolve<DueDeliveries>({
          pending: [],
          unreadable: [
            {
              eventId: ulid("01JD", 7),
              version: 1,
              subscriber: "alpha",
              problem: "status is neither",
            },
            {
              eventId: ulid("01JD", 8),
              version: 1,
              subscriber: "alpha",
              problem: "attempts is negative",
            },
          ],
          unlisted: [],
        }),
      markSent: () => Promise.resolve(),
      recordFailure: () => Promise.resolve(),
    };
    const relay = createRelay({
      deliveries: store,
      publisher: { publish: () => Promise.resolve() },
      subscribers: ["alpha"],
      clock,
    });

    expect(await relay(log)).toEqual({ ...sentNone, unreadable: 2 });
    expect(lines.entries.at(-1)).toMatchObject({
      level: "info",
      fields: { msg: "relay finished", unreadable: 2 },
    });
  });

  it("works over any publisher, so one that ignores the subscriber needs no change to the relay", async () => {
    const { outbox, clock, log } = build(["alpha", "beta"]);
    for (const position of [1, 2]) {
      outbox.append(draft(position));
    }
    const stream: number[] = [];
    const relay = createRelay({
      deliveries: outbox,
      publisher: {
        publish: (event) => {
          stream.push(event.pos);
          return Promise.resolve();
        },
      },
      subscribers: ["alpha", "beta"],
      clock,
    });
    expect(await relay(log)).toEqual({ ...sentNone, sent: 4 });
    expect(stream).toEqual([1, 1, 2, 2]);
  });
});

describe("the relay under faults", () => {
  it("sends a delivery again when the send went through and the write that marks it sent threw", async () => {
    const { outbox, run, queueOf, lines, relayWith, log } = build(["alpha"]);
    outbox.append(draft(1));
    outbox.append(draft(2));
    let writes = 0;
    const flaky: DeliveryStore = {
      ...outbox,
      markSent: (eventId, version, subscriber) => {
        writes += 1;
        return writes === 1
          ? Promise.reject(new Error("D1 is down"))
          : outbox.markSent(eventId, version, subscriber);
      },
    };

    expect(await relayWith({ deliveries: flaky })(log)).toEqual({
      ...sentNone,
      sent: 1,
      unrecorded: 1,
    });
    expect(positions(queueOf("alpha"))).toEqual([1, 2]);
    expect(lines.entries).toMatchObject([
      {
        level: "error",
        fields: {
          msg: "send not recorded, it will be sent again",
          eventId: draft(1).id,
          subscriber: "alpha",
          error: "Error: D1 is down",
        },
      },
      { level: "info", fields: { msg: "relay finished", sent: 1, unrecorded: 1 } },
    ]);

    expect(await run()).toEqual({ ...sentNone, sent: 1 });
    expect(positions(queueOf("alpha"))).toEqual([1, 2, 1]);
    expect(await run()).toEqual(sentNone);
  });

  it("goes on to the next delivery when the write that records a refusal threw, and tries the first again later", async () => {
    const { outbox, run, queueOf, lines, relayWith, log } = build(["alpha"]);
    outbox.append(draft(1));
    outbox.append(draft(2));
    queueOf("alpha").refuse(new Error("the queue is down"));
    const flaky: DeliveryStore = {
      ...outbox,
      recordFailure: () => Promise.reject(new Error("D1 is down")),
    };

    expect(await relayWith({ deliveries: flaky })(log)).toEqual({ ...sentNone, unrecorded: 2 });
    expect(lines.entries.filter((entry) => entry.level === "error")).toMatchObject([
      {
        fields: {
          msg: "refusal not recorded",
          eventId: draft(1).id,
          subscriber: "alpha",
          error: "Error: D1 is down",
        },
      },
      {
        fields: {
          msg: "refusal not recorded",
          eventId: draft(2).id,
          subscriber: "alpha",
          error: "Error: D1 is down",
        },
      },
    ]);
    expect(
      (await outbox.due(start, ["alpha"], relayLimit)).pending.map((owed) => owed.attempts),
    ).toEqual([0, 0]);

    queueOf("alpha").accept();
    expect(await run()).toEqual({ ...sentNone, sent: 2 });
    expect(positions(queueOf("alpha"))).toEqual([1, 2]);
  });

  it("throws when the due deliveries cannot be read, so the job that ran it is logged as failed", async () => {
    const { outbox, relayWith, log } = build(["alpha"]);
    const broken: DeliveryStore = {
      ...outbox,
      due: () => Promise.reject(new Error("D1 is down")),
    };
    await expect(relayWith({ deliveries: broken })(log)).rejects.toThrow("D1 is down");
  });

  it("loses no delivery when a run is stopped part-way through 100, the send in flight at that moment included", async () => {
    const { outbox, run, queueOf, relayWith, log } = build(["alpha"]);
    for (let position = 1; position <= relayLimit; position += 1) {
      outbox.append(draft(position));
    }
    const stoppedAt = 40;
    let calls = 0;
    const queue = queueOf("alpha");
    const neverResumed: (() => void)[] = [];
    const stopping: Publisher = {
      publish: async (event) => {
        calls += 1;
        await queue.send(event, { contentType: "json" });
        if (calls === stoppedAt) {
          await new Promise<void>((resume) => {
            neverResumed.push(resume);
          });
        }
      },
    };

    const stopped = relayWith({ publisher: stopping })(log);
    stopped.catch(() => undefined);
    await vi.waitFor(() => {
      expect(calls).toBe(stoppedAt);
    });
    expect((await outbox.due(start, ["alpha"], relayLimit)).pending).toHaveLength(
      relayLimit - stoppedAt + 1,
    );

    expect(await run()).toEqual({ ...sentNone, sent: relayLimit - stoppedAt + 1 });

    const everySent = positions(queue);
    expect([...new Set(everySent)].toSorted((left, right) => left - right)).toEqual(
      Array.from({ length: relayLimit }, (_, index) => index + 1),
    );
    expect(everySent).toHaveLength(relayLimit + 1);
    expect(everySent.filter((position) => position === stoppedAt)).toHaveLength(2);
    expect((await outbox.due(start, ["alpha"], relayLimit)).pending).toEqual([]);
  });
});

describe("the relay-events job", () => {
  it("runs on every minute, the cron wrangler.jsonc lists", () => {
    expect(createRelayJob(build(["alpha"]).relayWith())).toMatchObject({
      name: "relay-events",
      cron: relayCron,
    });
    expect(relayCron).toBe("* * * * *");
  });

  it("sends what is owed when the cron fires, through the scheduled runner", async () => {
    const { outbox, queueOf, relayWith, log } = build(["alpha"]);
    outbox.append(draft(1));
    const job = createRelayJob(relayWith());
    expect(positions(queueOf("alpha"))).toEqual([]);

    await runDueJobs({ jobs: [job], wired: wiredOf(), log }, relayCron);

    expect(positions(queueOf("alpha"))).toEqual([1]);
    expect(await relayWith()(log)).toEqual(sentNone);
  });

  it("does not send when another cron fires", async () => {
    const { outbox, queueOf, relayWith, log } = build(["alpha"]);
    outbox.append(draft(1));

    await runDueJobs({ jobs: [createRelayJob(relayWith())], wired: wiredOf(), log }, "30 5 * * *");

    expect(positions(queueOf("alpha"))).toEqual([]);
  });
});
