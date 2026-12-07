import type { Timestamp, Ulid } from "../schemas/brands.ts";

/**
 * An event the subscriber's queue gave up delivering. The same event from two publishers is two
 * dead letters, as it is two inbox claims, so a letter is named by `(source, eventId)`.
 */
export interface DeadLetter {
  readonly source: string;
  readonly eventId: Ulid;
  /** When the subscriber recorded it, which is after the queue gave up on it. */
  readonly recordedAt: Timestamp;
}

/**
 * Where a subscriber keeps the dead letters it has seen, so ops can read them. `recorded` when the
 * letter is the first for its event, `known` when the event was recorded before, and then the first
 * record is left as it was, `recordedAt` included. It throws when the store cannot take the letter,
 * and then nothing was stored. Recording is all it does: a letter is never sent anywhere, and
 * re-sending one is a job of its own.
 */
export interface DeadLetters {
  record(letter: DeadLetter): Promise<"recorded" | "known">;
}
