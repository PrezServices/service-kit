import { beforeAll } from "vitest";
import { openDatabase } from "../../src/core/adapters/d1/database.ts";
import { createD1Inbox } from "../../src/core/adapters/d1/inbox.ts";
import { readState } from "../fixtures/subscriber/state.ts";
import { tombstoneSuite } from "../support/tombstone.suite.ts";
import { applySubscriberMigrations, emptySubscriber, subscriberDb } from "./support/subscriber.ts";

beforeAll(applySubscriberMigrations);

tombstoneSuite(
  "D1",
  async () => {
    await emptySubscriber();
    return {
      inbox: createD1Inbox(openDatabase(subscriberDb)),
      rows: async () => (await readState(subscriberDb)).people,
    };
  },
  60,
);
