import { array, assert, asyncProperty, constantFrom, integer, record } from "fast-check";
import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryDeadLetters } from "../../src/core/adapters/memory/dead-letters.ts";
import { createDeadLetterConsumer } from "../../src/core/adapters/workers/dead-letter-consumer.ts";
import type { QueueMessage } from "../../src/core/adapters/workers/queue.ts";
import type { DeadLetters } from "../../src/core/events/dead-letters.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createLogger, type Level } from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";
import { probeEvent } from "../support/probe.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

interface Settled {
  readonly id: string;
  readonly did: "ack" | `retry ${number}`;
}

const subscriber = (deadLetters: DeadLetters = createMemoryDeadLetters()) => {
  const clock = createManualClock(start);
  const settled: Settled[] = [];
  const lines: { readonly level: Level; readonly line: Record<string, unknown> }[] = [];
  const consumer = createDeadLetterConsumer({
    deadLetters,
    clock,
    logger: (messageId) =>
      createLogger((level, line) => {
        lines.push({ level, line: parseLine(line) });
      }, messageId),
  });
  const message = (id: string, body: unknown, attempts = 1): QueueMessage => ({
    id,
    body,
    attempts,
    ack: () => {
      settled.push({ id, did: "ack" });
    },
    retry: ({ delaySeconds }) => {
      settled.push({ id, did: `retry ${delaySeconds}` });
    },
  });
  return {
    consume: (messages: readonly QueueMessage[]) => consumer({ messages }),
    message,
    clock,
    settled,
    lines,
  };
};

const failing = (error: Error): DeadLetters => ({ record: () => Promise.reject(error) });

const event = (number: number, source = "alpha") =>
  probeEvent({ number, subject: number, seq: 1, source });

describe("the dead letter consumer, what it records", () => {
  it("records the event's id and the time it recorded it, and acknowledges the message", async () => {
    const memory = createMemoryDeadLetters();
    const run = subscriber(memory);
    run.clock.advance(5000);
    await run.consume([run.message("m1", event(1))]);
    expect(memory.letters()).toEqual([
      { source: "alpha", eventId: event(1).id, recordedAt: "2026-11-27T12:00:05.000Z" },
    ]);
    expect(run.settled).toEqual([{ id: "m1", did: "ack" }]);
  });

  it("records an event it was handed twice once, with the time of the first, and acknowledges both", async () => {
    const memory = createMemoryDeadLetters();
    const run = subscriber(memory);
    await run.consume([run.message("m1", event(1))]);
    run.clock.advance(60_000);
    await run.consume([run.message("m2", event(1))]);
    expect(memory.letters()).toEqual([
      { source: "alpha", eventId: event(1).id, recordedAt: "2026-11-27T12:00:00.000Z" },
    ]);
    expect(run.settled).toEqual([
      { id: "m1", did: "ack" },
      { id: "m2", did: "ack" },
    ]);
  });

  it("tells the same event id from two sources apart", async () => {
    const memory = createMemoryDeadLetters();
    const run = subscriber(memory);
    await run.consume([run.message("m1", event(1, "alpha")), run.message("m2", event(1, "beta"))]);
    expect(memory.letters().map((letter) => letter.source)).toEqual(["alpha", "beta"]);
  });

  it("is idempotent: any messages, in any number of copies, leave one record for each event and acknowledge every one", async () => {
    const copies = array(
      record({
        number: integer({ min: 1, max: 6 }),
        source: constantFrom("alpha", "beta"),
      }),
      { maxLength: 30 },
    );
    await assert(
      asyncProperty(copies, async (arrivals) => {
        const memory = createMemoryDeadLetters();
        const run = subscriber(memory);
        await run.consume(
          arrivals.map((arrival, index) =>
            run.message(`m${index}`, event(arrival.number, arrival.source)),
          ),
        );
        const distinct = new Set(arrivals.map(({ number, source }) => `${source} ${number}`));
        expect(memory.letters()).toHaveLength(distinct.size);
        expect(run.settled).toHaveLength(arrivals.length);
        expect(run.settled.every((entry) => entry.did === "ack")).toBe(true);
      }),
    );
  });
});

describe("the dead letter consumer, decision table over the recording", () => {
  it("logs a first record as a warning, so ops see an event the queue gave up on", async () => {
    const run = subscriber();
    await run.consume([run.message("m1", event(1), 4)]);
    expect(run.lines).toMatchObject([
      {
        level: "warn",
        line: {
          requestId: "m1",
          msg: "event dead-lettered, recorded",
          source: "alpha",
          eventId: event(1).id,
          type: "probe.changed",
          attempts: 4,
        },
      },
    ]);
  });

  it("logs a repeat as information", async () => {
    const run = subscriber();
    await run.consume([run.message("m1", event(1)), run.message("m2", event(1))]);
    expect(run.lines.map((entry) => [entry.level, entry.line["msg"]])).toEqual([
      ["warn", "event dead-lettered, recorded"],
      ["info", "dead letter already recorded, acknowledged"],
    ]);
  });

  it.each([
    ["null", null],
    ["a text", "not an event"],
    ["an object that is not an envelope", { hello: "world" }],
    ["an envelope without its source", { ...event(1), source: undefined }],
  ])(
    "acknowledges a body that is %s, records nothing, and logs it by the message id",
    async (_name, body) => {
      const memory = createMemoryDeadLetters();
      const run = subscriber(memory);
      await run.consume([run.message("m-odd", body)]);
      expect(memory.letters()).toEqual([]);
      expect(run.settled).toEqual([{ id: "m-odd", did: "ack" }]);
      expect(run.lines).toMatchObject([
        {
          level: "error",
          line: { requestId: "m-odd", msg: "dead letter is not an event, acknowledged" },
        },
      ]);
    },
  );

  it("names the fields that were wrong in an unreadable body and never what they held", async () => {
    const run = subscriber();
    await run.consume([
      run.message("m1", { ...event(1), source: undefined, data: { email: "ana@example.test" } }),
    ]);
    expect(JSON.stringify(run.lines)).toContain("source: invalid_type");
    expect(JSON.stringify(run.lines)).not.toContain("ana@example.test");
  });

  it("lists every field that was wrong in an unreadable body, one after the other", async () => {
    const run = subscriber();
    await run.consume([
      run.message("m1", { ...event(1), source: undefined, id: "not a ulid", type: "" }),
    ]);
    expect(run.lines[0]?.line).toMatchObject({
      reason: "source: invalid_type, id: invalid_format, type: too_small",
    });
  });

  it.each([
    [1, 30],
    [2, 60],
    [3, 120],
  ])(
    "retries a letter the store would not take, after delivery %i by %i seconds",
    async (attempts, seconds) => {
      const run = subscriber(failing(new Error("D1 is down")));
      await run.consume([run.message("m1", event(1), attempts)]);
      expect(run.settled).toEqual([{ id: "m1", did: `retry ${seconds}` }]);
      expect(run.lines).toMatchObject([
        {
          level: "error",
          line: {
            requestId: "m1",
            msg: "dead letter not recorded, will be retried",
            source: "alpha",
            eventId: event(1).id,
            reason: "Error: D1 is down",
          },
        },
      ]);
    },
  );

  it("names the error under a query error, which holds the values bound to its statement", async () => {
    const query = new Error("Failed query: insert into dead_letters\nparams: alpha,01JE", {
      cause: new Error("D1_ERROR: no such table: dead_letters"),
    });
    const run = subscriber(failing(query));
    await run.consume([run.message("m1", event(1))]);
    expect(JSON.stringify(run.lines)).toContain("Error: D1_ERROR: no such table: dead_letters");
    expect(JSON.stringify(run.lines)).not.toContain("Failed query");
    expect(JSON.stringify(run.lines)).not.toContain("params");
  });

  it("leaves the event's data out of everything it logs", async () => {
    const run = subscriber();
    await run.consume([
      run.message("m1", { ...event(1), data: { email: "ana@example.test", name: "Ana" } }),
    ]);
    expect(JSON.stringify(run.lines)).not.toContain("ana@example.test");
  });
});

describe("the dead letter consumer, a batch", () => {
  it("settles each message on its own: a letter the store refused leaves the others recorded and acknowledged", async () => {
    const memory = createMemoryDeadLetters();
    const run = subscriber({
      record: (letter) =>
        letter.eventId === event(2).id
          ? Promise.reject(new Error("D1 is down"))
          : memory.record(letter),
    });
    await run.consume([
      run.message("m1", event(1)),
      run.message("m2", event(2)),
      run.message("m3", event(3)),
    ]);
    expect(run.settled).toEqual([
      { id: "m1", did: "ack" },
      { id: "m2", did: "retry 30" },
      { id: "m3", did: "ack" },
    ]);
    expect(memory.letters().map((letter) => letter.eventId)).toEqual([event(1).id, event(3).id]);
  });

  it("takes one message at a time, never starting one before the one before has been recorded", async () => {
    const order: string[] = [];
    const memory = createMemoryDeadLetters();
    const run = subscriber({
      record: async (letter) => {
        order.push(`start ${letter.eventId}`);
        await Promise.resolve();
        await Promise.resolve();
        order.push(`end ${letter.eventId}`);
        return memory.record(letter);
      },
    });
    await run.consume([run.message("m1", event(1)), run.message("m2", event(2))]);
    expect(order).toEqual([
      `start ${event(1).id}`,
      `end ${event(1).id}`,
      `start ${event(2).id}`,
      `end ${event(2).id}`,
    ]);
  });

  it("logs a message the queue would not acknowledge, and carries on with the next", async () => {
    const run = subscriber();
    const refusing: QueueMessage = {
      ...run.message("m1", event(1)),
      ack: () => {
        throw new Error("ack refused");
      },
    };
    await run.consume([refusing, run.message("m2", event(2))]);
    expect(run.lines.map((entry) => entry.line["msg"])).toContain(
      "message not settled, the queue will deliver it again",
    );
    expect(run.settled).toEqual([{ id: "m2", did: "ack" }]);
  });

  it("settles nothing for an empty batch", async () => {
    const run = subscriber();
    await run.consume([]);
    expect(run.settled).toEqual([]);
    expect(run.lines).toEqual([]);
  });
});
