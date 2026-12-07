import { afterAll } from "vitest";
import { createD1Outbox } from "../../src/core/adapters/d1/outbox.ts";
import { versionsPropertySuite } from "../ports/versions.property.suite.ts";
import { testSource } from "../support/outbox.ts";
import { emptyTables, startPglite } from "../support/pglite.ts";

const { pg, database } = await startPglite();

afterAll(async () => {
  await pg.close();
});

versionsPropertySuite(
  "pglite",
  (subscriptions, versions) => {
    const outbox = createD1Outbox(database, { source: testSource, subscriptions, versions });
    return {
      store: outbox,
      append: async (event) => {
        await database.batch([...outbox.insert(event)]);
      },
    };
  },
  () => emptyTables(pg),
  25,
);
