import { describe, expect, it } from "vitest";
import { createMemoryQueue } from "../../src/core/adapters/memory/queue.ts";
import {
  createQueuePublisher,
  type QueueBinding,
} from "../../src/core/adapters/workers/queue-publisher.ts";
import type { Subscription } from "../../src/core/events/delivery.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";

const event: StoredEvent = {
  pos: 1,
  source: "example-service",
  id: UlidSchema.parse("01JD0000000000000000000001"),
  type: "example.item.created",
  version: 1,
  occurredAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
  subject: { type: "item", id: UlidSchema.parse("01JZ0000000000000000000001"), seq: 1 },
  data: { name: "Written" },
};

const subscriptionTo = (subscriber: string, binding: string): Subscription => ({
  subscriber,
  types: ["example.item.created"],
  transport: "queue",
  binding,
});

describe("the memory queue", () => {
  it("keeps what was sent as the JSON a consumer reads, so a later change to the message does not reach it", async () => {
    const queue = createMemoryQueue();
    const message = { pos: 1, data: { name: "before" } };
    await queue.send(message, { contentType: "json" });
    message.data.name = "after";
    expect(queue.messages()).toEqual([{ pos: 1, data: { name: "before" } }]);
  });

  it("returns a copy of its messages, in the order they were sent", async () => {
    const queue = createMemoryQueue();
    await queue.send({ pos: 1 }, { contentType: "json" });
    await queue.send({ pos: 2 }, { contentType: "json" });
    const read = queue.messages();
    expect(read).toEqual([{ pos: 1 }, { pos: 2 }]);
    expect(read).not.toBe(queue.messages());
  });

  it("refuses each send with the error it was given, stores nothing, and takes sends again once it accepts", async () => {
    const queue = createMemoryQueue();
    queue.refuse(new Error("down"));
    await expect(queue.send({ pos: 1 }, { contentType: "json" })).rejects.toThrow("down");
    await expect(queue.send({ pos: 2 }, { contentType: "json" })).rejects.toThrow("down");
    expect(queue.messages()).toEqual([]);
    queue.accept();
    await queue.send({ pos: 3 }, { contentType: "json" });
    expect(queue.messages()).toEqual([{ pos: 3 }]);
  });
});

describe("the queue publisher", () => {
  it("sends the event as JSON to the producer binding that the subscriber's subscription names, and to no other", async () => {
    const calls: [string, unknown, unknown][] = [];
    const bindingNamed = (name: string): QueueBinding => ({
      send: (message, options) => {
        calls.push([name, message, options]);
        return Promise.resolve();
      },
    });
    const publisher = createQueuePublisher(
      [subscriptionTo("alpha", "TO_ALPHA"), subscriptionTo("beta", "TO_BETA")],
      { TO_ALPHA: bindingNamed("alpha"), TO_BETA: bindingNamed("beta") },
    );

    await publisher.publish(event, "beta");

    expect(calls).toEqual([["beta", event, { contentType: "json" }]]);
  });

  it("throws, naming the subscriber, for one that no subscription lists", async () => {
    const publisher = createQueuePublisher([], {});
    await expect(publisher.publish(event, "ghost")).rejects.toThrow(
      "Subscriber ghost has no queue binding.",
    );
  });

  it("throws, naming the subscriber, when the binding its subscription names is not among the queues", async () => {
    const publisher = createQueuePublisher([subscriptionTo("alpha", "TO_ALPHA")], {});
    await expect(publisher.publish(event, "alpha")).rejects.toThrow(
      "Subscriber alpha has no queue binding.",
    );
  });

  it("lets the error of a refused send reach the relay, which holds the delivery back", async () => {
    const queue = createMemoryQueue();
    queue.refuse(new Error("the queue is down"));
    const publisher = createQueuePublisher([subscriptionTo("alpha", "TO_ALPHA")], {
      TO_ALPHA: queue,
    });
    await expect(publisher.publish(event, "alpha")).rejects.toThrow("the queue is down");
  });
});
