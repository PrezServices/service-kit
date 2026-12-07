import { afterAll, beforeEach } from "vitest";
import { createD1Outbox } from "../../src/core/adapters/d1/outbox.ts";
import { versionsPipelineSuite } from "../ports/versions.pipeline.suite.ts";
import { testSource } from "../support/outbox.ts";
import { emptyTables, startPglite } from "../support/pglite.ts";

const { pg, database } = await startPglite();

afterAll(async () => {
  await pg.close();
});

beforeEach(() => emptyTables(pg));

versionsPipelineSuite("pglite", (subscriptions, versions) => {
  const outbox = createD1Outbox(database, { source: testSource, subscriptions, versions });
  return {
    store: outbox,
    append: async (event) => {
      await database.batch([...outbox.insert(event)]);
    },
  };
});
