import { eq, type SQL, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createD1ApiKeys } from "../../src/core/adapters/d1/api-keys.ts";
import type { Database } from "../../src/core/adapters/d1/database.ts";
import { createD1DeadLetters } from "../../src/core/adapters/d1/dead-letters.ts";
import { createD1EffectStore } from "../../src/core/adapters/d1/effects.ts";
import { createD1Inbox } from "../../src/core/adapters/d1/inbox.ts";
import { createD1Outbox, feedHead } from "../../src/core/adapters/d1/outbox.ts";
import {
  apiKeys,
  deadLetters,
  effects,
  inbox,
  webhookLog,
} from "../../src/core/adapters/d1/schema.ts";
import { createD1WebhookLog } from "../../src/core/adapters/d1/webhook-log.ts";
import type { EventDraft } from "../../src/core/events/outbox.ts";
import { mintApiKey } from "../../src/core/http/api-keys.ts";
import { systemClock } from "../../src/core/jobs/clock.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { apiKeysSuite } from "../ports/api-keys.suite.ts";
import { deadLettersSuite } from "../ports/dead-letters.suite.ts";
import { deliverySuite } from "../ports/delivery.suite.ts";
import { effectFlowSuite } from "../ports/effect-flow.suite.ts";
import { effectsSuite } from "../ports/effects.suite.ts";
import { eventFeedSuite } from "../ports/event-feed.suite.ts";
import { feedWindowSuite } from "../ports/feed-window.suite.ts";
import { inboxSuite } from "../ports/inbox.suite.ts";
import { versionsSuite } from "../ports/versions.suite.ts";
import { webhookLogSuite } from "../ports/webhook-log.suite.ts";
import { testSource, unsubscribed } from "./outbox.ts";

/**
 * What the port suites need that differs between the databases they run against, which is the
 * order a table is read in. SQLite has `rowid` and Postgres does not, so a database brings the
 * column to order the `probe` table by. The `probe` table itself is the caller's to create, because
 * its first column is a database's own way of numbering rows.
 */
export interface D1SuiteOptions {
  readonly database: Database;
  /** What `probe` is read in the order of: the order its rows were written in. */
  readonly probeOrder: SQL;
}

const ProbeRowSchema = z.object({
  id: z.string(),
  seq: z.number(),
  deleted: z.number(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  score: z.number().nullable(),
});

const HeadRowSchema = z.object({ pos: z.number() });

const ids = createIds(systemClock, systemRandomBytes);

/**
 * The port suites that have a D1 adapter, run against `options.database` under the name `name`: the
 * adapters are the production ones, and so are the tables, which the caller has created from the
 * migrations of its own database. The caller empties the tables before each test.
 */
export const d1PortSuites = (name: string, { database, probeOrder }: D1SuiteOptions): void => {
  apiKeysSuite(name, () => ({
    port: createD1ApiKeys(database),
    issue: async (keyName) => {
      const minted = await mintApiKey(
        { ids, clock: systemClock, randomBytes: systemRandomBytes },
        keyName,
      );
      await database.insert(apiKeys).values(minted.stored);
      return minted.key;
    },
    revoke: async (keyId) => {
      await database
        .update(apiKeys)
        .set({ revokedAt: systemClock.now() })
        .where(eq(apiKeys.keyId, keyId));
    },
  }));

  /** Stores an event the way a repository does: one batch, so the event and its deliveries stand or fall together. */
  const appendTo = (outbox: ReturnType<typeof createD1Outbox>) => async (event: EventDraft) => {
    await database.batch([...outbox.insert(event)]);
  };

  eventFeedSuite(name, () => {
    const outbox = createD1Outbox(database, unsubscribed);
    return { feed: outbox, append: appendTo(outbox) };
  });

  deliverySuite(name, (subscriptions) => {
    const outbox = createD1Outbox(database, { source: testSource, subscriptions });
    return { deliveries: outbox, append: appendTo(outbox) };
  });

  feedWindowSuite(name, (subscriptions) => {
    const outbox = createD1Outbox(database, { source: testSource, subscriptions });
    return {
      append: appendTo(outbox),
      feed: outbox,
      deliveries: outbox,
      head: async () => HeadRowSchema.parse((await feedHead(database))[0]).pos,
    };
  });

  versionsSuite(name, (subscriptions, versions) => {
    const outbox = createD1Outbox(database, { source: testSource, subscriptions, versions });
    return {
      store: outbox,
      append: async (event) => {
        await database.batch([...outbox.insert(event)]);
      },
    };
  });

  inboxSuite(name, () => ({
    inbox: createD1Inbox(database),
    rows: async () =>
      z
        .array(ProbeRowSchema)
        .parse(await database.all(sql`select * from probe order by ${probeOrder}`))
        .map((stored) => ({
          id: stored.id,
          seq: stored.seq,
          deleted: stored.deleted === 1,
          fields: { name: stored.name, email: stored.email, score: stored.score },
        })),
    claimed: async () => (await database.select().from(inbox)).length,
  }));

  describe(`the ${name} inbox`, () => {
    it("rolls the claim back when the write fails after it, so the event is taken when it comes again", async () => {
      const claim = {
        source: "alpha",
        eventId: UlidSchema.parse("01JE0000000000000000000001"),
        attempt: UlidSchema.parse("01JA0000000000000000000001"),
        claimedAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
      };
      const write = {
        table: "probe",
        id: UlidSchema.parse("01JZ0000000000000000000001"),
        seq: 1,
        deleted: false,
        fields: { name: "Ana", email: null, score: 1 },
      };
      const d1Inbox = createD1Inbox(database);
      // NaN is not a number the `seq` column takes, so the write fails after the claim in the same batch.
      await expect(d1Inbox.apply(claim, { ...write, seq: Number.NaN })).rejects.toThrow();
      expect(await database.select().from(inbox)).toEqual([]);
      expect(await d1Inbox.apply(claim, write)).toBe("applied");
    });

    it("rolls the effects back with the claim when the write fails after them", async () => {
      const claim = {
        source: "alpha",
        eventId: UlidSchema.parse("01JE0000000000000000000001"),
        attempt: UlidSchema.parse("01JA0000000000000000000001"),
        claimedAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
      };
      const write = {
        table: "probe",
        id: UlidSchema.parse("01JZ0000000000000000000001"),
        seq: Number.NaN,
        deleted: false,
        fields: { name: "Ana", email: null, score: 1 },
      };
      const d1Inbox = createD1Inbox(database);
      const draft = { effect: "welcome", target: "mail", body: { to: "ana" } };
      await expect(d1Inbox.apply(claim, write, [draft])).rejects.toThrow();
      expect(await database.select().from(effects)).toEqual([]);
      expect(await d1Inbox.apply(claim, { ...write, seq: 1 }, [draft])).toBe("applied");
      expect(await database.select().from(effects)).toHaveLength(1);
    });
  });

  const effectsHarness = () => ({
    inbox: createD1Inbox(database),
    store: createD1EffectStore(database),
    rows: () => database.select().from(effects).all(),
    plant: async (row: typeof effects.$inferInsert) => {
      await database.insert(effects).values(row);
    },
    projected: async () =>
      z
        .array(z.object({ id: z.string() }))
        .parse(await database.all(sql`select id from probe order by ${probeOrder}`))
        .map((stored) => stored.id),
  });

  effectsSuite(name, effectsHarness);
  effectFlowSuite(name, effectsHarness);

  deadLettersSuite(name, () => ({
    deadLetters: createD1DeadLetters(database),
    letters: async () =>
      (await database.select().from(deadLetters)).map((stored) => ({
        source: stored.source,
        eventId: UlidSchema.parse(stored.eventId),
        recordedAt: TimestampSchema.parse(stored.recordedAt),
      })),
  }));

  webhookLogSuite(name, () => ({
    log: createD1WebhookLog(database),
    readAll: async () =>
      (await database.select().from(webhookLog)).map((row) => ({
        id: UlidSchema.parse(row.id),
        source: row.source,
        receivedAt: TimestampSchema.parse(row.receivedAt),
        signatureOk: row.signatureOk === 1,
        body: row.body,
      })),
  }));
};
