import { type Clock, secondsAfter } from "../jobs/clock.ts";
import { defineJob, type Job } from "../jobs/job.ts";
import type { Timestamp } from "../schemas/brands.ts";
import { errorFields, type Logger } from "../shared/log/log.ts";
import { backoffSeconds } from "./backoff.ts";
import {
  type EffectSender,
  type EffectStore,
  effectAttempts,
  effectRelayLimit,
  effectsPerTarget,
  type PendingEffect,
} from "./effects.ts";

/**
 * What one run did, each effect counted once. `failed` effects are held back for a later run, and
 * `dead` ones have failed `effectAttempts` times and wait for an operator. `unrecorded` effects had
 * the answer of the target, or its failure, not written to the database, so a later run sends them
 * again. `unreadable` rows were skipped and never sent. Effects a run did not reach, because an
 * earlier one for the same target failed, are not counted.
 */
export interface EffectRelaySummary {
  readonly sent: number;
  readonly failed: number;
  readonly dead: number;
  readonly unreadable: number;
  readonly unrecorded: number;
}

/** One run of the effect relay: it logs through `log` and answers what it did. */
export type EffectRelay = (log: Logger) => Promise<EffectRelaySummary>;

export interface EffectRelayDeps {
  readonly effects: EffectStore;
  readonly sender: EffectSender;
  readonly clock: Clock;
}

/** Every way one effect of a run can end, named as the count of the summary that holds it. */
type Outcome = Exclude<keyof EffectRelaySummary, "unreadable">;

/** The effect relay holds back what it logs: the key and the target name, and never the body. */
const identity = (owed: PendingEffect) => ({ ...owed.key, target: owed.target });

/** The effects split by target, each target's in the order given, and the targets in the order they first appear. */
const perTarget = (pending: readonly PendingEffect[]): readonly (readonly PendingEffect[])[] => {
  const groups = new Map<string, PendingEffect[]>();
  for (const owed of pending) {
    groups.set(owed.target, [...(groups.get(owed.target) ?? []), owed]);
  }
  return [...groups.values()];
};

/**
 * The effect relay. One run reads the effects that are due, up to `effectRelayLimit` and
 * `effectsPerTarget` for each target, the earliest first. It runs the targets at once, so a target
 * that is down, or slow, never holds up another. Within a target it sends in that order, and
 * stops at the first send that fails, because the effects behind it would meet the same target:
 * they stay untouched and are due at the next run. The order holds within a run only: an effect
 * held back after a failure is due later than the effects queued behind it, which may go first.
 *
 * An effect the target took is marked sent. One it did not is held back with a longer wait each
 * time, and is marked dead when the failure is the `effectAttempts`th. A sender that throws is a
 * send that failed. Every send of an effect carries the same key, so the target absorbs a send
 * whose answer was lost.
 *
 * A write to the database that fails after a send is logged and counted as `unrecorded`, and the
 * run goes on with the other effects. The effect stays pending, so a later run sends it again.
 * Two runs at once may send an effect twice for the same reason.
 */
export const createEffectRelay = ({ effects, sender, clock }: EffectRelayDeps): EffectRelay => {
  /** Whether the target took the effect. A sender that throws is a send that failed. */
  const attempt = async (owed: PendingEffect, log: Logger): Promise<boolean> => {
    try {
      return (await sender(owed.target, owed.key, owed.body)) === "sent";
    } catch (error) {
      log.warn("effect sender threw", { ...identity(owed), ...errorFields(error) });
      return false;
    }
  };

  const deliver = async (
    owed: PendingEffect,
    now: Timestamp,
    log: Logger,
  ): Promise<{ readonly outcome: Outcome; readonly stop: boolean }> => {
    if (await attempt(owed, log)) {
      try {
        await effects.markSent(owed.key);
        return { outcome: "sent", stop: false };
      } catch (error) {
        log.error("effect sent but not recorded, it will be sent again", {
          ...identity(owed),
          ...errorFields(error),
        });
        return { outcome: "unrecorded", stop: false };
      }
    }
    const dead = owed.attempts + 1 >= effectAttempts;
    const fields = { ...identity(owed), attempts: owed.attempts + 1 };
    if (dead) {
      log.error("effect failed for the last time, it is dead", fields);
    } else {
      log.warn("effect send failed", fields);
    }
    try {
      await effects.recordFailure(owed.key, secondsAfter(now, backoffSeconds(owed.attempts)), dead);
      return { outcome: dead ? "dead" : "failed", stop: true };
    } catch (error) {
      log.error("effect failure not recorded", { ...identity(owed), ...errorFields(error) });
      return { outcome: "unrecorded", stop: true };
    }
  };

  const runTarget = async (
    owed: readonly PendingEffect[],
    now: Timestamp,
    log: Logger,
  ): Promise<readonly Outcome[]> => {
    const [next, ...rest] = owed;
    if (next === undefined) {
      return [];
    }
    const { outcome, stop } = await deliver(next, now, log);
    return stop ? [outcome] : [outcome, ...(await runTarget(rest, now, log))];
  };

  return async (log) => {
    const now = clock.now();
    const due = await effects.due(now, effectRelayLimit, effectsPerTarget);
    for (const row of due.unreadable) {
      log.error("effect row cannot be read, skipped", { ...row.key, problem: row.problem });
    }
    const outcomes = await Promise.all(
      perTarget(due.pending).map((owed) => runTarget(owed, now, log)),
    );
    const ended = outcomes.flat();
    const count = (wanted: Outcome) => ended.filter((outcome) => outcome === wanted).length;
    const summary: EffectRelaySummary = {
      sent: count("sent"),
      failed: count("failed"),
      dead: count("dead"),
      unreadable: due.unreadable.length,
      unrecorded: count("unrecorded"),
    };
    if (due.pending.length + due.unreadable.length > 0) {
      log.info("effect relay finished", { ...summary });
    }
    return summary;
  };
};

/** The cron that fires the effect relay. `wrangler.jsonc` lists it in `triggers.crons`, as it does the relay's. */
export const effectRelayCron = "* * * * *";

/** The effect relay as a job, which the cron trigger runs every minute. */
export const createEffectRelayJob = (relay: EffectRelay): Job =>
  defineJob({
    name: "relay-effects",
    cron: effectRelayCron,
    run: async (_wired, log) => {
      await relay(log);
    },
  });
