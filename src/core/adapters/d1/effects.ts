import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import type {
  EffectKey,
  EffectStore,
  PendingEffect,
  UnreadableEffect,
} from "../../events/effects.ts";
import { readEffect } from "../../schemas/effect-row.ts";
import type { Database } from "./database.ts";
import { effects } from "./schema.ts";

/**
 * A row that is neither sent nor dead. Literals, not parameters, and the words of the partial index
 * `effects_due`, so the index applies.
 */
const notEnded = sql`${effects.status} not in ('sent', 'dead')`;

const named = (key: EffectKey) =>
  and(
    eq(effects.source, key.source),
    eq(effects.eventId, key.eventId),
    eq(effects.effect, key.effect),
  );

/**
 * The effects in D1. `due` is one read: each row that is due is given its place among the rows of
 * its target, oldest first, with `row_number() over (partition by target ...)`, and a row past
 * `perTarget` is dropped before the rows are ordered and cut at `limit`. A window function is plain
 * SQL that SQLite and Postgres both run. `markSent` and `recordFailure` are one `UPDATE` each, gated
 * on `status = 'pending'` in the statement itself, so a late answer for a row that is sent or dead
 * changes nothing. `redrive` is one `UPDATE ... RETURNING`, so its count is the rows it changed.
 */
export const createD1EffectStore = (db: Database): EffectStore => ({
  due: async (now, limit, perTarget) => {
    const ranked = db
      .select({
        source: effects.source,
        eventId: effects.eventId,
        effect: effects.effect,
        target: effects.target,
        body: effects.body,
        status: effects.status,
        attempts: effects.attempts,
        nextAttemptAt: effects.nextAttemptAt,
        place:
          sql<number>`row_number() over (partition by ${effects.target} order by ${effects.nextAttemptAt}, ${effects.source}, ${effects.eventId}, ${effects.effect})`.as(
            "place",
          ),
      })
      .from(effects)
      .where(and(notEnded, lte(effects.nextAttemptAt, now)))
      .as("ranked");
    const rows = await db
      .select()
      .from(ranked)
      .where(lte(ranked.place, perTarget))
      .orderBy(
        asc(ranked.nextAttemptAt),
        asc(ranked.source),
        asc(ranked.eventId),
        asc(ranked.effect),
      )
      .limit(limit);
    const pending: PendingEffect[] = [];
    const unreadable: UnreadableEffect[] = [];
    for (const row of rows) {
      const key = { source: row.source, eventId: row.eventId, effect: row.effect };
      const read = readEffect(key, row);
      if (read.ok) {
        pending.push(read.value);
      } else {
        unreadable.push({ key, problem: read.error });
      }
    }
    return { pending, unreadable };
  },
  markSent: async (key) => {
    await db
      .update(effects)
      .set({ status: "sent" })
      .where(and(named(key), eq(effects.status, "pending")));
  },
  recordFailure: async (key, nextAttemptAt, dead) => {
    await db
      .update(effects)
      .set({
        attempts: sql`${effects.attempts} + 1`,
        nextAttemptAt,
        status: dead ? "dead" : "pending",
      })
      .where(and(named(key), eq(effects.status, "pending")));
  },
  redrive: async ({ effect, since }, now) => {
    const redriven = await db
      .update(effects)
      .set({ status: "pending", attempts: 0, nextAttemptAt: now })
      .where(
        and(
          eq(effects.status, "dead"),
          effect === undefined ? undefined : eq(effects.effect, effect),
          since === undefined ? undefined : gte(effects.createdAt, since),
        ),
      )
      .returning({ effect: effects.effect });
    return redriven.length;
  },
});
