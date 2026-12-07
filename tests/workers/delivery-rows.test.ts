import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createD1Outbox } from "../../src/core/adapters/d1/outbox.ts";
import { deliveries, outbox } from "../../src/core/adapters/d1/schema.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { testSource, unsubscribed } from "../support/outbox.ts";
import { applyMigrations, database, emptyTables } from "./support/d1.ts";

beforeAll(applyMigrations);
beforeEach(emptyTables);

const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");
const later = TimestampSchema.parse("2026-11-27T13:00:00.000Z");
const store = createD1Outbox(database, unsubscribed);

const eventRow = (pos: number, id: string, data: string) => ({
  pos,
  id,
  type: "example.item.created",
  version: 1,
  occurredAt: at,
  subjectType: "item",
  subjectId: "01JZ0000000000000000000001",
  subjectSeq: pos,
  data,
});

const delivery = (
  eventId: string,
  eventPos: number,
  subscriber: string,
  status: string,
  version = 1,
) => ({
  eventId,
  eventPos,
  subscriber,
  status,
  attempts: 0,
  nextAttemptAt: at,
  version,
});

describe("a delivery row the database holds and the store cannot read as a delivery", () => {
  it("hands it back as unreadable, with the event and subscriber named, and keeps the readable ones", async () => {
    await database
      .insert(outbox)
      .values([
        eventRow(1, "01JD0000000000000000000001", "{}"),
        eventRow(2, "01JD0000000000000000000002", "{}"),
        eventRow(3, "01JD0000000000000000000003", "{not json"),
      ]);
    await database
      .insert(deliveries)
      .values([
        delivery("01JD0000000000000000000001", 1, "alpha", "pending"),
        delivery("01JD0000000000000000000002", 2, "alpha", "weird"),
        delivery("01JD0000000000000000000003", 3, "alpha", "pending"),
        delivery("01JD0000000000000000000009", 9, "alpha", "pending"),
      ]);

    const due = await store.due(later, ["alpha"], 100);

    expect(due.pending.map((owed) => [owed.event.id, owed.subscriber])).toEqual([
      ["01JD0000000000000000000001", "alpha"],
    ]);
    expect(due.pending[0]?.event.source).toBe(testSource);
    const unreadable = due.unreadable.map((row) => [row.eventId, row.subscriber]);
    expect(unreadable).toHaveLength(3);
    expect(unreadable).toEqual(
      expect.arrayContaining([
        ["01JD0000000000000000000002", "alpha"],
        ["01JD0000000000000000000003", "alpha"],
        ["01JD0000000000000000000009", "alpha"],
      ]),
    );
    for (const row of due.unreadable) {
      expect(row.problem.length).toBeGreaterThan(0);
    }
  });

  it("does not hand back a delivery marked sent, whatever else the row says", async () => {
    await database.insert(outbox).values(eventRow(1, "01JD0000000000000000000001", "{}"));
    await database
      .insert(deliveries)
      .values(delivery("01JD0000000000000000000001", 1, "alpha", "sent"));
    expect(await store.due(later, ["alpha"], 100)).toEqual({
      pending: [],
      unreadable: [],
      unlisted: [],
    });
  });

  it("leaves a sent row as it was when a failure is recorded after it, so its attempts and time stay true", async () => {
    const eventId = UlidSchema.parse("01JD0000000000000000000001");
    await database.insert(outbox).values(eventRow(1, eventId, "{}"));
    await database.insert(deliveries).values(delivery(eventId, 1, "alpha", "pending"));
    await store.markSent(eventId, 1, "alpha");
    await store.recordFailure(eventId, 1, "alpha", later);
    expect(await database.select().from(deliveries)).toEqual([
      delivery(eventId, 1, "alpha", "sent"),
    ]);
  });

  it("refuses two deliveries of one event to one subscriber, so a replayed write cannot owe it twice", async () => {
    await database.insert(outbox).values(eventRow(1, "01JD0000000000000000000001", "{}"));
    await database
      .insert(deliveries)
      .values(delivery("01JD0000000000000000000001", 1, "alpha", "pending"));
    await expect(
      database
        .insert(deliveries)
        .values(delivery("01JD0000000000000000000001", 1, "alpha", "pending")),
    ).rejects.toThrow();
    expect(await database.select().from(deliveries)).toHaveLength(1);
  });

  it("keeps one delivery for each version of an event to one subscriber, and marks one without the other", async () => {
    const eventId = UlidSchema.parse("01JD0000000000000000000001");
    await database
      .insert(outbox)
      .values([eventRow(1, eventId, "{}"), { ...eventRow(2, eventId, "{}"), version: 2 }]);
    await database
      .insert(deliveries)
      .values([
        delivery(eventId, 1, "alpha", "pending", 1),
        delivery(eventId, 2, "alpha", "pending", 2),
      ]);
    await expect(
      database.insert(deliveries).values(delivery(eventId, 2, "alpha", "pending", 2)),
    ).rejects.toThrow();

    await store.markSent(eventId, 1, "alpha");

    expect(
      (await store.due(later, ["alpha"], 100)).pending.map((owed) => [
        owed.event.pos,
        owed.event.version,
      ]),
    ).toEqual([[2, 2]]);
    await store.recordFailure(eventId, 2, "alpha", later);
    expect(
      (await database.select().from(deliveries)).map((row) => [row.version, row.status]),
    ).toEqual(
      expect.arrayContaining([
        [1, "sent"],
        [2, "pending"],
      ]),
    );
  });

  it("hands back a delivery whose event_pos is another event's row as unreadable, not as that event", async () => {
    await database
      .insert(outbox)
      .values([
        eventRow(1, "01JD0000000000000000000001", "{}"),
        eventRow(2, "01JD0000000000000000000002", "{}"),
      ]);
    await database
      .insert(deliveries)
      .values(delivery("01JD0000000000000000000001", 2, "alpha", "pending"));

    const due = await store.due(later, ["alpha"], 100);

    expect(due.pending).toEqual([]);
    expect(due.unreadable.map((row) => [row.eventId, row.subscriber])).toEqual([
      ["01JD0000000000000000000001", "alpha"],
    ]);
  });

  it("hands back each delivery once when a subscriber is named twice", async () => {
    await database.insert(outbox).values(eventRow(1, "01JD0000000000000000000001", "{}"));
    await database
      .insert(deliveries)
      .values(delivery("01JD0000000000000000000001", 1, "alpha", "pending"));

    const due = await store.due(later, ["alpha", "alpha"], 100);

    expect(due.pending.map((owed) => [owed.event.id, owed.subscriber])).toEqual([
      ["01JD0000000000000000000001", "alpha"],
    ]);
  });
});
