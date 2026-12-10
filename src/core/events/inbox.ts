import type { Timestamp, Ulid } from "../schemas/brands.ts";
import type { EffectDraft } from "./effects.ts";
import type { ProjectionWrite } from "./projection.ts";

/**
 * A subscriber's claim on one event. The inbox holds at most one claim for each `(source, eventId)`:
 * the same id from two publishers is two events. `attempt` is new for each handling, so a claim can
 * be told from the claim of an earlier handling of the same event.
 */
export interface Claim {
  readonly source: string;
  readonly eventId: Ulid;
  readonly attempt: Ulid;
  readonly claimedAt: Timestamp;
}

/**
 * `applied` when this claim is the first for the event, so its write was made, or left alone
 * because the row already held a newer `seq`. `duplicate` when the inbox already held the event,
 * so nothing was written.
 */
type Claimed = "applied" | "duplicate";

/**
 * The subscriber's inbox and its projections, written in one step. `apply` claims the event for
 * `(source, eventId)` and, only when the claim is new, writes `write` to its projection table:
 * inserted when the subject has no row, replaced when the row's `seq` is lower than the write's,
 * and left as it is otherwise. In the same step it stores `effects`, one `pending` row for each,
 * due at `claim.claimedAt`, unless a row with the same key `(source, eventId, effect)` is already
 * stored, which a replay after a rebuild finds. The claim, the write and the effects are stored
 * together or not at all, and a second `apply` for the same event stores nothing, however many run
 * at once. It throws when the store cannot take the step, and then nothing was stored.
 */
export interface Inbox {
  apply(claim: Claim, write: ProjectionWrite, effects?: readonly EffectDraft[]): Promise<Claimed>;
}

/**
 * An inbox a rebuild can empty and fill again. A rebuild takes the subscriber's copy of one source
 * back to what the publisher holds, so it needs two steps `apply` does not make.
 */
export interface RebuildInbox extends Inbox {
  /**
   * Deletes every claim of `source` and every row of `tables`, in one step: either both are gone or
   * neither is. The claims go with the rows because a claim with no row would make the replay of
   * its event a duplicate that writes nothing, and the row would never come back. The effects stay:
   * a replayed event finds its row by key and does not send its effect twice. It throws, and
   * deletes nothing, when a table is not one the inbox keeps.
   */
  wipe(source: string, tables: readonly string[]): Promise<void>;
  /**
   * Writes each of `writes` as `apply` writes a new claim's: inserted when the subject has no row,
   * replaced when the row's `seq` is lower than the write's, and left as it is otherwise. A
   * tombstone is a write like any other, so a deleted subject's row is replaced only by a higher
   * `seq`, and a live row that is newer than the snapshot keeps its place. It claims nothing, and
   * it may store its writes in more than one step: each is guarded, so a load that stopped part
   * way is finished by loading the same writes again.
   */
  load(writes: readonly ProjectionWrite[]): Promise<void>;
}
