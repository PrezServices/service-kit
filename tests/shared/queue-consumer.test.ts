import { describe, expect, it } from "vitest";
import type { QueueMessage } from "../../src/core/adapters/workers/queue.ts";
import { createQueueConsumer } from "../../src/core/adapters/workers/queue-consumer.ts";
import type { Handle, Outcome } from "../../src/core/http/handle.ts";
import { createLogger, type Level } from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";

interface Settled {
  readonly id: string;
  readonly did: "ack" | `retry ${number}`;
}

interface Harness {
  readonly consume: (messages: readonly QueueMessage[]) => Promise<void>;
  readonly settled: Settled[];
  readonly lines: { readonly level: Level; readonly line: Record<string, unknown> }[];
}

const harness = (handle: Handle): Harness => {
  const lines: Harness["lines"] = [];
  const consumer = createQueueConsumer({
    handle,
    logger: (messageId) =>
      createLogger((level, line) => {
        lines.push({ level, line: parseLine(line) });
      }, messageId),
  });
  return { consume: (messages) => consumer({ messages }), settled: [], lines };
};

const message = (
  harnessed: Harness,
  id: string,
  body: unknown,
  attempts = 1,
  failing?: "ack" | "retry",
): QueueMessage => ({
  id,
  body,
  attempts,
  ack: () => {
    if (failing === "ack") {
      throw new Error("ack refused");
    }
    harnessed.settled.push({ id, did: "ack" });
  },
  retry: ({ delaySeconds }) => {
    if (failing === "retry") {
      throw new Error("retry refused");
    }
    harnessed.settled.push({ id, did: `retry ${delaySeconds}` });
  },
});

const answering =
  (outcome: Outcome): Handle =>
  () =>
    Promise.resolve(outcome);

describe("the queue consumer, decision table over the outcome", () => {
  const cases: readonly (readonly [Outcome, Settled["did"], Level, string])[] = [
    [{ kind: "applied" }, "ack", "info", "event applied"],
    [{ kind: "duplicate" }, "ack", "info", "event already applied, acknowledged"],
    [{ kind: "ignored", reason: "Not an event." }, "ack", "warn", "message ignored, acknowledged"],
    [
      { kind: "poison", reason: "The data is unreadable." },
      "ack",
      "error",
      "message cannot be applied, acknowledged",
    ],
    [
      { kind: "retryable", reason: "Error: D1 is down" },
      "retry 30",
      "warn",
      "event not stored, will be retried",
    ],
  ];

  it.each(cases)(
    "%j is settled as %s and logged at %s as %s",
    async (outcome, did, level, words) => {
      const run = harness(answering(outcome));
      await run.consume([message(run, "m1", {})]);
      expect(run.settled).toEqual([{ id: "m1", did }]);
      expect(run.lines.map((entry) => [entry.level, entry.line["msg"]])).toEqual([[level, words]]);
    },
  );
});

describe("the queue consumer, how long a retry waits", () => {
  it.each([
    [1, 30],
    [2, 60],
    [3, 120],
    [4, 240],
    [8, 3600],
    [30, 3600],
    [0, 30],
  ])("after delivery %i it asks the queue to wait %i seconds", async (attempts, seconds) => {
    const run = harness(answering({ kind: "retryable", reason: "down" }));
    await run.consume([message(run, "m1", {}, attempts)]);
    expect(run.settled).toEqual([{ id: "m1", did: `retry ${seconds}` }]);
  });
});

describe("the queue consumer, a batch", () => {
  it("settles each message on its own outcome, in the order of the batch", async () => {
    const outcomes: Readonly<Record<string, Outcome>> = {
      a: { kind: "applied" },
      b: { kind: "retryable", reason: "down" },
      c: { kind: "poison", reason: "unreadable" },
      d: { kind: "duplicate" },
      e: { kind: "ignored", reason: "not an event" },
    };
    const run = harness((body) => Promise.resolve(outcomes[String(body)] ?? { kind: "applied" }));
    await run.consume(["a", "b", "c", "d", "e"].map((id) => message(run, id, id)));
    expect(run.settled).toEqual([
      { id: "a", did: "ack" },
      { id: "b", did: "retry 30" },
      { id: "c", did: "ack" },
      { id: "d", did: "ack" },
      { id: "e", did: "ack" },
    ]);
  });

  it("handles one message at a time, never starting one before the one before has settled", async () => {
    const order: string[] = [];
    const run = harness(async (body) => {
      order.push(`start ${String(body)}`);
      await Promise.resolve();
      await Promise.resolve();
      order.push(`end ${String(body)}`);
      return { kind: "applied" };
    });
    await run.consume(["a", "b", "c"].map((id) => message(run, id, id)));
    expect(order).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("does not settle the batch as a whole: a message the store refused leaves the others acked", async () => {
    const run = harness((body) =>
      Promise.resolve<Outcome>(
        body === "bad" ? { kind: "retryable", reason: "down" } : { kind: "applied" },
      ),
    );
    await run.consume([
      message(run, "m1", "ok"),
      message(run, "m2", "bad"),
      message(run, "m3", "ok"),
    ]);
    expect(run.settled).toEqual([
      { id: "m1", did: "ack" },
      { id: "m2", did: "retry 30" },
      { id: "m3", did: "ack" },
    ]);
  });

  it("settles nothing for an empty batch", async () => {
    const run = harness(answering({ kind: "applied" }));
    await run.consume([]);
    expect(run.settled).toEqual([]);
    expect(run.lines).toEqual([]);
  });
});

describe("the queue consumer, when something goes wrong in the consumer's own code", () => {
  it("retries a message whose handle threw, and carries on with the next", async () => {
    const run = harness((body) =>
      body === "boom" ? Promise.reject(new Error("bug")) : Promise.resolve({ kind: "applied" }),
    );
    await run.consume([message(run, "m1", "boom", 3), message(run, "m2", "fine")]);
    expect(run.settled).toEqual([
      { id: "m1", did: "retry 120" },
      { id: "m2", did: "ack" },
    ]);
    expect(run.lines.map((entry) => [entry.level, entry.line["msg"]])).toEqual([
      ["error", "handle threw, the message is retried"],
      ["warn", "event not stored, will be retried"],
      ["info", "event applied"],
    ]);
    expect(run.lines[1]?.line).toMatchObject({ outcome: "retryable", reason: "handle threw" });
  });

  it.each([
    ["ack", { kind: "applied" }],
    ["retry", { kind: "retryable", reason: "down" }],
  ] as const)(
    "logs a message the queue would not %s, and carries on with the next",
    async (failing, outcome) => {
      const run = harness(answering(outcome));
      await run.consume([message(run, "m1", {}, 1, failing), message(run, "m2", {})]);
      expect(run.lines.map((entry) => entry.line["msg"])).toContain(
        "message not settled, the queue will deliver it again",
      );
      expect(run.settled.map((entry) => entry.id)).toEqual(["m2"]);
    },
  );
});

describe("the queue consumer, what it logs", () => {
  it("names the message by its id, and says the attempt and the outcome", async () => {
    const run = harness(answering({ kind: "retryable", reason: "Error: D1 is down" }));
    await run.consume([message(run, "msg-7", {}, 4)]);
    expect(run.lines).toMatchObject([
      {
        level: "warn",
        line: {
          requestId: "msg-7",
          msg: "event not stored, will be retried",
          attempts: 4,
          outcome: "retryable",
          reason: "Error: D1 is down",
        },
      },
    ]);
  });

  it("leaves out the body of the message, which holds the event's data", async () => {
    const run = harness(answering({ kind: "applied" }));
    await run.consume([message(run, "m1", { data: { email: "ana@example.test" } })]);
    expect(JSON.stringify(run.lines)).not.toContain("ana@example.test");
  });
});
