import type { Timestamp } from "../schemas/brands.ts";

/**
 * How many sends of one effect may fail before it is held as dead. The relay marks an effect dead
 * when the send that fails is the one that brings its `attempts` to this number. With the backoff of
 * `backoffSeconds` that is about a day of trying.
 */
export const effectAttempts = 30;

/** The most effects one relay run takes, over all targets. A bigger backlog drains over the runs that follow. */
export const effectRelayLimit = 50;

/** The most effects one relay run takes for one target, so a target with a backlog never takes the places of another. */
export const effectsPerTarget = 10;

/** How long one send of an effect may take before it counts as failed, in milliseconds. */
export const effectSendTimeoutMs = 10_000;

/**
 * The words an effect's `status` holds: `pending` is not done yet, `sent` is done and the target
 * said so, and `dead` failed `effectAttempts` times and waits for an operator to redrive it. A row
 * with any other status is not an effect the relay can read.
 */
export type EffectStatus = "pending" | "sent" | "dead";

/**
 * Something a subscriber must do outside its own database when it takes an event, as the event's
 * handler asks for it. `effect` names it among the effects of one event, so an event may ask for
 * several, and two drafts of one event with one `effect` are one effect: the first is kept.
 * `target` names where it goes, as the sender's targets do, and `body` is the JSON the target is
 * sent. The kit sends `body` as it is and reads nothing from it.
 */
export interface EffectDraft {
  readonly effect: string;
  readonly target: string;
  readonly body: unknown;
}

/**
 * The JSON text of a draft's `body`, which is what a row holds and what the target is sent. It
 * throws when the body has no JSON form, such as `undefined` or a function, and when
 * `JSON.stringify` does.
 */
export const effectBodyText = (body: unknown): string => {
  const text = JSON.stringify(body);
  if (text === undefined) {
    throw new TypeError("An effect body must be a value JSON can hold.");
  }
  return text;
};

/**
 * What names one effect: the event it was asked for by, and which of that event's effects it is.
 * It is the key of the row, and the target is told the same key on every send of it.
 */
export interface EffectKey {
  readonly source: string;
  readonly eventId: string;
  readonly effect: string;
}

/**
 * The key a target is sent as `Idempotency-Key`: the same text on every send of one effect, and
 * a different one for each effect. A target that acts once for each key it is given acts once for
 * each effect, however often the relay sends it.
 */
export const idempotencyKey = ({ source, eventId, effect }: EffectKey): string =>
  `${source}:${eventId}:${effect}`;

/**
 * Sends one effect to `target`, telling it `key`. Answers `sent` when the target took the effect,
 * and `failed` for any other reason: the target is down, answered with an error, took too long, or
 * is not one the sender knows. The key is the same on every send of an effect, so a target that acts
 * once for each key acts once however often the effect is sent again after a lost answer.
 */
export type EffectSender = (
  target: string,
  key: EffectKey,
  body: unknown,
) => Promise<"sent" | "failed">;

/** An effect still owed. `attempts` is how many sends of it have failed. */
export interface PendingEffect {
  readonly key: EffectKey;
  readonly target: string;
  readonly body: unknown;
  readonly attempts: number;
}

/** An effect row the store could not read, for the relay to log and skip. It is never sent. */
export interface UnreadableEffect {
  readonly key: EffectKey;
  /** Why the row is not an effect, for the log. It names a field and a rule and holds no value out of `body`. */
  readonly problem: string;
}

/** What one read of the due effects found. */
export interface DueEffects {
  readonly pending: readonly PendingEffect[];
  readonly unreadable: readonly UnreadableEffect[];
}

/** Which dead effects a redrive sets back to pending: all of them, or only these. */
export interface EffectRedrive {
  /** Only the effects with this name. */
  readonly effect?: string;
  /** Only the effects created at or after this moment. */
  readonly since?: Timestamp;
}

/**
 * The effects the inbox stored with the claims that asked for them. A row is `pending` when it is
 * stored, becomes `sent` once the target said it was done, and `dead` once it failed
 * `effectAttempts` times. `markSent` and `recordFailure` change a `pending` row and no other, so
 * a late answer never undoes a row that is sent or dead, and a row is never sent again after it
 * was sent.
 */
export interface EffectStore {
  /**
   * The effects that are due: `pending` rows, and rows with a status the store cannot read, whose
   * `next_attempt_at` is at or before `now`. At most `limit` come back, the oldest `next_attempt_at`
   * first, and at most `perTarget` for each target, so the effects of one target never take a place
   * from another. A row whose status is not `pending`, or whose body is not JSON, comes back as
   * unreadable, takes a place like any other, and is not part of `pending`.
   */
  due(now: Timestamp, limit: number, perTarget: number): Promise<DueEffects>;
  /** The target accepted the effect. Changes a `pending` row to `sent`, and leaves any other row alone. */
  markSent(key: EffectKey): Promise<void>;
  /**
   * A send failed. Adds 1 to `attempts` and holds the effect back until `nextAttemptAt`, or sets it
   * `dead` when `dead` is true. Changes a `pending` row, and leaves any other row alone.
   */
  recordFailure(key: EffectKey, nextAttemptAt: Timestamp, dead: boolean): Promise<void>;
  /**
   * Sets the `dead` effects that match `filter` back to `pending`, with no failed attempts and due
   * at `now`, and answers how many it set. A row that is not `dead` is left alone.
   */
  redrive(filter: EffectRedrive, now: Timestamp): Promise<number>;
}
