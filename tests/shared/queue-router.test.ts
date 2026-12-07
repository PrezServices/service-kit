import { describe, expect, it } from "vitest";
import { createQueueRouter } from "../../src/core/adapters/workers/queue-router.ts";

const routed = () => {
  const calls: string[] = [];
  const route = createQueueRouter({
    main: (batch) => {
      calls.push(`main ${batch.messages.length}`);
      return Promise.resolve();
    },
    deadLetter: (batch) => {
      calls.push(`dead letter ${batch.messages.length}`);
      return Promise.resolve();
    },
  });
  return { route, calls };
};

const batchOf = (queue: string, count: number) => ({
  queue,
  messages: Array.from({ length: count }, (_unused, index) => ({
    id: `m${index}`,
    body: null,
    attempts: 1,
    ack: () => undefined,
    retry: () => undefined,
  })),
});

describe("the queue router, decision table over the queue's name", () => {
  it.each([
    ["example-service-to-fixture-subscriber", "main"],
    ["example-service-to-fixture-subscriber-dlq", "dead letter"],
    ["a-to-b", "main"],
    ["a-to-b-dlq", "dead letter"],
    ["a-to-dlq-archive", "main"],
    ["a-to-b-dlqs", "main"],
    ["a-to-b-DLQ", "main"],
    ["-dlq", "dead letter"],
  ])("sends a batch from %s to the %s consumer", async (queue, consumer) => {
    const { route, calls } = routed();
    await route(batchOf(queue, 2));
    expect(calls).toEqual([`${consumer} 2`]);
  });

  it("hands the consumer the batch it was given, whole", async () => {
    const seen: unknown[] = [];
    const batch = batchOf("a-to-b", 3);
    const route = createQueueRouter({
      main: (given) => {
        seen.push(given);
        return Promise.resolve();
      },
      deadLetter: () => Promise.reject(new Error("not this one")),
    });
    await route(batch);
    expect(seen).toEqual([batch]);
  });

  it("lets what the consumer throws through, so the queue sees the batch fail", async () => {
    const route = createQueueRouter({
      main: () => Promise.reject(new Error("main is down")),
      deadLetter: () => Promise.resolve(),
    });
    await expect(route(batchOf("a-to-b", 1))).rejects.toThrow("main is down");
  });
});
