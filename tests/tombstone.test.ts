import { createMemoryInbox } from "../src/core/adapters/memory/inbox.ts";
import { peopleProjection } from "./fixtures/subscriber/projections.ts";
import { tombstoneSuite } from "./support/tombstone.suite.ts";

tombstoneSuite(
  "memory",
  () => {
    const inbox = createMemoryInbox([peopleProjection]);
    return Promise.resolve({
      inbox,
      rows: () => Promise.resolve(inbox.rows(peopleProjection.table)),
    });
  },
  200,
);
