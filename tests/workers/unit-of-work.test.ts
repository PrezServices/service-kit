import { eq, sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createD1Outbox, notAnnounced } from "../../src/core/adapters/d1/outbox.ts";
import { deliveries, outbox } from "../../src/core/adapters/d1/schema.ts";
import { createD1UnitOfWork, d1Write, rowsOf } from "../../src/core/adapters/d1/unit-of-work.ts";
import { memoryWrite } from "../../src/core/adapters/memory/unit-of-work.ts";
import type { EventDraft } from "../../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { items } from "../fixtures/service/src/adapters/d1/schema.ts";
import { testSource } from "../support/outbox.ts";
import { applyMigrations, database, emptyTables } from "./support/d1.ts";

const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

/** What the writes below change: one item of the fixture service, at the `seq` it reached. */
interface Change {
  readonly id: string;
  readonly seq: number;
}

const idOf = (position: number) => UlidSchema.parse(`01JZ${position.toString().padStart(22, "0")}`);

const row = (position: number) => ({
  id: idOf(position),
  name: `Item ${position}`,
  state: "open",
  seq: 1,
  createdAt: at,
  updatedAt: at,
});

/** The event of a change: one `example.item.created` whose id is the ULID numbered by its `seq`. */
const draftOf = (change: Change): EventDraft => ({
  id: UlidSchema.parse(`01JD${change.seq.toString().padStart(22, "0")}`),
  type: "example.item.created",
  version: 1,
  occurredAt: at,
  subject: { type: "item", id: UlidSchema.parse(change.id), seq: change.seq },
  data: {},
});

const subscribed = {
  source: testSource,
  subscriptions: [
    {
      subscriber: "alpha",
      types: ["example.item.created"],
      transport: "queue",
      binding: "TO_ALPHA",
    },
  ],
} as const;

const store = createD1Outbox(database, subscribed);
const eventsOut = { outbox: store, draft: draftOf };
const unitOfWork = createD1UnitOfWork<Change>(database, eventsOut);
const withoutEvents = createD1UnitOfWork<Change>(database);

beforeAll(applyMigrations);
beforeEach(async () => {
  await emptyTables();
  await database.delete(items);
});

const storedItems = () => database.select().from(items).orderBy(items.id);
const storedEvents = () => database.select().from(outbox).orderBy(outbox.pos);
const storedDeliveries = () => database.select().from(deliveries).orderBy(deliveries.eventPos);

/** A write that inserts item `position`, and answers `"stored"`. */
const insertItem = (position: number) =>
  d1Write({
    statements: [database.insert(items).values(row(position))],
    read: () => "stored",
  });

describe("the D1 unit of work", () => {
  it("stores the statements of the write and answers what `read` makes of their results", async () => {
    const answer = await unitOfWork.commit(
      d1Write({
        statements: [
          database.insert(items).values(row(1)).returning({ id: items.id }),
          database.insert(items).values(row(2)).returning({ id: items.id }),
        ],
        read: (results) => results.map((result) => rowsOf(result).length),
      }),
      [],
    );
    expect(answer).toEqual([1, 1]);
    expect((await storedItems()).map(({ id }) => id)).toEqual([idOf(1), idOf(2)]);
  });

  it("stores each event of the change with its outbox row and the delivery owed, after the statements", async () => {
    const answer = await unitOfWork.commit(insertItem(1), [
      { id: idOf(1), seq: 1 },
      { id: idOf(1), seq: 2 },
    ]);
    expect(answer).toBe("stored");
    expect((await storedEvents()).map((event) => [event.pos, event.subjectSeq])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(
      (await storedDeliveries()).map(({ eventPos, subscriber, status }) => [
        eventPos,
        subscriber,
        status,
      ]),
    ).toEqual([
      [1, "alpha", "pending"],
      [2, "alpha", "pending"],
    ]);
  });

  it("runs `before` before the batch, waits for it, and stores nothing when it throws", async () => {
    let storedBefore: number | undefined;
    await unitOfWork.commit(
      d1Write({
        before: async () => {
          await Promise.resolve();
          storedBefore = (await storedItems()).length;
        },
        statements: [database.insert(items).values(row(1))],
        read: () => undefined,
      }),
      [],
    );
    expect(storedBefore).toBe(0);

    const failure = new Error("before failed");
    await expect(
      unitOfWork.commit(
        d1Write({
          before: () => Promise.reject(failure),
          statements: [database.insert(items).values(row(2))],
          read: () => undefined,
        }),
        [{ id: idOf(2), seq: 1 }],
      ),
    ).rejects.toBe(failure);
    expect((await storedItems()).map(({ id }) => id)).toEqual([idOf(1)]);
    expect(await storedEvents()).toEqual([]);
  });

  it("hands `read` the results of the statements and then of `after`, and not those of the events", async () => {
    const answer = await unitOfWork.commit(
      d1Write({
        statements: [
          database.insert(items).values(row(1)).returning({ id: items.id }),
          database.insert(items).values(row(2)).returning({ id: items.id }),
        ],
        after: [
          database.select({ pos: outbox.pos }).from(outbox),
          database.select({ id: items.id }).from(items).orderBy(items.id),
        ],
        read: (results) => results.map((result) => rowsOf(result)),
      }),
      [{ id: idOf(1), seq: 1 }],
    );
    expect(answer).toEqual([
      [{ id: idOf(1) }],
      [{ id: idOf(2) }],
      [{ pos: 1 }],
      [{ id: idOf(1) }, { id: idOf(2) }],
    ]);
  });

  it("hands `read` only the results of the statements when there is no `after`", async () => {
    const answer = await unitOfWork.commit(
      d1Write({
        statements: [
          database.insert(items).values(row(1)).returning({ id: items.id }),
          database.insert(items).values(row(2)).returning({ id: items.id }),
        ],
        read: (results) => results.length,
      }),
      [{ id: idOf(1), seq: 1 }],
    );
    expect(answer).toBe(2);
  });

  it("stores the statements alone, and drops the events, when it has no outbox to store them in", async () => {
    const answer = await withoutEvents.commit(
      d1Write({
        statements: [database.insert(items).values(row(1)).returning({ id: items.id })],
        after: [database.select({ id: items.id }).from(items)],
        read: (results) => results.map((result) => rowsOf(result).length),
      }),
      [{ id: idOf(1), seq: 1 }],
    );
    expect(answer).toEqual([1, 1]);
    expect((await storedItems()).map(({ id }) => id)).toEqual([idOf(1)]);
    expect(await storedEvents()).toEqual([]);
    expect(await storedDeliveries()).toEqual([]);
  });

  it("stores an event only while the gate, which is given that event, holds", async () => {
    const seen: EventDraft[] = [];
    await unitOfWork.commit(
      d1Write({
        statements: [database.insert(items).values(row(1))],
        gate: (event) => {
          seen.push(event);
          return sql`${event.subject.seq} = 2`;
        },
        read: () => undefined,
      }),
      [
        { id: idOf(1), seq: 1 },
        { id: idOf(1), seq: 2 },
      ],
    );
    expect(seen.map((event) => event.subject.seq)).toEqual([1, 2]);
    expect((await storedEvents()).map((event) => event.subjectSeq)).toEqual([2]);
    expect((await storedDeliveries()).map((delivery) => delivery.eventId)).toEqual([
      draftOf({ id: idOf(1), seq: 2 }).id,
    ]);
    expect((await storedItems()).map(({ id }) => id)).toEqual([idOf(1)]);
  });

  it("stores the change but no event when the gate does not hold", async () => {
    await unitOfWork.commit(
      d1Write({
        statements: [database.insert(items).values(row(1))],
        gate: () => sql`1 = 0`,
        read: () => undefined,
      }),
      [{ id: idOf(1), seq: 1 }],
    );
    expect((await storedItems()).length).toBe(1);
    expect(await storedEvents()).toEqual([]);
    expect(await storedDeliveries()).toEqual([]);
  });

  it("stores the event of a subject at a `seq` once, when its gate is `notAnnounced`, and answers the same to a repeat", async () => {
    const announceOnce = (change: Change) =>
      d1Write({
        statements: [
          database
            .update(items)
            .set({ seq: change.seq })
            .where(eq(items.id, change.id))
            .returning({ id: items.id }),
        ],
        gate: (event) => notAnnounced(event.subject),
        read: (results) => rowsOf(results[0]).length,
      });
    // Each change is announced under an id of its own, as a writer mints one, so a repeat is told by its subject and `seq`.
    let minted = 0;
    const minting = createD1UnitOfWork<Change>(database, {
      outbox: store,
      draft: (change) => {
        minted += 1;
        return {
          ...draftOf(change),
          id: UlidSchema.parse(`01JE${minted.toString().padStart(22, "0")}`),
        };
      },
    });
    await minting.commit(insertItem(1), []);
    const change = { id: idOf(1), seq: 2 };
    expect(await minting.commit(announceOnce(change), [change])).toBe(1);
    expect(await minting.commit(announceOnce(change), [change])).toBe(1);
    expect((await storedEvents()).map((event) => [event.id, event.subjectSeq])).toEqual([
      [`01JE${"1".padStart(22, "0")}`, 2],
    ]);
    expect((await storedDeliveries()).length).toBe(1);
  });

  it("stores nothing of the batch when a statement is refused, the events and the earlier statements too", async () => {
    await unitOfWork.commit(insertItem(1), []);
    await expect(
      unitOfWork.commit(
        d1Write({
          statements: [
            database.insert(items).values(row(2)),
            database.insert(items).values(row(1)),
          ],
          read: () => undefined,
        }),
        [{ id: idOf(2), seq: 1 }],
      ),
    ).rejects.toThrow();
    expect((await storedItems()).map(({ id }) => id)).toEqual([idOf(1)]);
    expect(await storedEvents()).toEqual([]);
  });

  it("refuses a write that another store made, as a rejection that names the store, and stores nothing", async () => {
    const foreign = memoryWrite(() => ({ value: 1, stands: true, keep: () => undefined }));
    await expect(unitOfWork.commit(foreign, [{ id: idOf(1), seq: 1 }])).rejects.toThrow(
      "A D1 unit of work cannot commit a write of the memory store.",
    );
    expect(await storedEvents()).toEqual([]);
  });

  it("refuses a write of another store even when it carries statements, and runs none of them", async () => {
    const foreign = {
      store: "postgres",
      statements: [database.insert(items).values(row(1))],
      read: () => "ran",
    } as const;
    await expect(unitOfWork.commit(foreign, [{ id: idOf(1), seq: 1 }])).rejects.toThrow(
      "A D1 unit of work cannot commit a write of the postgres store.",
    );
    expect(await storedItems()).toEqual([]);
    expect(await storedEvents()).toEqual([]);
  });

  it("refuses a write that claims to be D1 and has no statements", async () => {
    await expect(unitOfWork.commit({ store: "d1" }, [])).rejects.toThrow(
      "A D1 unit of work cannot commit a write of the d1 store.",
    );
    await expect(withoutEvents.commit({ store: "postgres" }, [])).rejects.toThrow(
      "A D1 unit of work cannot commit a write of the postgres store.",
    );
  });
});

describe("the rows a D1 statement answers", () => {
  it("hands back the list it was given, empty or not", () => {
    expect(rowsOf([])).toEqual([]);
    expect(rowsOf([{ id: 1 }, null])).toEqual([{ id: 1 }, null]);
  });

  it.each([
    ["an object", { id: 1 }],
    ["null", null],
    ["undefined", undefined],
    ["a string", "rows"],
  ])("refuses %s, which is a fault and not an empty list", (_what, value) => {
    expect(() => rowsOf(value)).toThrow();
  });
});

const readOne = () => 1;
const nothingFirst = () => Promise.resolve();
const alwaysOpen = () => sql`1 = 1`;

describe("a D1 write", () => {
  it("is made for the D1 store and keeps every part it was given", () => {
    const statements = [database.insert(items).values(row(1))] as const;
    const read = readOne;
    const before = nothingFirst;
    const gate = alwaysOpen;
    const after = [database.select().from(items)] as const;
    const write = d1Write({ statements, read, before, gate, after });
    expect(write).toEqual({ store: "d1", statements, read, before, gate, after });
  });
});
