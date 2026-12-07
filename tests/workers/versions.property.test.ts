import { beforeAll } from "vitest";
import { createD1Outbox } from "../../src/core/adapters/d1/outbox.ts";
import { versionsPropertySuite } from "../ports/versions.property.suite.ts";
import { testSource } from "../support/outbox.ts";
import { applyMigrations, database, emptyTables } from "./support/d1.ts";

beforeAll(applyMigrations);

versionsPropertySuite(
  "d1",
  (subscriptions, versions) => {
    const outbox = createD1Outbox(database, { source: testSource, subscriptions, versions });
    return {
      store: outbox,
      append: async (event) => {
        await database.batch([...outbox.insert(event)]);
      },
    };
  },
  emptyTables,
  25,
);
