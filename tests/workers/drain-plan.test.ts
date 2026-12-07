import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { drainStatements } from "../../src/core/adapters/d1/outbox.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { applyMigrations, config, database } from "./support/d1.ts";

beforeAll(applyMigrations);

const now = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

interface Explainer {
  prepare(query: string): {
    bind(...values: unknown[]): { all(): Promise<{ results: unknown[] }> };
  };
}

const isExplainer = (value: unknown): value is Explainer =>
  typeof value === "object" &&
  value !== null &&
  "prepare" in value &&
  typeof value.prepare === "function";

interface Built {
  toSQL(): { sql: string; params: unknown[] };
}

const PlanSchema = z.array(z.object({ detail: z.string() }));

const planOf = async (query: Built): Promise<string[]> => {
  const raw: unknown = config.db;
  if (!isExplainer(raw)) {
    throw new Error("The D1 binding cannot prepare a statement.");
  }
  const { sql: text, params } = query.toSQL();
  const { results } = await raw
    .prepare(`explain query plan ${text}`)
    .bind(...params)
    .all();
  return PlanSchema.parse(results).map((step) => step.detail);
};

/** A step that reads every row of the table: a scan that no index, covering index or primary key drives. */
const readsTheWholeTable = (step: string): boolean =>
  /^SCAN (?:deliveries|outbox)\b/u.test(step) &&
  !/USING (?:COVERING )?INDEX|PRIMARY KEY/u.test(step);

const drain = () => drainStatements(database, now, ["alpha", "beta"], 100);

const everyStatement = (): { name: string; query: Built }[] => {
  const { unlisted, owed } = drain();
  return [
    { name: "the count of what is owed to unlisted subscribers", query: unlisted },
    ...owed.map((query, index) => ({ name: `the deliveries of subscriber ${index}`, query })),
  ];
};

const plansOfTheDrain = (): Promise<{ label: string; plan: string[] }[]> =>
  Promise.all(
    everyStatement().map(async ({ name, query }) => {
      const plan = await planOf(query);
      return { label: `${name}: ${plan.join(" | ")}`, plan };
    }),
  );

const wholeTableReads = (plan: readonly string[]): string[] =>
  plan.filter((step) => readsTheWholeTable(step));

describe("the plan SQLite makes for the relay's drain", () => {
  it("reads no table whole, and sorts nothing, in any statement", async () => {
    for (const { label, plan } of await plansOfTheDrain()) {
      expect(wholeTableReads(plan), label).toEqual([]);
      expect(
        plan.filter((step) => step.includes("TEMP B-TREE")),
        label,
      ).toEqual([]);
    }
  });

  it("searches deliveries_pending by subscriber, and reaches each event by its key", async () => {
    const [, first] = everyStatement();
    if (first === undefined) {
      throw new Error("The drain has no statement for a listed subscriber.");
    }
    expect(await planOf(first.query)).toEqual([
      "SEARCH deliveries USING INDEX deliveries_pending (subscriber=?)",
      "SEARCH outbox USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN",
    ]);
  });

  it("counts what is owed to unlisted subscribers from deliveries_pending alone", async () => {
    const [unlisted] = everyStatement();
    if (unlisted === undefined) {
      throw new Error("The drain has no count of unlisted subscribers.");
    }
    expect(await planOf(unlisted.query)).toEqual([
      "SCAN deliveries USING INDEX deliveries_pending",
    ]);
  });

  it("sees the scan of the whole table that comes back when deliveries_pending is dropped", async () => {
    await database.run(sql`drop index deliveries_pending`);
    try {
      for (const { label, plan } of await plansOfTheDrain()) {
        expect(wholeTableReads(plan), label).not.toEqual([]);
      }
    } finally {
      await database.run(
        sql`create index deliveries_pending on deliveries (subscriber, event_pos) where status <> 'sent'`,
      );
    }
  });

  it("calls a scan that no index drives a read of the whole table, and one that an index drives not", () => {
    expect(readsTheWholeTable("SCAN deliveries")).toBe(true);
    expect(readsTheWholeTable("SCAN outbox")).toBe(true);
    expect(readsTheWholeTable("SCAN deliveries USING INDEX deliveries_pending")).toBe(false);
    expect(readsTheWholeTable("SCAN outbox USING COVERING INDEX outbox_id_unique")).toBe(false);
    expect(readsTheWholeTable("SCAN outbox USING INTEGER PRIMARY KEY")).toBe(false);
    expect(
      readsTheWholeTable("SEARCH deliveries USING INDEX deliveries_pending (subscriber=?)"),
    ).toBe(false);
    expect(readsTheWholeTable("SCAN a_table_of_the_caller")).toBe(false);
  });
});
