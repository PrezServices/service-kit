import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../src/core/adapters/d1/database.ts";
import { createD1EffectStore } from "../../src/core/adapters/d1/effects.ts";
import { createD1Inbox } from "../../src/core/adapters/d1/inbox.ts";
import { effects } from "../../src/core/adapters/d1/schema.ts";
import { createMemoryEffects } from "../../src/core/adapters/memory/effects.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import type { EffectFlowHarness } from "../ports/effect-flow.suite.ts";
import type { EffectRow } from "../ports/effects.suite.ts";
import { probeProjection } from "./probe.ts";

/** The memory adapters of the effects, over the `probe` projection, sharing the table the way a subscriber does. */
export const memoryEffectsHarness = (): EffectFlowHarness => {
  const table = createMemoryEffects();
  const inbox = createMemoryInbox([probeProjection], table);
  return {
    inbox,
    store: table,
    rows: () => Promise.resolve(table.all()),
    plant: (row: EffectRow) => {
      table.plant(row);
      return Promise.resolve();
    },
    projected: () => Promise.resolve(inbox.rows(probeProjection.table).map((row) => row.id)),
  };
};

/**
 * The D1 adapters of the effects over `database`, whose `probe` table is read in the order of
 * `probeOrder`. The caller empties the tables before it takes one.
 */
export const d1EffectsHarness = (database: Database, probeOrder: SQL): EffectFlowHarness => ({
  inbox: createD1Inbox(database),
  store: createD1EffectStore(database),
  rows: () => database.select().from(effects).all(),
  plant: async (row: EffectRow) => {
    await database.insert(effects).values(row);
  },
  projected: async () =>
    z
      .array(z.object({ id: z.string() }))
      .parse(await database.all(sql`select id from probe order by ${probeOrder}`))
      .map((stored) => stored.id),
});
