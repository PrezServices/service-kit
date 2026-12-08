import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import {
  createHttpEffectSender,
  createMemoryEffectTarget,
} from "../../src/core/adapters/workers/effect-sender.ts";
import { createEffectRelay } from "../../src/core/events/effect-relay.ts";
import { type EffectDraft, effectAttempts, idempotencyKey } from "../../src/core/events/effects.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { inOrder } from "../support/in-order.ts";
import { collectLines } from "../support/lines.ts";
import type { EffectsHarness } from "./effects.suite.ts";

/** What the flow suite needs of an adapter: the effects harness, and the projection rows its inbox wrote. */
export interface EffectFlowHarness extends EffectsHarness {
  /** The ids of the rows of the `probe` projection, in any order. */
  readonly projected: () => Promise<readonly string[]>;
}

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const runId = "01JZ0000000000000000000001";
const url = "https://target.example/";
const anHour = 3_600_000;

const padded = (prefix: string, position: number): string =>
  `${prefix}${position.toString().padStart(26 - prefix.length, "0")}`;

const eventOf = (position: number) => UlidSchema.parse(padded("01JE", position));
const subjectOf = (position: number) => UlidSchema.parse(padded("01JZ", position));

const keyTextOf = (position: number, effect = "welcome"): string =>
  idempotencyKey({ source: "alpha", eventId: eventOf(position), effect });

const draft = (effect: string, target: string): EffectDraft => ({
  effect,
  target,
  body: { effect },
});

/**
 * A subscriber that takes events, with a clock the test moves, a target for `mail` and one for
 * `audit`, and the relay over the sender that reaches them. The relay and the inbox share the
 * table, as they do in a subscriber.
 */
const subscriber = (harness: EffectFlowHarness) => {
  const clock = createManualClock(start);
  const mail = createMemoryEffectTarget();
  const audit = createMemoryEffectTarget();
  const sender = createHttpEffectSender({
    mail: { url, binding: mail.binding },
    audit: { url, binding: audit.binding },
  });
  const relay = createEffectRelay({ effects: harness.store, sender, clock });
  const log = createLogger(collectLines().sink, runId);
  let handlings = 0;
  return {
    clock,
    mail,
    audit,
    run: () => relay(log),
    /** The inbox takes event `position` with the effects it asks for, as one handling of it. */
    take: (position: number, drafts: readonly EffectDraft[] = [draft("welcome", "mail")]) => {
      handlings += 1;
      return harness.inbox.apply(
        {
          source: "alpha",
          eventId: eventOf(position),
          attempt: UlidSchema.parse(padded("01JA", handlings)),
          claimedAt: clock.now(),
        },
        {
          table: "probe",
          id: subjectOf(position),
          seq: 1,
          deleted: false,
          fields: { name: "Ana", email: null, score: position },
        },
        drafts,
      );
    },
    /** `count` runs, each an hour after the one before, which is later than any wait a failure sets. */
    runsAnHourApart: (count: number) =>
      inOrder(Array.from({ length: count }), async () => {
        const ran = await relay(log);
        clock.advance(anHour);
        return ran;
      }),
  };
};

const summary = (counts: Partial<Record<"sent" | "failed" | "dead", number>>) => ({
  sent: 0,
  failed: 0,
  dead: 0,
  unreadable: 0,
  unrecorded: 0,
  ...counts,
});

/**
 * The six things a subscriber's effects promise, run end to end on one adapter: an event the inbox
 * takes, the relay that sends what it asked for, and a target that acts once for each key it is sent.
 */
export const effectFlowSuite = (name: string, make: () => EffectFlowHarness): void => {
  describe(`Effects from an event to its target: ${name}`, () => {
    it("acts once on an event the queue delivers twice", async () => {
      const harness = make();
      const { take, run, mail } = subscriber(harness);

      expect(await take(1)).toBe("applied");
      expect(await take(1)).toBe("duplicate");
      expect(await run()).toEqual(summary({ sent: 1 }));
      expect(await run()).toEqual(summary({}));

      expect(mail.acted()).toEqual([keyTextOf(1)]);
      expect(mail.received()).toEqual([keyTextOf(1)]);
      expect(await harness.rows()).toEqual([expect.objectContaining({ status: "sent" })]);
    });

    it("acts once when the answer is lost, and sends the same key again", async () => {
      const harness = make();
      const { take, run, mail, clock } = subscriber(harness);
      await take(1);

      mail.loseNextAnswer();
      expect(await run()).toEqual(summary({ failed: 1 }));
      expect(mail.acted()).toEqual([keyTextOf(1)]);
      expect(await harness.rows()).toEqual([
        expect.objectContaining({ status: "pending", attempts: 1 }),
      ]);

      clock.advance(30_000);
      expect(await run()).toEqual(summary({ sent: 1 }));

      expect(mail.received()).toEqual([keyTextOf(1), keyTextOf(1)]);
      expect(mail.acted()).toEqual([keyTextOf(1)]);
      expect(await harness.rows()).toEqual([
        expect.objectContaining({ status: "sent", attempts: 1 }),
      ]);
    });

    it("keeps the projection from the first handling, and acts once when the target comes back before the last attempt", async () => {
      const harness = make();
      const { take, run, runsAnHourApart, mail } = subscriber(harness);
      mail.setDown(true);

      expect(await take(1)).toBe("applied");
      expect(await harness.projected()).toEqual([subjectOf(1)]);

      const failures = 12;
      expect(await runsAnHourApart(failures)).toEqual(
        Array.from({ length: failures }, () => summary({ failed: 1 })),
      );
      expect(await harness.rows()).toEqual([
        expect.objectContaining({ status: "pending", attempts: failures }),
      ]);
      expect(mail.acted()).toEqual([]);

      mail.setDown(false);
      expect(await run()).toEqual(summary({ sent: 1 }));

      expect(mail.acted()).toEqual([keyTextOf(1)]);
      expect(mail.received()).toEqual([keyTextOf(1)]);
      expect(await harness.projected()).toEqual([subjectOf(1)]);
    });

    it("holds an effect dead after its thirtieth failure, sends nothing more, and acts once after a redrive", async () => {
      const harness = make();
      const { take, run, runsAnHourApart, mail, clock } = subscriber(harness);
      mail.setDown(true);
      await take(1);

      const summaries = await runsAnHourApart(effectAttempts);
      expect(summaries.slice(0, -1)).toEqual(
        Array.from({ length: effectAttempts - 1 }, () => summary({ failed: 1 })),
      );
      expect(summaries.at(-1)).toEqual(summary({ dead: 1 }));
      expect(await harness.rows()).toEqual([
        expect.objectContaining({ status: "dead", attempts: effectAttempts }),
      ]);

      mail.setDown(false);
      expect(await run()).toEqual(summary({}));
      expect(mail.received()).toEqual([]);

      expect(await harness.store.redrive({}, clock.now())).toBe(1);
      expect(await harness.rows()).toEqual([
        expect.objectContaining({ status: "pending", attempts: 0 }),
      ]);
      expect(await run()).toEqual(summary({ sent: 1 }));

      expect(mail.acted()).toEqual([keyTextOf(1)]);
      expect(mail.received()).toEqual([keyTextOf(1)]);
    });

    it("sends nothing again when a rebuild replays an event whose effect was sent", async () => {
      const harness = make();
      const { take, run, mail, clock } = subscriber(harness);
      await take(1);
      expect(await run()).toEqual(summary({ sent: 1 }));
      const before = await harness.rows();

      await harness.inbox.wipe("alpha", ["probe"]);
      expect(await harness.projected()).toEqual([]);
      clock.advance(60_000);
      expect(await take(1)).toBe("applied");
      expect(await run()).toEqual(summary({}));

      expect(await harness.projected()).toEqual([subjectOf(1)]);
      expect(await harness.rows()).toEqual(before);
      expect(mail.received()).toEqual([keyTextOf(1)]);
    });

    it("lets a target that is down neither delay nor repeat another in the same run", async () => {
      const harness = make();
      const { take, run, mail, audit, clock } = subscriber(harness);
      await take(1, [draft("welcome", "mail"), draft("log", "audit")]);
      await take(2, [draft("welcome", "mail"), draft("log", "audit")]);
      mail.setDown(true);

      expect(await run()).toEqual(summary({ sent: 2, failed: 1 }));
      expect(audit.received()).toEqual([keyTextOf(1, "log"), keyTextOf(2, "log")]);
      expect(mail.received()).toEqual([]);

      clock.advance(30_000);
      expect(await run()).toEqual(summary({ failed: 1 }));
      expect(audit.received()).toEqual([keyTextOf(1, "log"), keyTextOf(2, "log")]);

      mail.setDown(false);
      clock.advance(60_000);
      expect(await run()).toEqual(summary({ sent: 2 }));
      expect(mail.acted()).toEqual([keyTextOf(1), keyTextOf(2)]);
      expect(audit.received()).toHaveLength(2);
    });
  });
};
