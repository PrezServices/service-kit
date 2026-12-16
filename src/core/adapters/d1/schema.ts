import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * The kit's own table: the API keys that `service-kit admin` mints. Only a hash of the secret is
 * stored, so a read of this table never shows a key. A context's tables live in its own
 * `adapters/d1/schema.ts`, so this file changes only when the kit does.
 */
export const apiKeys = sqliteTable("api_keys", {
  keyId: text("id").primaryKey(),
  name: text("name").notNull(),
  secretHash: text("secret_hash").notNull(),
  createdAt: text("created_at").notNull(),
  revokedAt: text("revoked_at"),
});

/**
 * The events the service publishes. A row is written in the batch that stores the change it
 * describes, so a change has its event and an event has its change. `pos` is the order the feed
 * reads in, and a reader resumes from the last `pos` it saw. The INSERT gives it, as one more than
 * the highest `pos` there is, so the table needs no counter of its own, which Postgres does not write the way SQLite does.
 * `data` is the JSON of the full subject. While a type serves two versions a change has one row for
 * each, with the same `id` and `occurred_at` and their own `pos`. The unique index on `(id,
 * version)` is what makes an event id name one event, and the one on `(subject_type, subject_id,
 * subject_seq, version)` backs the one-event-for-each-change rule: the gate of an item write keeps a
 * second row from being tried, and the index would refuse one that was.
 */
export const outbox = sqliteTable(
  "outbox",
  {
    pos: integer("pos").primaryKey(),
    id: text("id").notNull(),
    type: text("type").notNull(),
    version: integer("version").notNull(),
    occurredAt: text("occurred_at").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    subjectSeq: integer("subject_seq").notNull(),
    data: text("data").notNull(),
  },
  (table) => [
    uniqueIndex("outbox_id_version_unique").on(table.id, table.version),
    uniqueIndex("outbox_subject_unique").on(
      table.subjectType,
      table.subjectId,
      table.subjectSeq,
      table.version,
    ),
  ],
);

/**
 * One row for each subscriber and each served version of an event, written in the batch that writes
 * the event, so a subscriber gets every version and its own `reads` picks the one it applies. The
 * relay sends the `pending` ones whose `next_attempt_at` has passed, and sets `sent` once the
 * subscriber's queue has accepted the message. Nothing here follows the message after that, and
 * there is no `dead` status: the subscriber owns its dead letter queue. `event_pos` is the `pos` of
 * the event's outbox row, copied here so the relay reads a subscriber's deliveries in event order
 * from `deliveries_pending` and reaches each event by its key. That index holds only the rows that
 * are not sent, so it stays the size of the backlog.
 */
export const deliveries = sqliteTable(
  "deliveries",
  {
    eventId: text("event_id").notNull(),
    subscriber: text("subscriber").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at").notNull(),
    eventPos: integer("event_pos").notNull(),
    version: integer("version").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.version, table.subscriber] }),
    index("deliveries_pending")
      .on(table.subscriber, table.eventPos)
      .where(sql`${table.status} <> 'sent'`),
  ],
);

/**
 * How far the outbox has been pruned: the highest `pos` the prune job has deleted. One row, with
 * `id` 1, that the job writes in the batch that deletes the events, and never lowers. Without a row
 * nothing was pruned. The feed answers a reader that asks for events from below `pos` that it was
 * pruned, and the next `pos` is above both the highest row and this one, so a `pos` is never given
 * twice, even when the newest events were pruned.
 */
export const prunedThrough = sqliteTable("pruned_through", {
  id: integer("id").primaryKey(),
  pos: integer("pos").notNull(),
});

/**
 * The events a subscriber has taken, one row for each `(source, event_id)`, so the same id from two
 * publishers cannot collide. `handle` inserts the claim `ON CONFLICT DO NOTHING` with `attempt`, a
 * new ULID for each handling, and every effect of the batch is gated on a row that carries that
 * attempt, so a repeat claims nothing and changes nothing.
 */
export const inbox = sqliteTable(
  "inbox",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    attempt: text("attempt").notNull(),
    claimedAt: text("claimed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.eventId] })],
);

/**
 * The version of each event type a subscriber has caught up at, one row for each `(source, type)`.
 * `version` is the version the subscriber's catch-up last finished at. A type with no row, or a row
 * with no `version`, has never caught up, and a subscriber that now reads a newer version than
 * `version` has switched: the catch-up rereads the feed at the version it reads, and only at the
 * end of the feed does it save that version. `pending_version` and `pending_after` are a catch-up
 * that stopped before the end of the feed: the version it was reading and the `pos` of the last
 * event it dealt with. A run that finishes sets `version` and clears both.
 */
export const readVersions = sqliteTable(
  "read_versions",
  {
    source: text("source").notNull(),
    type: text("type").notNull(),
    version: integer("version"),
    pendingVersion: integer("pending_version"),
    pendingAfter: integer("pending_after").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.source, table.type] })],
);

/**
 * The effects a subscriber owes to something outside its own database, one row for each
 * `(source, event_id, effect)`: the event that asked for it, and a name that tells it from the other
 * effects of the same event. `handle` inserts the row in the batch that claims the event, gated on
 * that claim, so an event that was claimed has its effects and an event that was claimed before has
 * no second row. The rebuild wipe never touches this table: a replayed event finds its row and
 * leaves it as it is. `body` is the JSON the target is sent, and `target` names where it goes.
 *
 * `status` is one of three words. `pending` is an effect not yet done, which the relay sends when
 * `next_attempt_at` has passed. `sent` is an effect the target answered with a 2xx. `dead` is an
 * effect that failed `attempts` times and is held until an operator sets it back to `pending`. Any
 * other value is a row the relay cannot read, which it logs and never sends. `effects_due` holds
 * only the rows that are neither sent nor dead, so it stays the size of the backlog.
 */
export const effects = sqliteTable(
  "effects",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    effect: text("effect").notNull(),
    target: text("target").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.source, table.eventId, table.effect] }),
    index("effects_due")
      .on(table.nextAttemptAt)
      .where(sql`${table.status} not in ('sent', 'dead')`),
  ],
);

/**
 * The events whose message the subscriber's dead letter queue took, which is to say the events the
 * queue gave up delivering after the last retry. A row is how ops see one. The dead letter consumer
 * inserts it `ON CONFLICT DO NOTHING`, so a message the queue delivers twice is recorded once, with
 * the time of the first.
 */
export const deadLetters = sqliteTable(
  "dead_letters",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    recordedAt: text("recorded_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.eventId] })],
);

/** One row for every delivery that reaches a webhook route, signed or not, so a bad sender leaves a trace. */
export const webhookLog = sqliteTable("webhook_log", {
  id: text("id").primaryKey(),
  source: text("source").notNull(),
  receivedAt: text("received_at").notNull(),
  signatureOk: integer("signature_ok").notNull(),
  body: text("body").notNull(),
});

/**
 * The event ids a source has delivered. The claim is inserted `ON CONFLICT DO NOTHING` and what a
 * delivery creates is gated on that insert, so a delivery sent many times creates once. `result_id`
 * is what the first delivery created, which a repeat answers with.
 */
export const webhookClaims = sqliteTable(
  "webhook_claims",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    resultId: text("result_id").notNull(),
    claimedAt: text("claimed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.eventId] })],
);
