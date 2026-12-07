import { beforeAll, beforeEach } from "vitest";
import { createD1Outbox } from "../../src/core/adapters/d1/outbox.ts";
import { versionsPipelineSuite } from "../ports/versions.pipeline.suite.ts";
import { testSource } from "../support/outbox.ts";
import { applyMigrations, database, emptyTables } from "./support/d1.ts";

beforeAll(applyMigrations);
beforeEach(emptyTables);

versionsPipelineSuite("d1", (subscriptions, versions) => {
  const outbox = createD1Outbox(database, { source: testSource, subscriptions, versions });
  return {
    store: outbox,
    append: async (event) => {
      await database.batch([...outbox.insert(event)]);
    },
  };
});
