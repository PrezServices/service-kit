import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createD1UnitOfWork } from "../../src/core/adapters/d1/unit-of-work.ts";
import { memoryWrite } from "../../src/core/adapters/memory/unit-of-work.ts";
import {
  createPostgresUnitOfWork,
  postgresWrite,
} from "../../src/core/adapters/postgres/unit-of-work.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { items } from "../fixtures/service/src/adapters/d1/schema.pg.ts";
import { emptyTables, startPglite } from "../support/pglite.ts";

/** The transaction of `createPostgresUnitOfWork`, run on PGlite with the tables of the fixture service's `migrations/pg/`. */
const { pg, database } = await startPglite();
const db = drizzle(pg);
const unitOfWork = createPostgresUnitOfWork<never>(db);

afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  await emptyTables(pg);
});

const at = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

/** A row of the fixture service's `items` table, whose id is the ULID numbered `position`. */
const itemNumbered = (position: number) => ({
  id: UlidSchema.parse(`01JZ${position.toString().padStart(22, "0")}`),
  name: `Item ${position}`,
  state: "open",
  seq: 1,
  createdAt: at,
  updatedAt: at,
});

const stored = () => db.select().from(items);

describe("the Postgres unit of work", () => {
  it("stores what the write stored, and answers the value the write answers", async () => {
    const first = itemNumbered(1);
    const second = itemNumbered(2);
    const answer = await unitOfWork.commit(
      postgresWrite(async (tx) => {
        await tx.insert(items).values(first);
        await tx.insert(items).values(second);
        return { value: "done" };
      }),
      [],
    );
    expect(answer).toBe("done");
    expect(await stored()).toEqual([first, second]);
  });

  it("stores nothing of a write that throws after its statements ran, and rethrows what it threw", async () => {
    const failure = new Error("the write failed");
    await expect(
      unitOfWork.commit(
        postgresWrite(async (tx) => {
          await tx.insert(items).values(itemNumbered(1));
          await tx.insert(items).values(itemNumbered(2));
          throw failure;
        }),
        [],
      ),
    ).rejects.toBe(failure);
    expect(await stored()).toEqual([]);
  });

  it("stores nothing of the statements before the one the database refuses", async () => {
    const first = itemNumbered(1);
    await expect(
      unitOfWork.commit(
        postgresWrite(async (tx) => {
          await tx.insert(items).values(itemNumbered(2));
          await tx.insert(items).values(first);
          await tx.insert(items).values(first);
          return { value: undefined };
        }),
        [],
      ),
    ).rejects.toThrow();
    expect(await stored()).toEqual([]);
  });

  it("keeps what an earlier commit stored when a later one rolls back", async () => {
    const first = itemNumbered(1);
    await unitOfWork.commit(
      postgresWrite(async (tx) => {
        await tx.insert(items).values(first);
        return { value: undefined };
      }),
      [],
    );
    await expect(
      unitOfWork.commit(
        postgresWrite(async (tx) => {
          await tx.insert(items).values(itemNumbered(2));
          throw new Error("the write failed");
        }),
        [],
      ),
    ).rejects.toThrow("the write failed");
    expect(await stored()).toEqual([first]);
  });

  it("refuses a write that the memory store made, as a rejection, and stores nothing", async () => {
    const foreign = memoryWrite(() => ({ value: 1, stands: true, keep: () => undefined }));
    await expect(unitOfWork.commit(foreign, [])).rejects.toThrow(
      "A Postgres unit of work cannot commit a write of the memory store.",
    );
    expect(await stored()).toEqual([]);
  });

  it("refuses a write that the D1 store made, and one that claims to be Postgres and has no run", async () => {
    const d1 = createD1UnitOfWork<never>(database);
    const foreign = { store: "d1", statements: [], read: () => undefined } as const;
    await expect(unitOfWork.commit(foreign, [])).rejects.toThrow(
      "A Postgres unit of work cannot commit a write of the d1 store.",
    );
    const runless = { store: "postgres" } as const;
    await expect(unitOfWork.commit(runless, [])).rejects.toThrow(
      "A Postgres unit of work cannot commit a write of the postgres store.",
    );
    await expect(
      d1.commit(
        postgresWrite(() => Promise.resolve({ value: 1 })),
        [],
      ),
    ).rejects.toThrow("A D1 unit of work cannot commit a write of the postgres store.");
    expect(await stored()).toEqual([]);
  });
});
