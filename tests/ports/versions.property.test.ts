import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import { testSource } from "../support/outbox.ts";
import { versionsPropertySuite } from "./versions.property.suite.ts";

versionsPropertySuite(
  "memory",
  (subscriptions, versions) => {
    const outbox = createMemoryOutbox({ source: testSource, subscriptions, versions });
    return {
      store: outbox,
      append: (event) =>
        Promise.resolve().then(() => {
          outbox.append(event);
        }),
    };
  },
  () => Promise.resolve(),
  200,
);
