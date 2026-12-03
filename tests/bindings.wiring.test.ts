import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Subscription } from "../src/core/delivery.ts";
import { bindingNameFor, planBindings, withProducers } from "../src/lib/binding-drift.ts";
import { readWorkerConfig, type WorkerConfig } from "../src/lib/worker-ids.ts";
import { fixtureConfig } from "./support/fixture-config.ts";
import { publisherWiringProblems } from "./support/queue-wiring.ts";

const fromFixture: WorkerConfig = readWorkerConfig(fixtureConfig);

const entry: Subscription = {
  subscriber: "calendar",
  types: ["example.item.created"],
  transport: "queue",
  binding: "TO_CALENDAR",
};
const queue = "example-service-to-calendar";

const publisher = (overrides: Partial<WorkerConfig> = {}): WorkerConfig => ({
  ...fromFixture,
  name: "example-service",
  producers: [{ binding: "TO_CALENDAR", queue }],
  consumers: [],
  ...overrides,
});

describe("publisherWiringProblems, the oracle of what `bindings` writes", () => {
  const cases: readonly {
    readonly name: string;
    readonly config: WorkerConfig;
    readonly problems: readonly string[];
  }[] = [
    { name: "a publisher wired as it must be", config: publisher(), problems: [] },
    {
      name: "no producer binding",
      config: publisher({ producers: [] }),
      problems: ["The publisher declares no producer binding TO_CALENDAR, for calendar."],
    },
    {
      name: "a binding that sends to another queue",
      config: publisher({
        producers: [{ binding: "TO_CALENDAR", queue: "example-service-to-other" }],
      }),
      problems: [
        "The producer binding TO_CALENDAR sends to example-service-to-other, not to example-service-to-calendar, the queue of calendar.",
      ],
    },
    {
      name: "a binding that sends to the dead letter queue",
      config: publisher({
        producers: [
          { binding: "TO_CALENDAR", queue },
          { binding: "TO_DEAD", queue: `${queue}-dlq` },
        ],
      }),
      problems: [
        "The producer binding TO_DEAD sends to example-service-to-calendar-dlq, a dead letter queue.",
      ],
    },
    {
      name: "a consumer of the queue",
      config: publisher({
        consumers: [{ queue, maxRetries: undefined, deadLetterQueue: undefined }],
      }),
      problems: [
        "The publisher consumes example-service-to-calendar, so its bootstrap would create it. calendar owns that queue.",
      ],
    },
    {
      name: "a consumer that names the dead letter queue",
      config: publisher({
        consumers: [{ queue: "elsewhere", maxRetries: undefined, deadLetterQueue: `${queue}-dlq` }],
      }),
      problems: [
        "The publisher consumes example-service-to-calendar-dlq, so its bootstrap would create it. calendar owns that queue.",
      ],
    },
  ];

  it.each(cases)("finds $problems.length problem(s) in $name", ({ config, problems }) => {
    expect(publisherWiringProblems(config, [entry])).toEqual(problems);
  });

  it("asks nothing of a publisher with no subscription", () => {
    expect(publisherWiringProblems(publisher({ producers: [] }), [])).toEqual([]);
  });
});

const names = fc.uniqueArray(fc.constantFrom("calendar", "billing", "mail-out", "a-b", "crm"), {
  minLength: 0,
  maxLength: 5,
});

describe("what `bindings generate` writes", () => {
  it("leaves a publisher the wiring check accepts, whichever subscribers read it", () => {
    fc.assert(
      fc.property(names, (subscribers) => {
        const expected = subscribers.map((name) => ({
          subscriber: name,
          types: ["example.item.created"],
          versions: [1],
        }));
        const plan = planBindings("example-service", expected, [], []);
        expect(plan.problems).toEqual([]);
        const config = readWorkerConfig(withProducers(fixtureConfig, plan.producers));
        expect(publisherWiringProblems(config, plan.added)).toEqual([]);
        expect(plan.added.map(({ binding }) => binding)).toEqual(
          subscribers.map((name) => bindingNameFor(name)),
        );
      }),
    );
  });
});
