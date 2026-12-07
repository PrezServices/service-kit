import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import { createMemoryQueue } from "../../src/core/adapters/memory/queue.ts";
import { createQueuePublisher } from "../../src/core/adapters/workers/queue-publisher.ts";
import type { Subscription } from "../../src/core/events/delivery.ts";
import type { EventDraft } from "../../src/core/events/outbox.ts";
import { createRelay } from "../../src/core/events/relay.ts";
import { createPruneEventsJob, feedWindowDays, pruneCron } from "../../src/core/jobs/prune.ts";
import { runDueJobs } from "../../src/core/jobs/scheduled.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { collectLines } from "../support/lines.ts";
import { wiredOf } from "../support/wired.ts";

const day = 86_400_000;
const now = "2026-11-27T12:00:00.000Z";
const cutoff = "2026-10-28T12:00:00.000Z";
const runId = "01JZ0000000000000000000001";

const at = (iso: string) => TimestampSchema.parse(iso);

const earlier = (iso: string, milliseconds: number): string =>
  new Date(Date.parse(iso) - milliseconds).toISOString();

const subscriptionTo = (subscriber: string): Subscription => ({
  subscriber,
  types: ["example.item.created"],
  transport: "queue",
  binding: `TO_${subscriber.toUpperCase()}`,
});

/**
 * The feed a service publishes over a memory outbox, the relay that sends its deliveries to one
 * memory queue for each subscriber named, and the scheduled runner with the `prune-events` job.
 */
const build = (names: readonly string[] = []) => {
  const subscriptions = names.map((name) => subscriptionTo(name));
  const clock = createManualClock(at(now));
  const outbox = createMemoryOutbox({ source: "example-service", subscriptions });
  const queues = Object.fromEntries(
    subscriptions.map((subscription) => [subscription.binding, createMemoryQueue()]),
  );
  const lines = collectLines();
  const log = createLogger(lines.sink, runId);
  const relay = createRelay({
    deliveries: outbox,
    publisher: createQueuePublisher(subscriptions, queues),
    subscribers: names,
    clock,
  });
  const wired = wiredOf(clock);
  const job = createPruneEventsJob(outbox);
  let planted = 0;
  const draft = (occurredAt: string): EventDraft => {
    planted += 1;
    const position = planted.toString().padStart(22, "0");
    return {
      id: UlidSchema.parse(`01JD${position}`),
      type: "example.item.created",
      version: 1,
      occurredAt: at(occurredAt),
      subject: { type: "item", id: UlidSchema.parse(`01JZ${position}`), seq: 1 },
      data: {},
    };
  };
  return {
    outbox,
    clock,
    lines,
    job,
    /** Appends one event that occurred at `occurredAt`, as a committed change does. */
    plant: (occurredAt: string): void => {
      outbox.append(draft(occurredAt));
    },
    runRelay: () => relay(log),
    runScheduled: (cron: string) => runDueJobs({ jobs: [job], wired, log }, cron),
    positions: async (): Promise<readonly number[]> =>
      (await outbox.read({ after: 0, types: undefined, limit: 1000 })).map((event) => event.pos),
  };
};

describe("the prune-events job", () => {
  it("is named prune-events, runs at 05:30 every day and keeps events for 30 days", () => {
    expect(build().job).toMatchObject({ name: "prune-events", cron: pruneCron });
    expect(pruneCron).toBe("30 5 * * *");
    expect(feedWindowDays).toBe(30);
  });

  it("deletes the events that occurred more than 30 days ago and were sent, and keeps the rest", async () => {
    const world = build(["alpha"]);
    world.plant(earlier(cutoff, 1));
    world.plant(cutoff);
    world.plant(earlier(cutoff, -1));
    world.plant(now);
    await world.runRelay();

    await world.runScheduled(pruneCron);

    expect(await world.positions()).toEqual([2, 3, 4]);
    expect(await world.outbox.prunedThrough()).toBe(1);
    expect(
      world.lines.entries
        .filter((entry) => entry.fields.msg === "events pruned")
        .map((entry) => [entry.level, entry.fields.pruned, entry.fields.prunedThrough]),
    ).toEqual([["info", 1, 1]]);
  });

  it("keeps an old event that a subscriber has not been sent, and prunes it once it was", async () => {
    const world = build(["alpha"]);
    world.plant(earlier(now, 400 * day));

    await world.runScheduled(pruneCron);
    expect(await world.positions()).toEqual([1]);
    expect(await world.outbox.prunedThrough()).toBe(0);

    await world.runRelay();
    await world.runScheduled(pruneCron);
    expect(await world.positions()).toEqual([]);
    expect(await world.outbox.prunedThrough()).toBe(1);
  });

  it("deletes an old event that no subscriber takes", async () => {
    const world = build();
    world.plant(earlier(now, 31 * day));
    await world.runScheduled(pruneCron);
    expect(await world.positions()).toEqual([]);
  });

  it("prunes an event once the clock has moved 30 days past it, and not a millisecond before", async () => {
    const world = build(["alpha"]);
    world.plant(now);
    await world.runRelay();

    world.clock.advance(30 * day);
    await world.runScheduled(pruneCron);
    expect(await world.positions()).toEqual([1]);

    world.clock.advance(1);
    await world.runScheduled(pruneCron);
    expect(await world.positions()).toEqual([]);
  });

  it("does not run when another cron fires", async () => {
    const world = build();
    world.plant(earlier(now, 31 * day));
    await world.runScheduled("0 0 * * *");
    expect(await world.positions()).toEqual([1]);
  });

  it("never lowers how far the feed was pruned, and gives the next event the next pos", async () => {
    const world = build();
    world.plant(earlier(now, 31 * day));
    await world.runScheduled(pruneCron);
    await world.runScheduled(pruneCron);
    expect(await world.outbox.prunedThrough()).toBe(1);
    world.plant(now);
    expect(await world.positions()).toEqual([2]);
  });
});
