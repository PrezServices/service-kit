import { and, eq, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { effectBodyText } from "../../events/effects.ts";
import type { RebuildInbox } from "../../events/inbox.ts";
import type { ProjectionWrite } from "../../events/projection.ts";
import type { Database } from "./database.ts";
import { effects, inbox } from "./schema.ts";

/**
 * The table a projection write goes to, declared from the write: `id`, `seq` and `deleted`, then
 * one column for each field, in the order the write holds them. Drizzle needs a table to build the
 * statement and the table is the subscriber's, so it is declared here and not in `schema.ts`. Every
 * field is declared as text because the statement carries its values itself and nothing is mapped.
 * A column is named by its key.
 */
const tableOf = (write: ProjectionWrite) =>
  sqliteTable(write.table, {
    id: text().primaryKey(),
    seq: integer().notNull(),
    deleted: integer().notNull(),
    ...Object.fromEntries(Object.keys(write.fields).map((name) => [name, text()])),
  });

const claimedBy = (claim: { readonly source: string; readonly eventId: string }) =>
  and(eq(inbox.source, claim.source), eq(inbox.eventId, claim.eventId));

const join = (parts: readonly SQL[]): SQL => sql.join([...parts], sql`, `);

/** How many writes one batch of a load holds. Each is one statement, and a batch is one subrequest. */
const loadChunk = 100;

/**
 * The statement parts that store `write`: the `select` list of its values, and the upsert that keeps
 * the row whose `seq` is higher.
 */
const storing = (write: ProjectionWrite) => {
  const target = tableOf(write);
  // `seq` and `deleted` are cast because a parameter in a `select` list has no type of its own,
  // and a database that does not take it from the column it is inserted into reads it as text.
  const values = join([
    sql`${write.id}`,
    sql`cast(${write.seq} as integer)`,
    sql`cast(${write.deleted ? 1 : 0} as integer)`,
    ...Object.values(write.fields).map((value) => sql`${value}`),
  ]);
  // Written here and not with `onConflictDoUpdate`, because that names the conflict target with its
  // table (`"probe"."id"`), which SQLite reads and Postgres refuses.
  const upsert = sql`on conflict (${sql.identifier("id")}) do update set ${join(
    ["seq", "deleted", ...Object.keys(write.fields)].map(
      (name) => sql`${sql.identifier(name)} = excluded.${sql.identifier(name)}`,
    ),
  )} where excluded.${sql.identifier("seq")} > ${target.seq}`;
  return { target, values, upsert };
};

/**
 * The inbox and the projection tables in D1. D1 has no transactions, so `apply` is one batch, which
 * D1 runs as a unit and rolls back whole when a statement fails:
 *
 * 1. the claim, inserted `ON CONFLICT DO NOTHING`, so a second claim for the event stores nothing;
 * 2. the projection row, stored only when the inbox holds a claim that carries this handling's
 *    `attempt`, so a repeat writes nothing. The guard on `seq` is in the statement itself, in
 *    `ON CONFLICT (id) DO UPDATE ... WHERE excluded.seq > seq`, so two events of one subject that
 *    are handled at once cannot leave the older one in the row;
 * 3. a read of the claim, whose `attempt` says whose it is;
 * 4. one row of `effects` for each effect the event asks for, stored on the same guard as the
 *    projection row, `ON CONFLICT DO NOTHING` on the key, so a replay of an event whose claim was
 *    wiped finds its row and leaves it as it is. Status, attempts and the status literals are
 *    written in the statement, and the text values are bound.
 *
 * `wipe` is one batch too: the delete of the source's claims and of each table's rows, and no
 * effect, because an effect is not a copy of the publisher's state. `load` is
 * one statement for each write, with the same upsert, in batches of at most `loadChunk`. Each write
 * is guarded on its own, so a load that stopped between batches is finished by loading again.
 *
 * A projection table has the columns `id` (its primary key), `seq` and `deleted`, and one column
 * for each field of the projection. Its name and columns come from a `Projection` that
 * `defineProjection` has checked, and drizzle quotes each of them.
 */
export const createD1Inbox = (db: Database): RebuildInbox => {
  return {
    apply: async (claim, write, drafts = []) => {
      const { target, values, upsert } = storing(write);
      const claimedByThis = sql`exists (select 1 from ${inbox} where ${inbox.source} = ${claim.source} and ${inbox.eventId} = ${claim.eventId} and ${inbox.attempt} = ${claim.attempt})`;
      const effectRows = drafts.map((draft) =>
        db
          .insert(effects)
          .select(
            sql`select ${claim.source}, ${claim.eventId}, ${draft.effect}, ${draft.target}, ${effectBodyText(draft.body)}, 'pending', 0, ${claim.claimedAt}, ${claim.claimedAt} where ${claimedByThis} on conflict do nothing`,
          ),
      );
      const [, , claims] = await db.batch([
        db
          .insert(inbox)
          .values({
            source: claim.source,
            eventId: claim.eventId,
            attempt: claim.attempt,
            claimedAt: claim.claimedAt,
          })
          .onConflictDoNothing(),
        db.insert(target).select(sql`select ${values} where ${claimedByThis} ${upsert}`),
        db.select({ attempt: inbox.attempt }).from(inbox).where(claimedBy(claim)),
        ...effectRows,
      ]);
      return claims[0]?.attempt === claim.attempt ? "applied" : "duplicate";
    },
    wipe: async (source, tables) => {
      await db.batch([
        db.delete(inbox).where(eq(inbox.source, source)),
        ...tables.map((name) => db.delete(sqliteTable(name, {}))),
      ]);
    },
    load: async (writes) => {
      const batches = writes
        .map((write) => {
          const { target, values, upsert } = storing(write);
          return db.insert(target).select(sql`select ${values} where 1 = 1 ${upsert}`);
        })
        .reduce<[BatchItem<"sqlite">, ...BatchItem<"sqlite">[]][]>((filled, statement) => {
          const last = filled.at(-1);
          if (last !== undefined && last.length < loadChunk) {
            last.push(statement);
          } else {
            filled.push([statement]);
          }
          return filled;
        }, []);
      await batches.reduce(async (previous: Promise<void>, batch) => {
        await previous;
        await db.batch(batch);
      }, Promise.resolve());
    },
  };
};
