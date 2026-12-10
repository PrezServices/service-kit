import { isDeepStrictEqual } from "node:util";
import {
  type Arbitrary,
  array,
  asyncProperty,
  constant,
  constantFrom,
  oneof,
  record,
  tuple,
} from "fast-check";
import { expect } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import {
  createHttpEffectSender,
  createMemoryEffectTarget,
  type MemoryEffectTarget,
} from "../../src/core/adapters/workers/effect-sender.ts";
import { createEffectRelay } from "../../src/core/events/effect-relay.ts";
import {
  type EffectSender,
  type EffectStore,
  effectAttempts,
  idempotencyKey,
} from "../../src/core/events/effects.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import type { EffectFlowHarness } from "../ports/effect-flow.suite.ts";
import type { EffectRow } from "../ports/effects.suite.ts";
import { attemptIdOf, eventIdOf, subjectIdOf } from "./effect-ids.ts";
import { inOrder } from "./in-order.ts";

/**
 * The scenario of `formal/ConsumerEffects.tla`, replayed on the real inbox, relay and sender: two
 * events, each with one effect, and a target for each effect that acts once for each key it is
 * sent. The model's steps are the schedule's: an event delivered, again when the ack was lost, a
 * relay run, a target going down and coming back, an answer lost after the target acted, a relay
 * that dies after the send and before it records, a redrive of the dead, and a rebuild that wipes
 * the inbox and replays every event. A wait stands for the time a failure holds an effect back for.
 */
const names = ["mail", "audit"] as const;

export type TargetName = (typeof names)[number];

/** Which of the two events a step is about. */
type Position = 1 | 2;

export type Step =
  | Readonly<{ kind: "deliver"; event: Position }>
  | Readonly<{ kind: "run" }>
  | Readonly<{ kind: "wait"; seconds: number }>
  | Readonly<{ kind: "down" | "up" | "lose" | "exhaust"; target: TargetName }>
  | Readonly<{ kind: "crash" | "redrive" | "rebuild" }>;

export interface Schedule {
  /** The target each event's effect is for. Both may be the same one. */
  readonly targets: readonly [TargetName, TargetName];
  readonly steps: readonly Step[];
}

/** The rejected designs of the model that have a port in the code, each a choice the real code makes the other way. */
export interface Design {
  /** `attempt` sends a key that holds the attempt too, as a key made fresh for each send would. */
  readonly key: "event" | "attempt";
  /** `none` replays an event with no effect, so an event the replay claims first never gets one. */
  readonly replay: "effects" | "none";
}

/** The design the code has. */
export const correct: Design = { key: "event", replay: "effects" };

export type Invariant =
  | "TargetActsOnce"
  | "NeverSentAfterSent"
  | "ClaimHasEffect"
  | "EveryEffectEnds"
  | "EveryEventGetsItsEffect"
  | "OneRowPerKey"
  | "RowsStay";

export interface Replayed {
  /** The model's invariants this run broke, and the two rules of its rows that the code adds. */
  readonly broken: readonly Invariant[];
  /** The rows of the effects table at the end, once all is delivered and sent. */
  readonly rows: readonly EffectRow[];
  /** The keys each target was sent, in order. */
  readonly received: Readonly<Record<TargetName, readonly string[]>>;
  /** The keys each target acted on, in order. */
  readonly acted: Readonly<Record<TargetName, readonly string[]>>;
}

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const source = "alpha";
const url = "https://target.example/";
const anHour = 3_600_000;
const log = createLogger(() => undefined, "effect-model");

const keyTextOf = (row: EffectRow): string =>
  idempotencyKey({
    source: row.source,
    eventId: UlidSchema.parse(row.eventId),
    effect: row.effect,
  });

const sameKey = (left: EffectRow, right: EffectRow): boolean =>
  left.source === right.source && left.eventId === right.eventId && left.effect === right.effect;

/** A row as the table holds it, whatever adapter it came from. */
const plain = (row: EffectRow): EffectRow => ({
  source: row.source,
  eventId: row.eventId,
  effect: row.effect,
  target: row.target,
  body: row.body,
  status: row.status,
  attempts: row.attempts,
  nextAttemptAt: row.nextAttemptAt,
  createdAt: row.createdAt,
});

const byKey = (left: EffectRow, right: EffectRow): number =>
  keyTextOf(left).localeCompare(keyTextOf(right));

/**
 * Whether a row may have moved from `earlier` to `later` in `step`: a sent row never changes, a
 * dead one leaves `dead` only for a redrive, which sets it pending with no attempts, and attempts
 * never fall except in that redrive.
 */
const mayMove = (earlier: EffectRow, later: EffectRow, step: Step): boolean => {
  if (earlier.status === "sent") {
    return isDeepStrictEqual(earlier, later);
  }
  const redriven = step.kind === "redrive" && earlier.status === "dead";
  if (redriven && later.status === "pending" && later.attempts === 0) {
    return true;
  }
  return (
    (earlier.status !== "dead" || later.status === "dead") && later.attempts >= earlier.attempts
  );
};

/** Runs of the relay, each after the time any failure holds an effect back for. */
const settled = (runs: number): readonly Step[] =>
  Array.from({ length: runs }, (): readonly Step[] => [
    { kind: "run" },
    { kind: "wait", seconds: 3601 },
  ]).flat();

/**
 * The steps that end every run: the queue gives the events it still holds, the targets come back,
 * and the relay runs until nothing is pending, with a redrive for whatever is dead.
 */
const drain: readonly Step[] = [
  { kind: "deliver", event: 1 },
  { kind: "deliver", event: 2 },
  { kind: "up", target: "mail" },
  { kind: "up", target: "audit" },
  ...settled(4),
  { kind: "redrive" },
  ...settled(4),
];

/**
 * Runs `schedule` on the real code over the adapters of `harness`, built as `design` says, and
 * reports which of the model's invariants it broke. After the last step the run is drained, and
 * then each effect must be sent, and acted on once.
 */
export const replayEffects = async (
  harness: EffectFlowHarness,
  schedule: Schedule,
  design: Design,
): Promise<Replayed> => {
  const clock = createManualClock(start);
  const targets: Record<TargetName, MemoryEffectTarget> = {
    mail: createMemoryEffectTarget(),
    audit: createMemoryEffectTarget(),
  };
  const targetNamed = (name: string): MemoryEffectTarget =>
    name === "audit" ? targets.audit : targets.mail;
  const broken = new Set<Invariant>();
  const handled = new Set<Position>();
  let handlings = 0;
  let sends = 0;
  let dying = false;
  let before: readonly EffectRow[] = [];

  const rowsNow = async (): Promise<readonly EffectRow[]> =>
    (await harness.rows()).map((row) => plain(row)).toSorted(byKey);

  const http = createHttpEffectSender({
    mail: { url, binding: targets.mail.binding },
    audit: { url, binding: targets.audit.binding },
  });
  const sender: EffectSender = async (target, key, body) => {
    const row = (await rowsNow()).find(
      (stored) =>
        stored.source === key.source &&
        stored.eventId === key.eventId &&
        stored.effect === key.effect,
    );
    if (row?.status === "sent") {
      broken.add("NeverSentAfterSent");
    }
    sends += 1;
    return http(
      target,
      design.key === "attempt" ? { ...key, effect: `${key.effect}.${sends}` } : key,
      body,
    );
  };

  /** The relay dies after the send, so the next write it makes is the one that never happens. */
  const writing = async (write: () => Promise<void>): Promise<void> => {
    if (dying) {
      dying = false;
      throw new Error("the relay died");
    }
    await write();
  };
  const store: EffectStore = {
    ...harness.store,
    markSent: (key) => writing(() => harness.store.markSent(key)),
    recordFailure: (key, nextAttemptAt, dead) =>
      writing(() => harness.store.recordFailure(key, nextAttemptAt, dead)),
  };
  const relay = createEffectRelay({ effects: store, sender, clock });

  const take = async (event: Position, withEffects: boolean): Promise<void> => {
    handlings += 1;
    await harness.inbox.apply(
      {
        source,
        eventId: eventIdOf(event),
        attempt: attemptIdOf(handlings),
        claimedAt: clock.now(),
      },
      {
        table: "probe",
        id: subjectIdOf(event),
        seq: 1,
        deleted: false,
        fields: { name: "Ana", email: null, score: event },
      },
      withEffects
        ? [
            {
              effect: "welcome",
              target: event === 1 ? schedule.targets[0] : schedule.targets[1],
              body: { event },
            },
          ]
        : [],
    );
    handled.add(event);
  };

  const run = async (): Promise<void> => {
    await relay(log);
    dying = false;
  };

  const wait = (seconds: number): void => {
    clock.advance(seconds * 1000);
  };

  /** `count` relay runs, each after the time any failure holds an effect back for. */
  const runsAnHourApart = (count: number): Promise<unknown> =>
    inOrder(Array.from({ length: count }), async () => {
      await run();
      clock.advance(anHour);
    });

  const perform = async (step: Step): Promise<void> => {
    switch (step.kind) {
      case "deliver":
        await take(step.event, true);
        break;
      case "run":
        await run();
        break;
      case "wait":
        wait(step.seconds);
        break;
      case "down":
        targets[step.target].setDown(true);
        break;
      case "up":
        targets[step.target].setDown(false);
        break;
      case "lose":
        targets[step.target].loseNextAnswer();
        break;
      case "crash":
        dying = true;
        await run();
        break;
      case "exhaust":
        targets[step.target].setDown(true);
        await runsAnHourApart(effectAttempts);
        break;
      case "redrive":
        await harness.store.redrive({}, clock.now());
        break;
      case "rebuild":
        await harness.inbox.wipe(source, ["probe"]);
        await take(1, design.replay === "effects");
        await take(2, design.replay === "effects");
        break;
    }
  };

  /** The invariants of the model that must hold after each step, and the two rules of the rows. */
  const check = async (step: Step): Promise<void> => {
    const rows = await rowsNow();
    if (new Set(rows.map((row) => keyTextOf(row))).size !== rows.length) {
      broken.add("OneRowPerKey");
    }
    if ([...handled].some((event) => !rows.some((row) => row.eventId === eventIdOf(event)))) {
      broken.add("ClaimHasEffect");
    }
    const stays = before.every((earlier) => {
      const later = rows.find((row) => sameKey(row, earlier));
      return later !== undefined && mayMove(earlier, later, step);
    });
    if (!stays) {
      broken.add("RowsStay");
    }
    before = rows;
    const sentToTheWrongTarget = names.some((name) => {
      const owed = new Set(rows.filter((row) => row.target === name).map((row) => keyTextOf(row)));
      return targets[name].received().some((key) => !owed.has(key));
    });
    if (sentToTheWrongTarget) {
      broken.add("TargetActsOnce");
    }
  };

  await inOrder([...schedule.steps, ...drain], async (step) => {
    await perform(step);
    await check(step);
  });

  const rows = await rowsNow();
  if (rows.length !== 2) {
    broken.add("EveryEventGetsItsEffect");
  }
  if (rows.some((row) => row.status !== "sent")) {
    broken.add("EveryEffectEnds");
  }
  const actedOnce = rows.every(
    (row) =>
      targetNamed(row.target)
        .acted()
        .filter((key) => key === keyTextOf(row)).length === 1,
  );
  if (!actedOnce) {
    broken.add("TargetActsOnce");
  }
  return {
    broken: [...broken],
    rows,
    received: { mail: targets.mail.received(), audit: targets.audit.received() },
    acted: { mail: targets.mail.acted(), audit: targets.audit.acted() },
  };
};

const events: Arbitrary<Position> = constantFrom(1, 2);
const targetNames: Arbitrary<TargetName> = constantFrom(...names);

const steps: Arbitrary<Step> = oneof(
  { weight: 4, arbitrary: events.map((event): Step => ({ kind: "deliver", event })) },
  { weight: 6, arbitrary: constant<Step>({ kind: "run" }) },
  {
    weight: 3,
    arbitrary: constantFrom(5, 45, 3601).map((seconds): Step => ({ kind: "wait", seconds })),
  },
  { weight: 2, arbitrary: targetNames.map((target): Step => ({ kind: "down", target })) },
  { weight: 3, arbitrary: targetNames.map((target): Step => ({ kind: "up", target })) },
  { weight: 2, arbitrary: targetNames.map((target): Step => ({ kind: "lose", target })) },
  { weight: 1, arbitrary: targetNames.map((target): Step => ({ kind: "exhaust", target })) },
  { weight: 2, arbitrary: constant<Step>({ kind: "crash" }) },
  { weight: 2, arbitrary: constant<Step>({ kind: "redrive" }) },
  { weight: 2, arbitrary: constant<Step>({ kind: "rebuild" }) },
);

/** Every shape of run: which target each effect is for, and any steps. */
export const schedules: Arbitrary<Schedule> = record({
  targets: tuple(targetNames, targetNames),
  steps: array(steps, { maxLength: 24 }),
});

const allInvariants: readonly Invariant[] = [
  "TargetActsOnce",
  "NeverSentAfterSent",
  "ClaimHasEffect",
  "EveryEffectEnds",
  "EveryEventGetsItsEffect",
  "OneRowPerKey",
  "RowsStay",
];

/** The property that a design keeps `invariants` over every schedule, on a fresh harness for each. */
export const keepsTheModel = (
  fresh: () => Promise<EffectFlowHarness>,
  design: Design,
  invariants: readonly Invariant[] = allInvariants,
) =>
  asyncProperty(schedules, async (schedule) => {
    const { broken } = await replayEffects(await fresh(), schedule, design);
    expect(broken.filter((invariant) => invariants.includes(invariant))).toEqual([]);
  });

const deliver = (event: Position): Step => ({ kind: "deliver", event });
const lose = (target: TargetName): Step => ({ kind: "lose", target });
const sameTarget = ["mail", "mail"] as const;
const apart = ["mail", "audit"] as const;

/** A rejected design, the run in which it breaks the model, and what it breaks. */
export type Variant = readonly [
  label: string,
  design: Design,
  schedule: Schedule,
  expected: readonly Invariant[],
];

/** The rejected designs of `formal/ConsumerEffects.tla` that have a port in the code, each with a run the model finds. */
export const variants: readonly Variant[] = [
  [
    "a key made fresh for each send",
    { ...correct, key: "attempt" },
    {
      targets: apart,
      steps: [
        deliver(1),
        lose("mail"),
        { kind: "run" },
        { kind: "wait", seconds: 45 },
        { kind: "run" },
      ],
    },
    ["TargetActsOnce"],
  ],
  [
    "a replay that gives no effects",
    { ...correct, replay: "none" },
    { targets: apart, steps: [{ kind: "rebuild" }] },
    ["ClaimHasEffect", "EveryEventGetsItsEffect"],
  ],
];

/** Runs of the model that end where it says, for the real code to reach. */
export const reached = [
  {
    label: "an answer is lost after the target acted: it acts once, and is sent the same key again",
    schedule: {
      targets: apart,
      steps: [
        deliver(1),
        lose("mail"),
        { kind: "run" },
        { kind: "wait", seconds: 45 },
        { kind: "run" },
      ],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.received.mail).toHaveLength(2);
      expect(new Set(replayed.received.mail).size).toBe(1);
      expect(replayed.acted.mail).toHaveLength(1);
    },
  },
  {
    label: "the relay dies after the send: the same key is sent again, and the target acts once",
    schedule: {
      targets: apart,
      steps: [deliver(1), { kind: "crash" }, { kind: "wait", seconds: 3601 }, { kind: "run" }],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.received.mail).toHaveLength(2);
      expect(new Set(replayed.received.mail).size).toBe(1);
      expect(replayed.acted.mail).toHaveLength(1);
    },
  },
  {
    label: "a rebuild runs after an effect was sent: nothing is sent again",
    schedule: {
      targets: apart,
      steps: [deliver(1), deliver(2), { kind: "run" }, { kind: "rebuild" }, { kind: "run" }],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.received.mail).toHaveLength(1);
      expect(replayed.received.audit).toHaveLength(1);
    },
  },
  {
    label:
      "a target is down for thirty runs, the effect is dead, and a redrive sends it once the target is up",
    schedule: {
      targets: sameTarget,
      steps: [
        deliver(1),
        { kind: "exhaust", target: "mail" },
        { kind: "run" },
        { kind: "redrive" },
        { kind: "up", target: "mail" },
        { kind: "run" },
      ],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.acted.mail).toHaveLength(2);
      expect(replayed.received.mail).toHaveLength(2);
      expect(new Set(replayed.received.mail).size).toBe(2);
    },
  },
  {
    label: "an event the queue never delivered is replayed by a rebuild, and its effect is sent",
    schedule: { targets: apart, steps: [{ kind: "rebuild" }] } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.rows.map((row) => row.status)).toEqual(["sent", "sent"]);
      expect(replayed.received.audit).toHaveLength(1);
    },
  },
];
