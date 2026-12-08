import { describe, expect, it, vi } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import {
  createMemoryEffects,
  type MemoryEffectRow,
} from "../../src/core/adapters/memory/effects.ts";
import {
  createHttpEffectSender,
  createMemoryEffectTarget,
  type EffectBinding,
} from "../../src/core/adapters/workers/effect-sender.ts";
import { backoffSeconds } from "../../src/core/events/backoff.ts";
import {
  createEffectRelay,
  createEffectRelayJob,
  type EffectRelaySummary,
  effectRelayCron,
} from "../../src/core/events/effect-relay.ts";
import {
  type EffectKey,
  type EffectSender,
  type EffectStore,
  effectAttempts,
  effectRelayLimit,
  effectsPerTarget,
  idempotencyKey,
} from "../../src/core/events/effects.ts";
import { secondsAfter } from "../../src/core/jobs/clock.ts";
import { runDueJobs } from "../../src/core/jobs/scheduled.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { collectLines } from "../support/lines.ts";
import { wiredOf } from "../support/wired.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const runId = "01JZ0000000000000000000001";

const eventId = (position: number): string =>
  UlidSchema.parse(`01JE${position.toString().padStart(22, "0")}`);

const keyOf = (position: number, effect = "welcome"): EffectKey => ({
  source: "alpha",
  eventId: eventId(position),
  effect,
});

const rowFor = (
  position: number,
  overrides: Partial<MemoryEffectRow> = {},
  effect = "welcome",
): MemoryEffectRow => ({
  ...keyOf(position, effect),
  target: "mail",
  body: JSON.stringify({ position }),
  status: "pending",
  attempts: 0,
  nextAttemptAt: start,
  createdAt: start,
  ...overrides,
});

const nothing: EffectRelaySummary = { sent: 0, failed: 0, dead: 0, unreadable: 0, unrecorded: 0 };

/** The store with some of its calls replaced, each given the store it replaces them in. */
const replacing =
  (changes: (store: EffectStore) => Partial<EffectStore>) =>
  (store: EffectStore): EffectStore => ({ ...store, ...changes(store) });

const build = (
  rows: readonly MemoryEffectRow[],
  sender: EffectSender,
  over: (effects: EffectStore) => EffectStore = (effects) => effects,
) => {
  const clock = createManualClock(start);
  const effects = createMemoryEffects();
  for (const row of rows) {
    effects.plant(row);
  }
  const lines = collectLines();
  const log = createLogger(lines.sink, runId);
  const relay = createEffectRelay({ effects: over(effects), sender, clock });
  return { clock, effects, lines, log, run: () => relay(log) };
};

/** A sender that answers as `answer` says for each call, and keeps the calls it was given. */
const recording = (
  answer: (target: string, key: EffectKey) => "sent" | "failed" = () => "sent",
) => {
  const calls: { target: string; key: string; body: unknown }[] = [];
  const sender: EffectSender = (target, key, body) => {
    calls.push({ target, key: idempotencyKey(key), body });
    return Promise.resolve(answer(target, key));
  };
  return { calls, sender };
};

const statusOf = (effects: ReturnType<typeof createMemoryEffects>, key: EffectKey): string =>
  effects.all().find((row) => row.eventId === key.eventId && row.effect === key.effect)?.status ??
  "none";

const rowsOf = (effects: ReturnType<typeof createMemoryEffects>) =>
  effects.all().map((row) => ({
    event: Number(row.eventId.slice(-3)),
    effect: row.effect,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
  }));

/** A sender whose one target, `mail`, answers every send with `status`. */
const answeredWith = (status: number): EffectSender =>
  createHttpEffectSender({
    mail: { url: "https://mail.example/", binding: { fetch: () => Promise.resolve({ status }) } },
  });

/** A promise a test settles itself, to hold a send open until it chooses. */
const gate = () => {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { closed, release };
};

/** A database call that fails. */
const databaseDown = () => Promise.reject(new Error("the database is down"));

/** The job over a relay that reads `effects` and sends through `sender`. */
const jobOver = (effects: EffectStore, sender: EffectSender) =>
  createEffectRelayJob(createEffectRelay({ effects, sender, clock: createManualClock(start) }));

describe("the effect relay", () => {
  describe("what one send decides", () => {
    const refused: EffectBinding = { fetch: () => Promise.reject(new TypeError("fetch failed")) };

    const kinds: readonly (readonly [string, EffectSender, boolean])[] = [
      ["a 2xx", answeredWith(200), true],
      ["a 500", answeredWith(500), false],
      [
        "a request that throws",
        createHttpEffectSender({ mail: { url: "https://mail.example/", binding: refused } }),
        false,
      ],
      [
        "a send that times out",
        createHttpEffectSender(
          {
            mail: {
              url: "https://mail.example/",
              binding: {
                fetch: (_to, init) =>
                  init.signal.aborted
                    ? Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))
                    : Promise.resolve({ status: 200 }),
              },
            },
          },
          { timeout: () => AbortSignal.abort() },
        ),
        false,
      ],
      ["a target the sender does not know", createHttpEffectSender({}), false],
      [
        "a sender that throws",
        () => {
          throw new Error("the sender broke");
        },
        false,
      ],
      ["a sender that answers failed", () => Promise.resolve("failed"), false],
    ];

    const decisions = kinds.flatMap(([label, sender, took]) =>
      [0, effectAttempts - 2, effectAttempts - 1].map(
        (attempts) => [label, sender, took, attempts] as const,
      ),
    );

    it.each(decisions)(
      "%s, with %i failed attempts before it",
      async (_label, sender, took, attempts) => {
        const { run, effects } = build([rowFor(1, { attempts })], sender);

        const summary = await run();

        const [row] = effects.all();
        if (took) {
          expect(summary).toEqual({ ...nothing, sent: 1 });
          expect(row).toMatchObject({ status: "sent", attempts, nextAttemptAt: start });
          return;
        }
        const dead = attempts + 1 >= effectAttempts;
        expect(summary).toEqual({ ...nothing, [dead ? "dead" : "failed"]: 1 });
        expect(row).toMatchObject({
          status: dead ? "dead" : "pending",
          attempts: attempts + 1,
          nextAttemptAt: secondsAfter(start, backoffSeconds(attempts)),
        });
      },
    );

    it("holds the effect back 30 s after its first failure, then 60 s, 120 s, and never over an hour", () => {
      expect([0, 1, 2, 7, 8, 28, 29].map((attempts) => backoffSeconds(attempts))).toEqual([
        30, 60, 120, 3600, 3600, 3600, 3600,
      ]);
    });

    it("is dead when the failure is the thirtieth, and not before", () => {
      expect(effectAttempts).toBe(30);
    });
  });

  it("answers nothing, and logs nothing, when no effect is due", async () => {
    const { run, lines } = build(
      [
        rowFor(1, { nextAttemptAt: secondsAfter(start, 1) }),
        rowFor(2, { status: "sent" }),
        rowFor(3, { status: "dead" }),
      ],
      recording().sender,
    );

    expect(await run()).toEqual(nothing);
    expect(lines.entries).toEqual([]);
  });

  it("sends an effect once it is due, and not before", async () => {
    const { run, clock, effects } = build(
      [rowFor(1, { nextAttemptAt: secondsAfter(start, 5) })],
      recording().sender,
    );

    expect(await run()).toEqual(nothing);
    clock.advance(4999);
    expect(await run()).toEqual(nothing);
    clock.advance(1);
    expect(await run()).toEqual({ ...nothing, sent: 1 });
    expect(statusOf(effects, keyOf(1))).toBe("sent");
  });

  it("sends the key, the target and the body of each effect, and the same key every time", async () => {
    const { sender, calls } = recording((_target, key) =>
      key.eventId === eventId(1) ? "failed" : "sent",
    );
    const { run, clock } = build(
      [rowFor(1, { body: '{"to":"ana"}' }), rowFor(2, { target: "audit", body: '"hello"' }, "log")],
      sender,
    );

    await run();
    clock.advance(30_000);
    await run();

    expect(calls).toEqual([
      { target: "mail", key: `alpha:${eventId(1)}:welcome`, body: { to: "ana" } },
      { target: "audit", key: `alpha:${eventId(2)}:log`, body: "hello" },
      { target: "mail", key: `alpha:${eventId(1)}:welcome`, body: { to: "ana" } },
    ]);
  });

  it("sends the effects of one target in the order they are due, then by key", async () => {
    const { sender, calls } = recording();
    const { run } = build(
      [
        rowFor(3, { nextAttemptAt: start }),
        rowFor(1, { nextAttemptAt: secondsAfter(start, -10) }),
        rowFor(2, { nextAttemptAt: start }),
        rowFor(2, { nextAttemptAt: start }, "audit"),
      ],
      sender,
    );

    await run();

    expect(calls.map((call) => call.key)).toEqual([
      `alpha:${eventId(1)}:welcome`,
      `alpha:${eventId(2)}:audit`,
      `alpha:${eventId(2)}:welcome`,
      `alpha:${eventId(3)}:welcome`,
    ]);
  });

  describe("a target that fails", () => {
    it("stops that target's run at the first failure and leaves the effects behind it untouched", async () => {
      const { sender, calls } = recording((_target, key) =>
        key.eventId === eventId(2) ? "failed" : "sent",
      );
      const { run, effects } = build([rowFor(1), rowFor(2), rowFor(3), rowFor(4)], sender);

      expect(await run()).toEqual({ ...nothing, sent: 1, failed: 1 });

      expect(calls).toHaveLength(2);
      expect(rowsOf(effects)).toEqual([
        { event: 1, effect: "welcome", status: "sent", attempts: 0, nextAttemptAt: start },
        {
          event: 2,
          effect: "welcome",
          status: "pending",
          attempts: 1,
          nextAttemptAt: secondsAfter(start, 30),
        },
        { event: 3, effect: "welcome", status: "pending", attempts: 0, nextAttemptAt: start },
        { event: 4, effect: "welcome", status: "pending", attempts: 0, nextAttemptAt: start },
      ]);
    });

    it("sends the effects behind it at the next run that finds them due", async () => {
      const down = { value: true };
      const { sender, calls } = recording((_target, key) =>
        down.value && key.eventId === eventId(1) ? "failed" : "sent",
      );
      const { run, clock, effects } = build([rowFor(1), rowFor(2)], sender);

      await run();
      expect(calls).toHaveLength(1);
      down.value = false;
      clock.advance(30_000);
      expect(await run()).toEqual({ ...nothing, sent: 2 });
      expect(statusOf(effects, keyOf(2))).toBe("sent");
    });

    it("neither delays nor repeats another target, whichever is first", async () => {
      const { sender, calls } = recording((target) => (target === "mail" ? "failed" : "sent"));
      const { run, clock, effects } = build(
        [
          rowFor(1, {}, "welcome"),
          rowFor(2, { target: "audit" }, "log"),
          rowFor(3, {}, "reminder"),
          rowFor(4, { target: "audit" }, "log"),
        ],
        sender,
      );

      expect(await run()).toEqual({ ...nothing, sent: 2, failed: 1 });
      clock.advance(30_000);
      expect(await run()).toEqual({ ...nothing, failed: 1 });

      expect(calls.filter((call) => call.target === "audit")).toHaveLength(2);
      expect(statusOf(effects, keyOf(2, "log"))).toBe("sent");
      expect(statusOf(effects, keyOf(4, "log"))).toBe("sent");
    });

    it("runs the targets at once, so a slow one does not hold back another", async () => {
      const slow = gate();
      const sender: EffectSender = async (target) => {
        if (target === "slow") {
          await slow.closed;
        }
        return "sent";
      };
      const { run, effects } = build(
        [rowFor(1, { target: "slow" }), rowFor(2, { target: "fast" })],
        sender,
      );

      const running = run();
      await vi.waitFor(() => {
        expect(statusOf(effects, keyOf(2))).toBe("sent");
      });
      expect(statusOf(effects, keyOf(1))).toBe("pending");
      slow.release();

      expect(await running).toEqual({ ...nothing, sent: 2 });
      expect(statusOf(effects, keyOf(1))).toBe("sent");
    });

    it("takes the time of a failure from the start of the run, whatever the send took", async () => {
      const slowClock = { advance: (_milliseconds: number) => undefined };
      const { run, clock, effects } = build([rowFor(1)], () => {
        slowClock.advance(60_000);
        return Promise.resolve("failed");
      });
      slowClock.advance = (milliseconds) => {
        clock.advance(milliseconds);
      };

      await run();

      expect(effects.all()[0]?.nextAttemptAt).toBe(secondsAfter(start, 30));
    });
  });

  describe("the limits of a run", () => {
    it("takes at most effectsPerTarget effects of one target, and the rest at the next run", async () => {
      const { sender, calls } = recording();
      const { run } = build(
        Array.from({ length: effectsPerTarget + 5 }, (_, index) => rowFor(index + 1)),
        sender,
      );

      expect(await run()).toEqual({ ...nothing, sent: effectsPerTarget });
      expect(calls).toHaveLength(effectsPerTarget);
      expect(await run()).toEqual({ ...nothing, sent: 5 });
    });

    it("takes at most effectRelayLimit effects over all targets, and the rest at the next run", async () => {
      const targets = effectRelayLimit / effectsPerTarget + 1;
      const rows = Array.from({ length: targets * effectsPerTarget }, (_, index) =>
        rowFor(index + 1, { target: `target-${index % targets}` }),
      );
      const { run } = build(rows, recording().sender);

      expect(await run()).toEqual({ ...nothing, sent: effectRelayLimit });
      expect(await run()).toEqual({
        ...nothing,
        sent: targets * effectsPerTarget - effectRelayLimit,
      });
    });

    it("keeps the backlog of one target from taking the places of another", async () => {
      const { sender, calls } = recording();
      const { run } = build(
        [
          ...Array.from({ length: 30 }, (_, index) =>
            rowFor(index + 1, { nextAttemptAt: secondsAfter(start, -100) }),
          ),
          rowFor(100, { target: "audit" }, "log"),
        ],
        sender,
      );

      await run();

      expect(calls.filter((call) => call.target === "audit")).toHaveLength(1);
      expect(calls.filter((call) => call.target === "mail")).toHaveLength(effectsPerTarget);
    });

    it("has the numbers the design names", () => {
      expect([effectRelayLimit, effectsPerTarget]).toEqual([50, 10]);
    });
  });

  describe("rows it cannot read", () => {
    const planted = [
      rowFor(1, { status: "weird", body: '{"secret":"BODY-ONE"}' }, "welcome"),
      rowFor(2, { body: "{not json SECRET-TWO" }, "welcome"),
      rowFor(3),
    ];

    it("logs each as an error with its key and the problem, counts it, and never sends it", async () => {
      const { sender, calls } = recording();
      const { run, lines } = build(planted, sender);

      expect(await run()).toEqual({ ...nothing, sent: 1, unreadable: 2 });

      expect(calls.map((call) => call.key)).toEqual([`alpha:${eventId(3)}:welcome`]);
      const errors = lines.entries.filter((entry) => entry.level === "error");
      expect(errors.map((entry) => entry.fields.msg)).toEqual([
        "effect row cannot be read, skipped",
        "effect row cannot be read, skipped",
      ]);
      expect(errors.map((entry) => entry.fields["eventId"])).toEqual([eventId(1), eventId(2)]);
      expect(errors.map((entry) => entry.fields["problem"])).toEqual([
        expect.stringContaining("status"),
        expect.stringContaining("body"),
      ]);
    });

    it("leaves the rows as they were, and holds the values of the body out of the log", async () => {
      const { run, lines, effects } = build(planted, recording().sender);
      const before = effects.all().slice(0, 2);

      await run();

      expect(effects.all().slice(0, 2)).toEqual(before);
      const text = lines.entries.map((entry) => JSON.stringify(entry.fields)).join("\n");
      expect(text).not.toContain("BODY-ONE");
      expect(text).not.toContain("SECRET-TWO");
    });
  });

  describe("what it logs", () => {
    it("logs a send that failed as a warning, with the key, the target and how many attempts failed", async () => {
      const { run, lines } = build([rowFor(1, { attempts: 2 })], recording(() => "failed").sender);

      await run();

      expect(
        lines.entries.find((entry) => entry.fields.msg === "effect send failed"),
      ).toMatchObject({
        level: "warn",
        fields: {
          source: "alpha",
          eventId: eventId(1),
          effect: "welcome",
          target: "mail",
          attempts: 3,
        },
      });
    });

    it("logs an effect that is dead as an error", async () => {
      const { run, lines } = build(
        [rowFor(1, { attempts: effectAttempts - 1 })],
        recording(() => "failed").sender,
      );

      await run();

      expect(
        lines.entries.find(
          (entry) => entry.fields.msg === "effect failed for the last time, it is dead",
        ),
      ).toMatchObject({
        level: "error",
        fields: {
          eventId: eventId(1),
          effect: "welcome",
          target: "mail",
          attempts: effectAttempts,
        },
      });
    });

    it("logs a sender that throws as a warning, with the error", async () => {
      const { run, lines } = build([rowFor(1)], () => {
        throw new Error("the sender broke");
      });

      await run();

      expect(
        lines.entries.find((entry) => entry.fields.msg === "effect sender threw"),
      ).toMatchObject({
        level: "warn",
        fields: { eventId: eventId(1), error: "Error: the sender broke" },
      });
    });

    it("logs how a run ended when it had anything to do, and the body of no effect", async () => {
      const { run, lines } = build(
        [rowFor(1, { body: '{"card":"4242-SECRET"}' }), rowFor(2, { status: "weird" })],
        recording().sender,
      );

      await run();

      const finished = lines.entries.filter(
        (entry) => entry.fields.msg === "effect relay finished",
      );
      expect(finished).toMatchObject([
        { level: "info", fields: { ...nothing, sent: 1, unreadable: 1, requestId: runId } },
      ]);
      expect(finished).toHaveLength(1);
      expect(lines.entries.map((entry) => JSON.stringify(entry.fields)).join("\n")).not.toContain(
        "SECRET",
      );
    });
  });

  describe("a database that fails around a send", () => {
    it("counts a send it could not record, logs it, goes on with the next effect, and sends it again next run", async () => {
      let broken = true;
      const target = createMemoryEffectTarget();
      const sender = createHttpEffectSender({
        mail: { url: "https://mail.example/", binding: target.binding },
      });
      const { run, effects, lines } = build(
        [rowFor(1), rowFor(2)],
        sender,
        replacing((store) => ({
          markSent: (key) =>
            broken && key.eventId === eventId(1) ? databaseDown() : store.markSent(key),
        })),
      );

      expect(await run()).toEqual({ ...nothing, sent: 1, unrecorded: 1 });
      expect(statusOf(effects, keyOf(1))).toBe("pending");
      expect(statusOf(effects, keyOf(2))).toBe("sent");
      expect(
        lines.entries.find(
          (entry) => entry.fields.msg === "effect sent but not recorded, it will be sent again",
        ),
      ).toMatchObject({
        level: "error",
        fields: { eventId: eventId(1), error: "Error: the database is down" },
      });

      broken = false;
      expect(await run()).toEqual({ ...nothing, sent: 1 });
      expect(statusOf(effects, keyOf(1))).toBe("sent");
      expect(target.received()).toEqual([
        `alpha:${eventId(1)}:welcome`,
        `alpha:${eventId(2)}:welcome`,
        `alpha:${eventId(1)}:welcome`,
      ]);
      expect(target.acted()).toHaveLength(2);
    });

    it("counts a failure it could not record, stops that target, and goes on with the others", async () => {
      const { sender, calls } = recording((target) => (target === "mail" ? "failed" : "sent"));
      const { run, effects, lines } = build(
        [rowFor(1), rowFor(2), rowFor(3, { target: "audit" }, "log")],
        sender,
        replacing(() => ({ recordFailure: databaseDown })),
      );

      expect(await run()).toEqual({ ...nothing, sent: 1, unrecorded: 1 });

      expect(calls.filter((call) => call.target === "mail")).toHaveLength(1);
      expect(statusOf(effects, keyOf(3, "log"))).toBe("sent");
      expect(rowsOf(effects)[0]).toMatchObject({ status: "pending", attempts: 0 });
      expect(
        lines.entries.find((entry) => entry.fields.msg === "effect failure not recorded"),
      ).toMatchObject({
        level: "error",
        fields: { eventId: eventId(1), error: "Error: the database is down" },
      });
    });

    it("does not let a target whose send could not be recorded hold back another", async () => {
      const { run, effects } = build(
        [rowFor(1), rowFor(2, { target: "audit" }, "log")],
        recording().sender,
        replacing(() => ({ markSent: databaseDown })),
      );

      expect(await run()).toEqual({ ...nothing, unrecorded: 2 });
      expect(effects.all().map((row) => row.status)).toEqual(["pending", "pending"]);
    });

    it("rejects when it cannot read what is due, and sends nothing", async () => {
      const { sender, calls } = recording();
      const { run } = build(
        [rowFor(1)],
        sender,
        replacing(() => ({ due: databaseDown })),
      );

      await expect(run()).rejects.toThrow("the database is down");
      expect(calls).toEqual([]);
    });
  });

  describe("a send whose record was lost", () => {
    it("sends the same key again at the next run, and the target acts once", async () => {
      const target = createMemoryEffectTarget();
      const sender = createHttpEffectSender({
        mail: { url: "https://mail.example/", binding: target.binding },
      });
      let marks = 0;
      const { run, effects } = build(
        [rowFor(1)],
        sender,
        replacing((store) => ({
          markSent: (key) => {
            marks += 1;
            return marks === 1
              ? Promise.reject(new Error("the database is down"))
              : store.markSent(key);
          },
        })),
      );

      expect(await run()).toEqual({ ...nothing, unrecorded: 1 });
      expect(target.acted()).toEqual([`alpha:${eventId(1)}:welcome`]);

      expect(await run()).toEqual({ ...nothing, sent: 1 });
      expect(target.received()).toEqual([
        `alpha:${eventId(1)}:welcome`,
        `alpha:${eventId(1)}:welcome`,
      ]);
      expect(target.acted()).toEqual([`alpha:${eventId(1)}:welcome`]);
      expect(statusOf(effects, keyOf(1))).toBe("sent");
    });

    it("lets two runs at once send the same effect, and the target acts once", async () => {
      const target = createMemoryEffectTarget();
      const sender = createHttpEffectSender({
        mail: { url: "https://mail.example/", binding: target.binding },
      });
      const { run, effects } = build([rowFor(1)], sender);

      const [first, second] = await Promise.all([run(), run()]);

      expect(first).toEqual({ ...nothing, sent: 1 });
      expect(second).toEqual({ ...nothing, sent: 1 });
      expect(target.received()).toHaveLength(2);
      expect(target.acted()).toHaveLength(1);
      expect(statusOf(effects, keyOf(1))).toBe("sent");
    });

    it("never sends an effect again once its row is sent", async () => {
      const { run, calls } = (() => {
        const recorded = recording();
        return { ...build([rowFor(1)], recorded.sender), calls: recorded.calls };
      })();

      await run();
      await run();
      await run();

      expect(calls).toHaveLength(1);
    });
  });
});

describe("the relay-effects job", () => {
  it("runs on every minute, the cron wrangler.jsonc lists", () => {
    expect(jobOver(createMemoryEffects(), recording().sender)).toMatchObject({
      name: "relay-effects",
      cron: effectRelayCron,
    });
    expect(effectRelayCron).toBe("* * * * *");
  });

  it("sends what is owed when the cron fires, through the scheduled runner", async () => {
    const { sender, calls } = recording();
    const { effects, log, run } = build([rowFor(1)], sender);

    await runDueJobs({ jobs: [jobOver(effects, sender)], wired: wiredOf(), log }, effectRelayCron);

    expect(calls).toHaveLength(1);
    expect(statusOf(effects, keyOf(1))).toBe("sent");
    expect(await run()).toEqual(nothing);
  });

  it("does not send when another cron fires", async () => {
    const { sender, calls } = recording();
    const { effects, log } = build([rowFor(1)], sender);

    await runDueJobs({ jobs: [jobOver(effects, sender)], wired: wiredOf(), log }, "30 5 * * *");

    expect(calls).toEqual([]);
  });

  it("is logged as a failed job when the database cannot be read", async () => {
    const { sender } = recording();
    const { effects, lines, log } = build([rowFor(1)], sender);
    const broken: EffectStore = {
      ...effects,
      due: () => Promise.reject(new Error("the database is down")),
    };

    await runDueJobs({ jobs: [jobOver(broken, sender)], wired: wiredOf(), log }, effectRelayCron);

    expect(lines.entries.find((entry) => entry.fields.msg === "job failed")).toMatchObject({
      level: "error",
      fields: { job: "relay-effects" },
    });
  });
});
