import { describe, expect, it } from "vitest";
import { createMemoryApiKeys } from "../../src/core/adapters/memory/api-keys.ts";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryDeadLetters } from "../../src/core/adapters/memory/dead-letters.ts";
import {
  createMemoryEffects,
  type MemoryEffectRow,
} from "../../src/core/adapters/memory/effects.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import { createMemoryRateLimit } from "../../src/core/adapters/memory/rate-limit.ts";
import { createMemoryWebhookLog } from "../../src/core/adapters/memory/webhook-log.ts";
import type { EventDraft } from "../../src/core/events/outbox.ts";
import { parseApiKey } from "../../src/core/http/api-keys.ts";
import { systemClock } from "../../src/core/jobs/clock.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { testSource, unsubscribed } from "../support/outbox.ts";
import { probeProjection } from "../support/probe.ts";
import { apiKeysSuite } from "./api-keys.suite.ts";
import { clockSuite } from "./clock.suite.ts";
import { deadLettersSuite } from "./dead-letters.suite.ts";
import { deliverySuite } from "./delivery.suite.ts";
import { effectFlowSuite } from "./effect-flow.suite.ts";
import { effectsSuite } from "./effects.suite.ts";
import { eventFeedSuite } from "./event-feed.suite.ts";
import { feedWindowSuite } from "./feed-window.suite.ts";
import { idsSuite } from "./ids.suite.ts";
import { inboxSuite } from "./inbox.suite.ts";
import { rateLimitSuite } from "./rate-limit.suite.ts";
import { versionsSuite } from "./versions.suite.ts";
import { webhookLogSuite } from "./webhook-log.suite.ts";

const start = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

const keyIdOf = (key: string) => {
  const parsed = parseApiKey(key);
  if (parsed === undefined) {
    throw new Error("The store issued a key the kit cannot parse.");
  }
  return parsed.keyId;
};

clockSuite("the system clock", () => systemClock);
clockSuite("the manual clock", () => createManualClock(start));
idsSuite("over the manual clock", () => createIds(createManualClock(start), systemRandomBytes));
idsSuite("over the system clock", () => createIds(systemClock, systemRandomBytes));

apiKeysSuite("memory", () => {
  const clock = createManualClock(start);
  const ids = createIds(clock, systemRandomBytes);
  const memory = createMemoryApiKeys({ ids, clock, randomBytes: systemRandomBytes });
  return {
    port: memory,
    issue: (name) => memory.issue(name),
    revoke: (keyId) => {
      memory.revoke(keyId);
      return Promise.resolve();
    },
  };
});

/** Stores an event into a memory outbox the way a repository does, one step that cannot be half done. */
const appendTo = (outbox: ReturnType<typeof createMemoryOutbox>) => (event: EventDraft) =>
  Promise.resolve().then(() => {
    outbox.append(event);
  });

eventFeedSuite("memory", () => {
  const outbox = createMemoryOutbox(unsubscribed);
  return { feed: outbox, append: appendTo(outbox) };
});

deliverySuite("memory", (subscriptions) => {
  const outbox = createMemoryOutbox({ source: testSource, subscriptions });
  return { deliveries: outbox, append: appendTo(outbox) };
});

feedWindowSuite("memory", (subscriptions) => {
  const outbox = createMemoryOutbox({ source: testSource, subscriptions });
  return {
    append: appendTo(outbox),
    feed: outbox,
    deliveries: outbox,
    head: () => Promise.resolve(outbox.head()),
  };
});

versionsSuite("memory", (subscriptions, versions) => {
  const outbox = createMemoryOutbox({ source: testSource, subscriptions, versions });
  return {
    store: outbox,
    append: (event) =>
      Promise.resolve().then(() => {
        outbox.append(event);
      }),
  };
});

inboxSuite("memory", () => {
  const inbox = createMemoryInbox([probeProjection]);
  return {
    inbox,
    rows: () => Promise.resolve(inbox.rows(probeProjection.table)),
    claimed: () => Promise.resolve(inbox.claimed()),
  };
});

const memoryEffects = () => {
  const effects = createMemoryEffects();
  const inbox = createMemoryInbox([probeProjection], effects);
  return {
    inbox,
    store: effects,
    rows: () => Promise.resolve(effects.all()),
    plant: (row: MemoryEffectRow) => {
      effects.plant(row);
      return Promise.resolve();
    },
    projected: () => Promise.resolve(inbox.rows(probeProjection.table).map((row) => row.id)),
  };
};

effectsSuite("memory", memoryEffects);
effectFlowSuite("memory", memoryEffects);

deadLettersSuite("memory", () => {
  const deadLetters = createMemoryDeadLetters();
  return { deadLetters, letters: () => Promise.resolve(deadLetters.letters()) };
});

webhookLogSuite("memory", () => {
  const log = createMemoryWebhookLog();
  return { log, readAll: () => Promise.resolve(log.all()) };
});

rateLimitSuite("memory", 20, () =>
  Promise.resolve(createMemoryRateLimit({ clock: createManualClock(start) })),
);

describe("the manual clock", () => {
  it("reads the start it was given until it is advanced", () => {
    const clock = createManualClock(start);
    expect(clock.now()).toBe(start);
    expect(clock.now()).toBe(start);
  });

  it("moves by exactly the milliseconds it is advanced", () => {
    const clock = createManualClock(start);
    clock.advance(1500);
    clock.advance(500);
    expect(clock.now()).toBe("2026-11-27T12:00:02.000Z");
  });
});

const buildStore = () => {
  const clock = createManualClock(start);
  const ids = createIds(clock, systemRandomBytes);
  const memory = createMemoryApiKeys({ ids, clock, randomBytes: systemRandomBytes });
  return { clock, ids, memory };
};

describe("the memory webhook log", () => {
  it("says which delivery it already holds when it refuses a second one", async () => {
    const log = createMemoryWebhookLog();
    const entry = {
      id: UlidSchema.parse("01JW0000000000000000000001"),
      source: "example",
      receivedAt: start,
      signatureOk: true,
      body: "{}",
    };
    await log.record(entry);
    await expect(log.record(entry)).rejects.toThrow(`Delivery ${entry.id} is already recorded.`);
  });
});

describe("the memory api key store", () => {
  it("revoking an id it does not hold changes nothing", async () => {
    const { ids, memory } = buildStore();
    const key = await memory.issue("client");
    const unknown = ids.next();
    memory.revoke(unknown);
    expect((await memory.get(keyIdOf(key)))?.revokedAt).toBeNull();
    expect(await memory.get(unknown)).toBeUndefined();
  });

  it("stamps the revocation with the clock at that moment", async () => {
    const { clock, memory } = buildStore();
    const key = await memory.issue("client");
    clock.advance(4000);
    memory.revoke(keyIdOf(key));
    expect((await memory.get(keyIdOf(key)))?.revokedAt).toBe("2026-11-27T12:00:04.000Z");
  });

  it("holds a key put in with seed, as stored", async () => {
    const { memory } = buildStore();
    const stored = {
      keyId: UlidSchema.parse("01JZ0000000000000000000009"),
      name: "seeded",
      secretHash: "0".repeat(64),
      createdAt: start,
      revokedAt: null,
    };
    memory.seed(stored);
    expect(await memory.get(stored.keyId)).toEqual(stored);
  });
});
