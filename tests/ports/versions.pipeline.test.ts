import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import { testSource } from "../support/outbox.ts";
import { versionsPipelineSuite } from "./versions.pipeline.suite.ts";

versionsPipelineSuite("memory", (subscriptions, versions) => {
  const outbox = createMemoryOutbox({ source: testSource, subscriptions, versions });
  return {
    store: outbox,
    append: (event) =>
      Promise.resolve().then(() => {
        outbox.append(event);
      }),
  };
});
