import { and, asc, eq, gt, lte, ne, notInArray, or, type SQL, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type {
  DeliveryStore,
  DueDeliveries,
  PendingDelivery,
  Subscription,
  UnreadableDelivery,
} from "../../events/delivery.ts";
import { type EventVersions, expandVersions } from "../../events/event-versions.ts";
import type { EventDraft, EventFeed } from "../../events/outbox.ts";
import type { Timestamp } from "../../schemas/brands.ts";
import { readDelivery } from "../../schemas/delivery-row.ts";
import { parseStoredEvent } from "../../schemas/stored-event.ts";
import type { Database } from "./database.ts";
import { deliveries, outbox, prunedThrough } from "./schema.ts";

/**
 * The two statements that store an event: its rows in the outbox, one for each version served, then
 * its deliveries. A repository puts them in the batch that stores the change, so the change, the
 * event and each subscriber's delivery are stored together or not at all. They are always two,
 * whatever the number of versions, so a caller may count on the place of the statements after them.
 */
type EventStatements = readonly [BatchItem<"sqlite">, BatchItem<"sqlite">];

export interface D1Outbox extends EventFeed, DeliveryStore {
  /** The statements that store `event`, for a batch that also stores its change. */
  insert(event: EventDraft): EventStatements;
  /** As `insert`, but stored only when `gate` holds, so a change that was refused leaves no event. */
  insertWhen(event: EventDraft, gate: SQL): EventStatements;
}

export interface D1OutboxOptions {
  readonly source: string;
  readonly subscriptions: readonly Subscription[];
  /** The versions the service serves of each type. Without it every event is stored at the version it was built at. */
  readonly versions?: EventVersions;
}

/**
 * True while the outbox holds no row for the change `subject` names, which is a subject and the
 * `seq` it reached. It is the half of an item write's gate that a writer who lost cannot pass: the
 * writer who won, and a rival who made the same `seq` first, both leave the item at that `seq`, and
 * only the winner's batch finds no row yet. The other half is a test that the item stands at that
 * `seq`. It is plain SQL that reads the tables, so Postgres runs it as well.
 */
export const notAnnounced = (subject: EventDraft["subject"]): SQL =>
  sql`not exists (select 1 from ${outbox} where ${outbox.subjectType} = ${subject.type} and ${outbox.subjectId} = ${subject.id} and ${outbox.subjectSeq} = ${subject.seq})`;

/**
 * The `pos` of the head of the feed: the higher of the newest row and the `pos` the feed was pruned
 * through, 0 for a feed that never held an event. The newest row may be gone, so the table alone
 * would hand its `pos` out again. A subquery over a union, because `max` takes one table, and it is
 * plain SQL that SQLite and Postgres both run.
 */
const headOf = sql`(select coalesce(max(heads.pos), 0) from (select max(${outbox.pos}) as pos from ${outbox} union all select ${prunedThrough.pos} as pos from ${prunedThrough}) as heads)`;

/**
 * The head of the feed as a query, for a batch that reads what the head stands for in the same unit
 * as the head. D1 runs one batch at a time, so what the batch reads next is the state at that `pos`.
 */
export const feedHead = (db: Database) =>
  db.all<{ readonly pos: number }>(sql`select ${headOf} as pos`);

/** A delivery that is not sent. A literal, not a parameter, so the partial index on it applies. */
const notSent = sql`${deliveries.status} <> 'sent'`;

/**
 * An event the prune job deletes: one that occurred before `cutoff` and has no delivery of its own
 * version that is not sent. An event nobody takes has no delivery, so it qualifies once it is old.
 * The rows of one event at two versions are two events here, each with its own deliveries.
 */
const prunable = (cutoff: Timestamp) =>
  sql`${outbox.occurredAt} < ${cutoff} and not exists (select 1 from ${deliveries} where ${deliveries.eventId} = ${outbox.id} and ${deliveries.version} = ${outbox.version} and ${notSent})`;

const byEventThenSubscriber = (
  left: { readonly eventPos: number; readonly subscriber: string },
  right: { readonly eventPos: number; readonly subscriber: string },
): number => {
  if (left.eventPos !== right.eventPos) {
    return left.eventPos - right.eventPos;
  }
  if (left.subscriber === right.subscriber) {
    return 0;
  }
  return left.subscriber < right.subscriber ? -1 : 1;
};

/**
 * The statements one read of the due deliveries runs, as one batch: first the count of what is owed
 * to subscribers that are not listed, then for each listed subscriber its next `perSubscriber`
 * deliveries that are not sent and are due, in the order of their event. Each of those is a search
 * of `deliveries_pending` by subscriber, which hands its rows back in event order, and the event of
 * each row is a lookup by key, so it costs what it returns. The count does not: it walks
 * `deliveries_pending` from end to end, every row that is not sent, whatever `perSubscriber` is. It
 * never reads a row that is sent, so what it costs grows with the backlog and not with the table.
 */
export const drainStatements = (
  db: Database,
  now: Timestamp,
  subscribers: readonly string[],
  perSubscriber: number,
) => {
  const listed = [...new Set(subscribers)];
  const unlisted = db
    .select({
      subscriber: deliveries.subscriber,
      count: sql<number>`cast(count(*) as integer)`,
    })
    .from(deliveries)
    .where(and(notSent, notInArray(deliveries.subscriber, listed)))
    .groupBy(deliveries.subscriber)
    .orderBy(asc(deliveries.subscriber));
  const owedTo = (subscriber: string) =>
    db
      .select({
        eventId: deliveries.eventId,
        // Aliased, because a batch hands its rows back as objects keyed by column name, so two
        // columns of one name, this and the event's `version`, would leave one value and shift the rest.
        deliveryVersion: sql<number>`${deliveries.version}`.as("delivery_version"),
        eventPos: deliveries.eventPos,
        status: deliveries.status,
        attempts: deliveries.attempts,
        subscriber: deliveries.subscriber,
        pos: outbox.pos,
        id: outbox.id,
        type: outbox.type,
        version: outbox.version,
        occurredAt: outbox.occurredAt,
        subjectType: outbox.subjectType,
        subjectId: outbox.subjectId,
        subjectSeq: outbox.subjectSeq,
        data: outbox.data,
      })
      .from(deliveries)
      .leftJoin(outbox, and(eq(outbox.pos, deliveries.eventPos), eq(outbox.id, deliveries.eventId)))
      .where(
        and(eq(deliveries.subscriber, subscriber), notSent, lte(deliveries.nextAttemptAt, now)),
      )
      .orderBy(asc(deliveries.eventPos))
      .limit(perSubscriber);
  return { unlisted, owed: listed.map((subscriber) => owedTo(subscriber)) } as const;
};

/**
 * The events a database holds and the deliveries they are owed, read through `parseStoredEvent`,
 * in `pos` order. The rows of an event are one INSERT of a `union all`, one select for each version
 * served, each numbered one above the one before, so a write leaves a row for every version or for
 * none. SQLite and Postgres both work out the whole select before the first row is inserted, so the
 * numbers count from the head as it stood before the statement. The deliveries of an event are one
 * INSERT that pairs each of the event's rows with each of its subscribers, so they are stored only
 * when the rows exist, and no gate of their own is needed: a refused change leaves no event, and an
 * event that is not there is owed to nobody. Every statement is plain SQL that SQLite and Postgres
 * both run: the outbox gives its own `pos`, the subscribers are a `values` list, and an integer that
 * is bound in a select list is cast.
 */
export const createD1Outbox = (db: Database, options: D1OutboxOptions): D1Outbox => {
  const subscribersOf = (event: EventDraft): string[] =>
    options.subscriptions
      .filter((subscription) => subscription.types.includes(event.type))
      .map((subscription) => subscription.subscriber);
  // `values` takes at least one row, so an event nobody takes pairs with one null subscriber, which
  // the `where` drops. That keeps the statement one shape for every number of subscribers.
  const deliveriesOf = (event: EventDraft) => {
    const subscribers = subscribersOf(event);
    const rows =
      subscribers.length === 0
        ? sql`(cast(null as text))`
        : sql.join(
            subscribers.map((subscriber) => sql`(cast(${subscriber} as text))`),
            sql`, `,
          );
    return db
      .insert(deliveries)
      .select(
        sql`select ${outbox.id}, owed.column1, 'pending', 0, ${event.occurredAt}, ${outbox.pos}, ${outbox.version} from ${outbox} cross join (values ${rows}) as owed where ${outbox.id} = ${event.id} and owed.column1 is not null`,
      );
  };
  // One select for each version, numbered one above the one before, from one above the head for the
  // first, 1 for the first event of a feed. The INSERT numbers its own rows, and `headOf` reads the
  // table it inserts into, so the database works out every select before it inserts the first. D1
  // runs one batch at a time, so two writers never read the same head. On Postgres under READ
  // COMMITTED they do, and one of them fails on the primary key, so a Postgres port gives `pos` an
  // identity or a sequence, or retries on the unique violation.
  const eventRows = (versions: readonly EventDraft[], gate?: SQL) => {
    const selects = sql.join(
      versions.map(
        (event, at) =>
          sql`select (${headOf} + ${at + 1}), ${event.id}, ${event.type}, cast(${event.version} as integer), ${event.occurredAt}, ${event.subject.type}, ${event.subject.id}, cast(${event.subject.seq} as integer), ${JSON.stringify(event.data)}`,
      ),
      sql` union all `,
    );
    return db
      .insert(outbox)
      .select(
        gate === undefined ? selects : sql`select * from (${selects}) as versions where ${gate}`,
      );
  };
  const statements = (event: EventDraft, gate?: SQL): EventStatements => [
    eventRows(expandVersions(options.versions, event), gate),
    deliveriesOf(event),
  ];
  return {
    read: async ({ after, types, limit }) => {
      if (types?.length === 0) {
        return [];
      }
      const rows = await db
        .select()
        .from(outbox)
        .where(
          and(
            gt(outbox.pos, after),
            types === undefined
              ? undefined
              : or(
                  ...types.map((selector) =>
                    and(eq(outbox.type, selector.type), eq(outbox.version, selector.version)),
                  ),
                ),
          ),
        )
        .orderBy(asc(outbox.pos))
        .limit(limit);
      return rows.map((row) => {
        const data: unknown = JSON.parse(row.data);
        return parseStoredEvent({
          pos: row.pos,
          source: options.source,
          id: row.id,
          type: row.type,
          version: row.version,
          occurredAt: row.occurredAt,
          subject: { type: row.subjectType, id: row.subjectId, seq: row.subjectSeq },
          data,
        });
      });
    },
    prunedThrough: async () => {
      const [row] = await db.select({ pos: prunedThrough.pos }).from(prunedThrough).limit(1);
      return row?.pos ?? 0;
    },
    prune: async (cutoff) => {
      // One batch: the record first, from the rows the next two statements delete, then their
      // deliveries, then the rows. The record only ever goes up.
      const [, , deleted, [recorded]] = await db.batch([
        db
          .insert(prunedThrough)
          .select(
            sql`select 1, highest.pos from (select max(${outbox.pos}) as pos from ${outbox} where ${prunable(cutoff)}) as highest where highest.pos is not null on conflict (${sql.identifier("id")}) do update set ${sql.identifier("pos")} = excluded.${sql.identifier("pos")} where excluded.${sql.identifier("pos")} > ${prunedThrough.pos}`,
          ),
        db
          .delete(deliveries)
          .where(
            sql`exists (select 1 from ${outbox} where ${outbox.id} = ${deliveries.eventId} and ${outbox.version} = ${deliveries.version} and ${prunable(cutoff)})`,
          ),
        db.delete(outbox).where(prunable(cutoff)).returning({ pos: outbox.pos }),
        db.select({ pos: prunedThrough.pos }).from(prunedThrough).limit(1),
      ]);
      return { pruned: deleted.length, prunedThrough: recorded?.pos ?? 0 };
    },
    insert: (event) => statements(event),
    insertWhen: (event, gate) => statements(event, gate),
    due: async (now, subscribers, perSubscriber): Promise<DueDeliveries> => {
      const drained = drainStatements(db, now, subscribers, perSubscriber);
      const [unlisted, ...owed] = await db.batch([drained.unlisted, ...drained.owed]);
      const pending: PendingDelivery[] = [];
      const unreadable: UnreadableDelivery[] = [];
      for (const row of owed.flat().toSorted(byEventThenSubscriber)) {
        const read = readDelivery({
          status: row.status,
          attempts: row.attempts,
          subscriber: row.subscriber,
          event: {
            pos: row.pos,
            source: options.source,
            id: row.id,
            type: row.type,
            version: row.version,
            occurredAt: row.occurredAt,
            subject: { type: row.subjectType, id: row.subjectId, seq: row.subjectSeq },
            data: row.data,
          },
        });
        if (read.ok) {
          pending.push(read.value);
        } else {
          unreadable.push({
            eventId: row.eventId,
            version: row.deliveryVersion,
            subscriber: row.subscriber,
            problem: read.error,
          });
        }
      }
      return { pending, unreadable, unlisted };
    },
    markSent: async (eventId, version, subscriber) => {
      await db
        .update(deliveries)
        .set({ status: "sent" })
        .where(
          and(
            eq(deliveries.eventId, eventId),
            eq(deliveries.version, version),
            eq(deliveries.subscriber, subscriber),
          ),
        );
    },
    recordFailure: async (eventId, version, subscriber, nextAttemptAt) => {
      await db
        .update(deliveries)
        .set({ attempts: sql`${deliveries.attempts} + 1`, nextAttemptAt })
        .where(
          and(
            eq(deliveries.eventId, eventId),
            eq(deliveries.version, version),
            eq(deliveries.subscriber, subscriber),
            ne(deliveries.status, "sent"),
          ),
        );
    },
  };
};
