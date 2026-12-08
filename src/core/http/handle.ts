import { type EffectDraft, effectBodyText } from "../events/effects.ts";
import type { Inbox } from "../events/inbox.ts";
import type { StoredEvent } from "../events/outbox.ts";
import { type Projection, projectionWrite } from "../events/projection.ts";
import type { Clock } from "../jobs/clock.ts";
import { readEnvelope } from "../schemas/stored-event.ts";
import { reasonOfFailure } from "../shared/failure.ts";
import type { Ids } from "../shared/ids.ts";

/**
 * What became of one event a subscriber was handed. `reason` says why in words that hold no
 * personal data: they name a field, a type or a rule, never a value out of an event's `data`.
 *
 * - `applied`: the event was claimed and its projection row written, or left alone for a newer `seq`.
 * - `duplicate`: the event was claimed before, so nothing was written.
 * - `ignored`: the body is not an event, or its type, or its version of a type, is not one the
 *   subscriber reads. No effect, and no claim.
 * - `retryable`: the store could not take the event now. Nothing was stored, and the same event may
 *   succeed later.
 * - `poison`: the event cannot be applied however often it comes, which includes an `effects`
 *   callback that throws or a draft whose body has no JSON form. Nothing was stored.
 */
export type Outcome =
  | { readonly kind: "applied" }
  | { readonly kind: "duplicate" }
  | { readonly kind: "ignored"; readonly reason: string }
  | { readonly kind: "retryable"; readonly reason: string }
  | { readonly kind: "poison"; readonly reason: string };

/**
 * The one port a delivery adapter calls: today the queue consumer, later a stream push consumer.
 * It takes a body, not an event, because a message body is outside input. It never throws to mean
 * retry: a failure to store is the outcome `retryable`.
 */
export type Handle = (body: unknown) => Promise<Outcome>;

/** One version of one event type a subscriber reads, as an entry of `reads` in its `subscriptions.json`. */
export interface ReadVersion {
  readonly type: string;
  readonly version: number;
}

export interface HandleDeps {
  readonly inbox: Inbox;
  readonly projections: readonly Projection[];
  /** The types and versions the subscriber reads, which `subscriptions.json` lists under `reads`. */
  readonly reads: readonly ReadVersion[];
  readonly clock: Clock;
  readonly ids: Ids;
  /**
   * What the subscriber must do outside its own database for an event it reads, as drafts. It is
   * called for every delivery of an event, duplicates and replays included, so it must answer the
   * same for the same event; the drafts of the delivery that claims the event are stored with the
   * claim, and the others are dropped. An event with no drafts, or a subscriber with no `effects`,
   * stores none. When it throws, or a draft's body has no JSON form, the event is `poison`.
   */
  readonly effects?: (event: StoredEvent) => readonly EffectDraft[];
}

/** The drafts for `event`, or `undefined` when the callback throws or a body has no JSON form. */
const draftsFor = (
  effects: HandleDeps["effects"],
  event: StoredEvent,
): readonly EffectDraft[] | undefined => {
  try {
    const drafts = effects?.(event) ?? [];
    for (const draft of drafts) {
      effectBodyText(draft.body);
    }
    return drafts;
  } catch {
    return undefined;
  }
};

/**
 * `handle` for a subscriber that keeps `projections`. An event's type picks its projection, so two
 * projections cannot read one type, and this throws when they do, where the Worker starts.
 *
 * The claim, the projection row and the effects are one step of the inbox, which is where the
 * guarantees live: an event is applied once however often it arrives, and an older `seq` never
 * replaces a newer one. A publisher that serves two versions of a type sends both, so an event
 * whose type and version are not in `reads` is the other copy: it is ignored, and the inbox never
 * sees it, so it claims nothing and the copy of the version the subscriber reads is still applied.
 */
export const createHandle = ({
  inbox,
  projections,
  reads,
  clock,
  ids,
  effects,
}: HandleDeps): Handle => {
  const byType = new Map<string, Projection>();
  for (const projection of projections) {
    for (const type of projection.types) {
      if (byType.has(type)) {
        throw new Error(`Event type ${type} is read by two projections.`);
      }
      byType.set(type, projection);
    }
  }
  return async (body) => {
    const envelope = readEnvelope(body);
    if (!envelope.ok) {
      return { kind: "ignored", reason: `Not an event: ${envelope.error.join(", ")}.` };
    }
    const event = envelope.value;
    const projection = byType.get(event.type);
    if (projection === undefined) {
      return { kind: "ignored", reason: `The subscriber does not read ${event.type}.` };
    }
    if (!reads.some((read) => read.type === event.type && read.version === event.version)) {
      return {
        kind: "ignored",
        reason: `The subscriber does not read ${event.type} at v${event.version}.`,
      };
    }
    if (event.subject.type !== projection.subjectType) {
      return {
        kind: "poison",
        reason: `${event.type} has a subject of type ${event.subject.type}, not ${projection.subjectType}.`,
      };
    }
    const write = projectionWrite(projection, event);
    if (write === undefined) {
      return {
        kind: "poison",
        reason: `The data of ${event.type} is not what its projection reads.`,
      };
    }
    const drafts = draftsFor(effects, event);
    if (drafts === undefined) {
      return { kind: "poison", reason: `The effects of ${event.type} could not be made.` };
    }
    try {
      const claimed = await inbox.apply(
        { source: event.source, eventId: event.id, attempt: ids.next(), claimedAt: clock.now() },
        write,
        drafts,
      );
      return { kind: claimed };
    } catch (error) {
      return { kind: "retryable", reason: reasonOfFailure(error) };
    }
  };
};
