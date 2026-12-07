import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import type { Claim, Inbox } from "../../src/core/events/inbox.ts";
import { createHandle, type Outcome } from "../../src/core/http/handle.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";
import { readsOf } from "../support/reads.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const subscriber = () => {
  const clock = createManualClock(start);
  const inbox = createMemoryInbox([probeProjection]);
  return {
    inbox,
    clock,
    handle: createHandle({
      inbox,
      projections: [probeProjection],
      reads: readsOf([probeProjection]),
      clock,
      ids: createIds(clock, systemRandomBytes),
    }),
  };
};

const created = probeEvent({ number: 1, subject: 1, seq: 1, type: "probe.created" });

describe("handle, decision table over what the body is", () => {
  const cases: readonly (readonly [string, unknown, Outcome["kind"]])[] = [
    ["an event of a type it reads, not claimed yet", created, "applied"],
    ["a null body", null, "ignored"],
    ["a text body", "not an event", "ignored"],
    ["a number body", 5, "ignored"],
    ["an object that is not an envelope", { hello: "world" }, "ignored"],
    ["an envelope without its source", { ...created, source: undefined }, "ignored"],
    [
      "an envelope with a seq of 0",
      { ...created, subject: { ...created.subject, seq: 0 } },
      "ignored",
    ],
    [
      "an envelope of a type the subscriber does not read",
      { ...created, type: "other.thing.happened" },
      "ignored",
    ],
    [
      "an envelope of a type it reads about the wrong kind of subject",
      { ...created, subject: { ...created.subject, type: "invoice" } },
      "poison",
    ],
    [
      "an envelope whose data the projection cannot read",
      { ...created, data: { name: 5, email: null, score: "high" } },
      "poison",
    ],
    ["an envelope whose data is not an object", { ...created, data: "nothing" }, "poison"],
  ];

  it.each(cases)("%s is %s", async (_name, body, kind) => {
    const { handle } = subscriber();
    expect((await handle(body)).kind).toBe(kind);
  });

  it("answers duplicate for an event it has applied, and applies the first only", async () => {
    const { handle, inbox } = subscriber();
    expect(await handle(created)).toEqual({ kind: "applied" });
    expect(await handle(created)).toEqual({ kind: "duplicate" });
    expect(inbox.rows("probe")).toHaveLength(1);
  });

  it("says why in each outcome that has no effect, and names no value out of the event", async () => {
    const { handle } = subscriber();
    const secret = "ana@example.test";
    const bodies: readonly unknown[] = [
      { ...created, source: undefined, data: { email: secret } },
      { ...created, type: "other.thing.happened", data: { email: secret } },
      { ...created, subject: { ...created.subject, type: "invoice" }, data: { email: secret } },
      { ...created, data: { name: 5, email: secret, score: "high" } },
    ];
    const outcomes = await Promise.all(bodies.map((body) => handle(body)));
    expect(outcomes.map((outcome) => outcome.kind)).toEqual([
      "ignored",
      "ignored",
      "poison",
      "poison",
    ]);
    for (const outcome of outcomes) {
      expect("reason" in outcome && outcome.reason.length > 0).toBe(true);
      expect(JSON.stringify(outcome)).not.toContain(secret);
    }
  });

  it("lists each field of a body that is not an event, with the rule it broke, and no value", async () => {
    const { handle } = subscriber();
    const outcome = await handle({
      ...created,
      source: "",
      subject: { ...created.subject, seq: 0 },
    });
    expect(outcome).toEqual({
      kind: "ignored",
      reason: "Not an event: source: too_small, subject.seq: too_small.",
    });
  });
});

describe("handle, what it writes", () => {
  it("writes the projection row of the subject at the event's seq", async () => {
    const { handle, inbox } = subscriber();
    await handle(
      probeEvent({
        number: 1,
        subject: 1,
        seq: 4,
        data: { name: "Ana", email: "a@x.test", score: 3 },
      }),
    );
    expect(inbox.rows("probe")).toEqual([
      {
        id: created.subject.id,
        seq: 4,
        deleted: false,
        fields: { name: "Ana", email: "a@x.test", score: 3 },
      },
    ]);
  });

  it("keeps the newer state when an older event of the subject arrives after it", async () => {
    const { handle, inbox } = subscriber();
    await handle(probeEvent({ number: 2, subject: 1, seq: 2 }));
    expect(await handle(probeEvent({ number: 1, subject: 1, seq: 1 }))).toEqual({
      kind: "applied",
    });
    expect(inbox.rows("probe").map((row) => row.seq)).toEqual([2]);
  });

  it("writes a tombstone for a deletion, with the personal fields empty and the others kept", async () => {
    const { handle, inbox } = subscriber();
    await handle(
      probeEvent({
        number: 3,
        subject: 1,
        seq: 3,
        data: { name: "Ana", email: "a@x.test", score: 3, deleted: true },
      }),
    );
    expect(inbox.rows("probe")).toEqual([
      {
        id: created.subject.id,
        seq: 3,
        deleted: true,
        fields: { name: null, email: null, score: 3 },
      },
    ]);
  });

  it("writes a tombstone for a deletion whose data it cannot read, so the subject is still deleted", async () => {
    const { handle, inbox } = subscriber();
    expect(
      await handle(probeEvent({ number: 3, subject: 1, seq: 3, data: { deleted: true } })),
    ).toEqual({
      kind: "applied",
    });
    expect(inbox.rows("probe")).toEqual([
      {
        id: created.subject.id,
        seq: 3,
        deleted: true,
        fields: { name: null, email: null, score: null },
      },
    ]);
  });

  it("does not bring a deleted subject back when its creation arrives late", async () => {
    const { handle, inbox } = subscriber();
    await handle(probeEvent({ number: 2, subject: 1, seq: 2, data: { deleted: true } }));
    await handle(probeEvent({ number: 1, subject: 1, seq: 1, type: "probe.created" }));
    expect(inbox.rows("probe")).toEqual([
      {
        id: created.subject.id,
        seq: 2,
        deleted: true,
        fields: { name: null, email: null, score: null },
      },
    ]);
  });

  it("tells the same event id from two sources apart", async () => {
    const { handle, inbox } = subscriber();
    expect(await handle(probeEvent({ number: 1, subject: 1, seq: 1, source: "alpha" }))).toEqual({
      kind: "applied",
    });
    expect(await handle(probeEvent({ number: 1, subject: 2, seq: 1, source: "beta" }))).toEqual({
      kind: "applied",
    });
    expect(inbox.claimed()).toBe(2);
    expect(inbox.rows("probe")).toHaveLength(2);
  });
});

describe("handle, what it claims with", () => {
  it("claims by source and event id, with a new attempt for each handling and the time it was handled", async () => {
    const clock = createManualClock(start);
    const claims: Claim[] = [];
    const recording: Inbox = {
      apply: (claim) => {
        claims.push(claim);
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
    clock.advance(5000);
    await handle(created);
    expect(
      claims.map(({ source, eventId, claimedAt }) => ({ source, eventId, claimedAt })),
    ).toEqual([
      { source: "alpha", eventId: created.id, claimedAt: "2026-11-27T12:00:00.000Z" },
      { source: "alpha", eventId: created.id, claimedAt: "2026-11-27T12:00:05.000Z" },
    ]);
    expect(new Set(claims.map((claim) => claim.attempt)).size).toBe(2);
  });
});

const failing = (error: Error): Inbox => ({ apply: () => Promise.reject(error) });

const handleWith = (inbox: Inbox) => {
  const clock = createManualClock(start);
  return createHandle({
    inbox,
    projections: [probeProjection],
    reads: readsOf([probeProjection]),
    clock,
    ids: createIds(clock, systemRandomBytes),
  });
};

describe("handle, when the store throws", () => {
  it("answers retryable and does not throw", async () => {
    const outcome = await handleWith(failing(new Error("D1 is down")))(created);
    expect(outcome).toEqual({ kind: "retryable", reason: "Error: D1 is down" });
  });

  it("names the error under a query error, which holds the values bound to its statement", async () => {
    const query = new Error("Failed query: insert into probe\nparams: ana@example.test,Ana", {
      cause: new Error("D1_ERROR: no such table: probe"),
    });
    const outcome = await handleWith(failing(query))(created);
    expect(outcome).toEqual({ kind: "retryable", reason: "Error: D1_ERROR: no such table: probe" });
  });

  it("says only that it was not an error when what was thrown is not one, and not what it was", async () => {
    const outcome = await handleWith(failing({ name: "Odd", message: "ana@example.test" }))(
      created,
    );
    expect(outcome).toEqual({
      kind: "retryable",
      reason: "Something that is not an Error was thrown.",
    });
  });

  it("answers applied when the event is sent again and the store has recovered", async () => {
    const memory = createMemoryInbox([probeProjection]);
    let down = true;
    const handle = handleWith({
      apply: (claim, write) =>
        down ? Promise.reject(new Error("D1 is down")) : memory.apply(claim, write),
    });
    expect((await handle(created)).kind).toBe("retryable");
    down = false;
    expect(await handle(created)).toEqual({ kind: "applied" });
    expect(await handle(created)).toEqual({ kind: "duplicate" });
  });
});

describe("createHandle", () => {
  it("refuses two projections that read one event type, where the Worker starts", () => {
    const clock = createManualClock(start);
    expect(() =>
      createHandle({
        inbox: createMemoryInbox([probeProjection]),
        projections: [probeProjection, { ...probeProjection, table: "twin" }],
        reads: readsOf([probeProjection]),
        clock,
        ids: createIds(clock, systemRandomBytes),
      }),
    ).toThrow("Event type probe.created is read by two projections.");
  });
});

/** A subscriber that reads `probe.created` at v2 and `probe.changed` at v1. */
const readingTwo = () => {
  const clock = createManualClock(start);
  const inbox = createMemoryInbox([probeProjection]);
  const handle = createHandle({
    inbox,
    projections: [probeProjection],
    reads: [
      { type: "probe.created", version: 2 },
      { type: "probe.changed", version: 1 },
    ],
    clock,
    ids: createIds(clock, systemRandomBytes),
  });
  return { inbox, handle };
};

/** The event of `type` as a copy at `version`. */
const at = (type: string, version: number, number = 1) => ({
  ...probeEvent({ number, subject: 1, seq: 1, type }),
  version,
});

describe("handle, decision table over the type and version a subscriber reads", () => {
  const cases: readonly (readonly [string, ReturnType<typeof at>, "applied" | "ignored"])[] = [
    ["a type it reads, at the version it reads", at("probe.created", 2), "applied"],
    ["the same type at the version it does not read", at("probe.created", 1), "ignored"],
    ["the same type at a version nobody serves yet", at("probe.created", 3), "ignored"],
    ["another type it reads, at the version it reads", at("probe.changed", 1), "applied"],
    ["that type at the version it does not read", at("probe.changed", 2), "ignored"],
    ["a type it does not read at all, at version 1", at("other.thing.happened", 1), "ignored"],
  ];

  it.each(cases)("%s is %s", async (_name, body, kind) => {
    const { handle } = readingTwo();
    expect((await handle(body)).kind).toBe(kind);
  });

  it.each(cases.filter(([, , kind]) => kind === "ignored"))(
    "%s claims nothing and writes nothing",
    async (_name, body) => {
      const { handle, inbox } = readingTwo();
      await handle(body);
      expect(inbox.claimed()).toBe(0);
      expect(inbox.rows("probe")).toEqual([]);
    },
  );

  it("says it does not read a type no projection of it covers, with no version in the sentence", async () => {
    const { handle } = readingTwo();
    expect(await handle(at("other.thing.happened", 1))).toEqual({
      kind: "ignored",
      reason: "The subscriber does not read other.thing.happened.",
    });
  });

  it("says which version it did not read, and names no value out of the event", async () => {
    const { handle } = readingTwo();
    const outcome = await handle({
      ...at("probe.created", 1),
      data: { email: "ana@example.test" },
    });
    expect(outcome).toEqual({
      kind: "ignored",
      reason: "The subscriber does not read probe.created at v1.",
    });
  });

  it("applies the copy it reads when the other copy of the event came first, because that one claimed nothing", async () => {
    const { handle, inbox } = readingTwo();
    expect((await handle(at("probe.created", 1))).kind).toBe("ignored");
    expect(await handle(at("probe.created", 2))).toEqual({ kind: "applied" });
    expect(inbox.claimed()).toBe(1);
    expect(inbox.rows("probe")).toHaveLength(1);
  });

  it("keeps the claim on the source and the event id, so the copy it reads is applied once and the other is never counted", async () => {
    const { handle, inbox } = readingTwo();
    expect(await handle(at("probe.created", 2))).toEqual({ kind: "applied" });
    expect((await handle(at("probe.created", 1))).kind).toBe("ignored");
    expect(await handle(at("probe.created", 2))).toEqual({ kind: "duplicate" });
    expect(inbox.claimed()).toBe(1);
  });
});
