import type { DeadLetters } from "../../events/dead-letters.ts";
import type { Database } from "./database.ts";
import { deadLetters } from "./schema.ts";

/**
 * The dead letters in D1. One statement does it: the insert is `ON CONFLICT DO NOTHING` and
 * `returning` says whether it stored a row, so two records of one event at once store one row and
 * both say what became of theirs.
 */
export const createD1DeadLetters = (db: Database): DeadLetters => ({
  record: async (letter) => {
    const stored = await db
      .insert(deadLetters)
      .values({
        source: letter.source,
        eventId: letter.eventId,
        recordedAt: letter.recordedAt,
      })
      .onConflictDoNothing()
      .returning({ eventId: deadLetters.eventId });
    return stored.length === 0 ? "known" : "recorded";
  },
});
