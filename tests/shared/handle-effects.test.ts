import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryEffects } from "../../src/core/adapters/memory/effects.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import type { EffectDraft } from "../../src/core/events/effects.ts";
import type { Inbox } from "../../src/core/events/inbox.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import { createHandle } from "../../src/core/http/handle.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";
import { readsOf } from "../support/reads.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const created = probeEvent({ number: 1, subject: 1, seq: 1, type: "probe.created" });

const welcome = (event: StoredEvent): readonly EffectDraft[] => [
  { effect: "welcome", target: "mail", body: { event: event.id } },
];

const circular = (): unknown => {
  const loop: { self?: unknown } = {};
  loop.self = loop;
  return loop;
};

const subscriber = (effects?: (event: StoredEvent) => readonly EffectDraft[]) => {
  const clock = createManualClock(start);
  const table = createMemoryEffects();
  const inbox = createMemoryInbox([probeProjection], table);
  return {
    clock,
    table,
    inbox,
    handle: createHandle({
      inbox,
      projections: [probeProjection],
      reads: readsOf([probeProjection]),
      clock,
      ids: createIds(clock, systemRandomBytes),
      ...(effects === undefined ? {} : { effects }),
    }),
  };
};

describe("handle, effects", () => {
  it("stores the effects an event asks for with its claim, due when it was handled", async () => {
    const { handle, table, clock } = subscriber(welcome);
    clock.advance(7000);
    expect(await handle(created)).toEqual({ kind: "applied" });
    expect(table.all()).toEqual([
      {
        source: "alpha",
        eventId: created.id,
        effect: "welcome",
        target: "mail",
        body: JSON.stringify({ event: created.id }),
        status: "pending",
        attempts: 0,
        nextAttemptAt: "2026-11-27T12:00:07.000Z",
        createdAt: "2026-11-27T12:00:07.000Z",
      },
    ]);
  });

  it("hands the callback the event it was given, as the subscriber reads it", async () => {
    const seen: StoredEvent[] = [];
    const { handle } = subscriber((event) => {
      seen.push(event);
      return [];
    });
    await handle(created);
    expect(seen).toEqual([created]);
  });

  it("stores the effects of an event once, however often it is delivered", async () => {
    const { handle, table } = subscriber(welcome);
    await handle(created);
    expect(await handle(created)).toEqual({ kind: "duplicate" });
    expect(table.all()).toHaveLength(1);
  });

  it("stores none when the callback asks for none, or there is no callback", async () => {
    const asking = subscriber(() => []);
    const none = subscriber();
    expect(await asking.handle(created)).toEqual({ kind: "applied" });
    expect(await none.handle(created)).toEqual({ kind: "applied" });
    expect(asking.table.all()).toEqual([]);
    expect(none.table.all()).toEqual([]);
  });

  it("hands the inbox no effects when there is no callback", async () => {
    const clock = createManualClock(start);
    const seen: (readonly EffectDraft[] | undefined)[] = [];
    const recording: Inbox = {
      apply: (_claim, _write, drafts) => {
        seen.push(drafts);
        return Promise.resolve("applied");
      },
    };
    const handle = createHandle({
      inbox: recording,
      projections: [probeProjection],
      reads: readsOf([probeProjection]),
      clock,
      ids: createIds(clock, systemRandomBytes),
    });
    await handle(created);
    expect(seen).toEqual([[]]);
  });

  it("asks for effects only of an event it applies, not of one it ignores or finds poison", async () => {
    const asked: string[] = [];
    const { handle, table, inbox } = subscriber((event) => {
      asked.push(event.id);
      return welcome(event);
    });
    await handle({ ...created, type: "other.thing.happened" });
    await handle({ ...created, subject: { ...created.subject, type: "invoice" } });
    await handle({ ...created, data: { name: 5, email: null, score: "high" } });
    await handle("not an event");
    expect(asked).toEqual([]);
    expect(table.all()).toEqual([]);
    expect(inbox.claimed()).toBe(0);
  });

  it("answers poison, and claims and stores nothing, when the callback throws", async () => {
    const secret = "ana@example.test";
    const { handle, table, inbox } = subscriber(() => {
      throw new Error(`cannot make it for ${secret}`);
    });
    const outcome = await handle(created);
    expect(outcome).toEqual({
      kind: "poison",
      reason: "The effects of probe.created could not be made.",
    });
    expect(JSON.stringify(outcome)).not.toContain(secret);
    expect(table.all()).toEqual([]);
    expect(inbox.claimed()).toBe(0);
  });

  it.each([
    ["a body of undefined", undefined],
    ["a body with a bigint", { count: 1n }],
    ["a body that refers to itself", circular()],
  ])("answers poison, and claims and stores nothing, for %s", async (_name, body) => {
    const { handle, table, inbox } = subscriber(() => [
      { effect: "welcome", target: "mail", body: "fine" },
      { effect: "broken", target: "mail", body },
    ]);
    expect(await handle(created)).toEqual({
      kind: "poison",
      reason: "The effects of probe.created could not be made.",
    });
    expect(table.all()).toEqual([]);
    expect(inbox.claimed()).toBe(0);
  });

  it("applies the event when it is delivered again after a poison answer for the same event, once the callback works", async () => {
    let working = false;
    const { handle, table } = subscriber((event) => {
      if (!working) {
        throw new Error("not yet");
      }
      return welcome(event);
    });
    expect((await handle(created)).kind).toBe("poison");
    working = true;
    expect(await handle(created)).toEqual({ kind: "applied" });
    expect(table.all()).toHaveLength(1);
  });

  it("answers retryable and stores nothing when the store fails, so the effects come with the retry", async () => {
    const clock = createManualClock(start);
    const table = createMemoryEffects();
    const memory = createMemoryInbox([probeProjection], table);
    let down = true;
    const handle = createHandle({
      inbox: {
        apply: (claim, write, drafts) =>
          down ? Promise.reject(new Error("D1 is down")) : memory.apply(claim, write, drafts),
      },
      projections: [probeProjection],
      reads: readsOf([probeProjection]),
      clock,
      ids: createIds(clock, systemRandomBytes),
      effects: welcome,
    });
    expect((await handle(created)).kind).toBe("retryable");
    expect(table.all()).toEqual([]);
    down = false;
    expect(await handle(created)).toEqual({ kind: "applied" });
    expect(table.all()).toHaveLength(1);
  });
});
