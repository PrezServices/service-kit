import { sql } from "drizzle-orm";
import {
  bigint,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * The Postgres mirror of `schema.ts`: the same tables, columns in the same order, the same keys and
 * indexes, so the D1 adapters' SQL runs on either. It is not an adapter: the Postgres adapter in
 * `src/adapters/postgres/` imports its tables. `drizzle.pg.config.ts` turns it into
 * `migrations/pg/`, and `service-kit db-drift` refuses a mirror that differs from `schema.ts` and
 * a `migrations/pg/` that is behind it.
 *
 * Types map one to one and are chosen so the same bound values work on both:
 * - `text` stays `text`. Every timestamp is an ISO-8601 UTC text, which sorts and compares as text
 *   on both, so no column is a `timestamptz`.
 * - `integer` stays `integer`, which holds 32 bits where SQLite's holds 64, with the exceptions
 *   that hold a `pos`, which grows without bound: `outbox.pos`, `deliveries.event_pos`,
 *   `pruned_through.pos` and `read_versions.pending_after` are `bigint`, read as a JS number.
 *   `service-kit schema-parity` lists them as the only exceptions.
 * - `webhook_log.signature_ok` stays an `integer` 0 or 1, not a `boolean`, because the adapter binds
 *   a number and Postgres does not take a number for a `boolean`.
 *
 * The service's tables are mirrored in `src/adapters/d1/schema.pg.ts`.
 */
export const apiKeys = pgTable("api_keys", {
  keyId: text("id").primaryKey(),
  name: text("name").notNull(),
  secretHash: text("secret_hash").notNull(),
  createdAt: text("created_at").notNull(),
  revokedAt: text("revoked_at"),
});

export const outbox = pgTable(
  "outbox",
  {
    pos: bigint("pos", { mode: "number" }).primaryKey(),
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

export const deliveries = pgTable(
  "deliveries",
  {
    eventId: text("event_id").notNull(),
    subscriber: text("subscriber").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at").notNull(),
    eventPos: bigint("event_pos", { mode: "number" }).notNull(),
    version: integer("version").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.version, table.subscriber] }),
    index("deliveries_pending")
      .on(table.subscriber, table.eventPos)
      .where(sql`${table.status} <> 'sent'`),
  ],
);

export const prunedThrough = pgTable("pruned_through", {
  id: integer("id").primaryKey(),
  pos: bigint("pos", { mode: "number" }).notNull(),
});

export const inbox = pgTable(
  "inbox",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    attempt: text("attempt").notNull(),
    claimedAt: text("claimed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.eventId] })],
);

export const readVersions = pgTable(
  "read_versions",
  {
    source: text("source").notNull(),
    type: text("type").notNull(),
    version: integer("version"),
    pendingVersion: integer("pending_version"),
    pendingAfter: bigint("pending_after", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.source, table.type] })],
);

export const effects = pgTable(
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

export const deadLetters = pgTable(
  "dead_letters",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    recordedAt: text("recorded_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.eventId] })],
);

export const webhookLog = pgTable("webhook_log", {
  id: text("id").primaryKey(),
  source: text("source").notNull(),
  receivedAt: text("received_at").notNull(),
  signatureOk: integer("signature_ok").notNull(),
  body: text("body").notNull(),
});

export const webhookClaims = pgTable(
  "webhook_claims",
  {
    source: text("source").notNull(),
    eventId: text("event_id").notNull(),
    resultId: text("result_id").notNull(),
    claimedAt: text("claimed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.source, table.eventId] })],
);
