import * as fc from "fast-check";
import { applyEdits, modify } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import type { Subscription } from "../src/core/delivery.ts";
import { queueNameFor, subscriberOfQueue } from "../src/core/queue-names.ts";
import { parseSubscriptions } from "../src/core/zod/subscriptions.ts";
import {
  type BindingPlan,
  bindingFindings,
  bindingNameFor,
  type Expected,
  expectedSubscribers,
  type Observation,
  planBindings,
  withoutProducers,
  withProducers,
  withSubscriptions,
} from "../src/lib/binding-drift.ts";
import { type QueueProducer, readWorkerConfig } from "../src/lib/worker-ids.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

const publisher = "example-service";
const created = "example.item.created";
const changed = "example.item.changed";
const published = [created, changed];

const entry = (
  subscriber: string,
  types: readonly string[] = [created],
  binding: string = bindingNameFor(subscriber),
): Subscription => ({ subscriber, types, transport: "queue", binding });

const producer = (
  subscriber: string,
  binding: string = bindingNameFor(subscriber),
): QueueProducer => ({ binding, queue: queueNameFor(publisher, subscriber) });

const wants = (subscriber: string, types: readonly string[] = [created]): Expected => ({
  subscriber,
  types,
});

const reads = (type: string, version = 1, from = publisher) => ({
  publisher: from,
  type,
  version,
});

const observe = (service: string, ...list: ReturnType<typeof reads>[]): Observation => ({
  service,
  reads: list,
});

const messages = (
  expected: readonly Expected[],
  producers: readonly QueueProducer[],
  subscriptions: readonly Subscription[],
) =>
  bindingFindings(publisher, expected, producers, subscriptions).map(({ kind, message }) => [
    kind,
    message,
  ]);

/** The plan for files that already match: nothing to add, remove or narrow, and no problem. */
const nothing: BindingPlan = {
  producers: [],
  added: [],
  widened: [],
  removedProducers: [],
  removed: [],
  narrowed: [],
  problems: [],
};

const producersOf = (text: string) => readWorkerConfig(text).producers;

const file = (entries: readonly Subscription[]): string =>
  JSON.stringify({ subscriptions: entries, reads: [] }, null, 2);

const entriesOf = (text: string): readonly Subscription[] => {
  const parsed = parseSubscriptions(JSON.parse(text), publisher);
  if (!parsed.ok) {
    throw new Error(parsed.error.join("; "));
  }
  return parsed.value.subscriptions;
};

describe("bindingNameFor", () => {
  it.each([
    ["calendar", "TO_CALENDAR"],
    ["fixture-subscriber", "TO_FIXTURE_SUBSCRIBER"],
    ["a-b-c", "TO_A_B_C"],
  ])("names the binding of %s %s", (subscriber, binding) => {
    expect(bindingNameFor(subscriber)).toBe(binding);
  });
});

describe("expectedSubscribers", () => {
  it("is empty when nothing is observed", () => {
    expect(expectedSubscribers(publisher, published, [])).toEqual([]);
  });

  it("names a service that reads one of the types this service publishes, with what it reads", () => {
    expect(
      expectedSubscribers(publisher, published, [observe("calendar", reads(created, 2))]),
    ).toEqual([wants("calendar", [created])]);
  });

  it("lists the types in the order this service publishes them, whatever order they are read in", () => {
    expect(
      expectedSubscribers(publisher, published, [
        observe("calendar", reads(changed), reads(created)),
      ]),
    ).toEqual([wants("calendar", [created, changed])]);
  });

  it("leaves out a service that reads another service's events", () => {
    expect(
      expectedSubscribers(publisher, published, [observe("calendar", reads(created, 1, "ledger"))]),
    ).toEqual([]);
  });

  it("leaves out a read of a type this service does not publish", () => {
    expect(
      expectedSubscribers(publisher, published, [
        observe("calendar", reads("example.item.deleted")),
      ]),
    ).toEqual([]);
  });

  it("counts only the reads of this service when a service reads from several", () => {
    expect(
      expectedSubscribers(publisher, published, [
        observe("calendar", reads(created, 1, "ledger"), reads(changed, 3)),
      ]),
    ).toEqual([wants("calendar", [changed])]);
  });

  it("leaves out a service that reads nothing", () => {
    expect(expectedSubscribers(publisher, published, [observe("calendar")])).toEqual([]);
  });

  it("orders the subscribers by name, whatever order the registry lists them in", () => {
    const names = expectedSubscribers(publisher, published, [
      observe("zeta", reads(created)),
      observe("alpha", reads(created)),
      observe("mid", reads(created)),
    ]).map(({ subscriber }) => subscriber);
    expect(names).toEqual(["alpha", "mid", "zeta"]);
  });
});

describe("bindingFindings", () => {
  it("finds nothing when each subscriber that reads has its binding and its entry, and no other does", () => {
    expect(
      messages(
        [wants("calendar"), wants("ledger", [created, changed])],
        [producer("calendar"), producer("ledger")],
        [entry("calendar"), entry("ledger", [created, changed])],
      ),
    ).toEqual([]);
  });

  it("finds nothing when nobody reads, and nothing is bound or listed", () => {
    expect(messages([], [], [])).toEqual([]);
  });

  it("names a subscriber that reads this service and has no producer binding", () => {
    expect(
      messages(
        [wants("calendar", [created, changed])],
        [],
        [entry("calendar", [created, changed])],
      ),
    ).toEqual([
      [
        "no-binding",
        "calendar reads example.item.created, example.item.changed from this service, but there is no producer binding for calendar. Add the binding and redeploy.",
      ],
      [
        "entry-binding",
        "subscriptions.json sends calendar through binding TO_CALENDAR, which wrangler.jsonc does not declare, not to example-service-to-calendar. Name the binding that sends to example-service-to-calendar.",
      ],
    ]);
  });

  it("names a producer binding for a subscriber that no longer reads this service", () => {
    expect(messages([], [producer("calendar")], [])).toEqual([
      [
        "extra-binding",
        "Producer binding for calendar is extra; calendar no longer reads this service. Remove the binding and redeploy.",
      ],
    ]);
  });

  it("names a binding that sends to a queue that is no subscriber's", () => {
    expect(messages([], [{ binding: "TO_ELSEWHERE", queue: "ledger-to-calendar" }], [])).toEqual([
      [
        "foreign-binding",
        "Producer binding TO_ELSEWHERE sends to ledger-to-calendar, which is not the queue of a subscriber (example-service-to-<subscriber>). Remove the binding and redeploy.",
      ],
    ]);
  });

  it("names a binding to a subscriber's dead letter queue, which a publisher never sends to", () => {
    expect(
      messages(
        [wants("calendar")],
        [
          producer("calendar"),
          { binding: "TO_DLQ", queue: `${queueNameFor(publisher, "calendar")}-dlq` },
        ],
        [entry("calendar")],
      ),
    ).toEqual([
      [
        "foreign-binding",
        "Producer binding TO_DLQ sends to example-service-to-calendar-dlq, which is not the queue of a subscriber (example-service-to-<subscriber>). Remove the binding and redeploy.",
      ],
    ]);
  });

  it("names a subscriber that reads this service and has a binding but no entry", () => {
    expect(messages([wants("calendar", [created, changed])], [producer("calendar")], [])).toEqual([
      [
        "no-entry",
        "calendar reads example.item.created, example.item.changed from this service, but subscriptions.json has no entry for calendar. Run make bindings.",
      ],
    ]);
  });

  it("names the types an entry does not send, and no others", () => {
    expect(
      messages(
        [wants("calendar", [created, changed])],
        [producer("calendar")],
        [entry("calendar", [created])],
      ),
    ).toEqual([
      [
        "entry-types",
        "subscriptions.json sends calendar no example.item.changed, which it reads from this service. Run make bindings.",
      ],
    ]);
  });

  it("does not mind an entry that sends more than the subscriber reads", () => {
    expect(
      messages(
        [wants("calendar", [created])],
        [producer("calendar")],
        [entry("calendar", [created, changed])],
      ),
    ).toEqual([]);
  });

  it("names an entry whose binding sends to another subscriber's queue", () => {
    expect(
      messages(
        [wants("calendar")],
        [producer("calendar"), producer("ledger")],
        [entry("calendar", [created], "TO_LEDGER")],
      ),
    ).toEqual([
      [
        "entry-binding",
        "subscriptions.json sends calendar through binding TO_LEDGER, which sends to example-service-to-ledger, not to example-service-to-calendar. Name the binding that sends to example-service-to-calendar.",
      ],
      [
        "extra-binding",
        "Producer binding for ledger is extra; ledger no longer reads this service. Remove the binding and redeploy.",
      ],
    ]);
  });

  it("accepts an entry that names a binding other than the derived one, when that binding sends to the queue", () => {
    expect(
      messages(
        [wants("calendar")],
        [producer("calendar", "MY_CALENDAR")],
        [entry("calendar", [created], "MY_CALENDAR")],
      ),
    ).toEqual([]);
  });

  it("names an entry for a subscriber that no longer reads this service", () => {
    expect(messages([], [], [entry("calendar")])).toEqual([
      [
        "extra-entry",
        "subscriptions.json lists calendar, which no longer reads this service. Remove the entry.",
      ],
    ]);
  });

  it("reports what is missing first, then the entries, the extra bindings and the extra entries", () => {
    const kinds = bindingFindings(
      publisher,
      [wants("a"), wants("b", [created, changed])],
      [producer("b"), producer("gone")],
      [entry("b", [created]), entry("old")],
    ).map(({ kind }) => kind);
    expect(kinds).toEqual([
      "no-binding",
      "no-entry",
      "entry-types",
      "extra-binding",
      "extra-entry",
    ]);
  });

  it("reports each subscriber's problem once, in the order of the subscribers", () => {
    const findings = bindingFindings(publisher, [wants("a"), wants("b"), wants("c")], [], []);
    expect(
      findings
        .filter(({ kind }) => kind === "no-binding")
        .map(({ message }) => message.split(" ")[0]),
    ).toEqual(["a", "b", "c"]);
  });
});

/** The kind of each finding, with the subscriber it is about. */
const subscribersOf = (
  wanted: Parameters<typeof bindingFindings>[1],
  producers: Parameters<typeof bindingFindings>[2],
  subscriptions: Parameters<typeof bindingFindings>[3],
): [string, string | undefined][] =>
  bindingFindings(publisher, wanted, producers, subscriptions).map(({ kind, subscriber }) => [
    kind,
    subscriber,
  ]);

describe("bindingFindings, and the subscriber each finding is about", () => {
  it("names the subscriber of a missing binding, a missing entry, an entry that sends too little and an entry through another binding", () => {
    expect(
      subscribersOf(
        [wants("a"), wants("b", [created, changed]), wants("c")],
        [producer("b"), producer("c"), producer("d")],
        [entry("b", [created]), entry("c", [created], "TO_D"), entry("e")],
      ),
    ).toEqual([
      ["no-binding", "a"],
      ["no-entry", "a"],
      ["entry-types", "b"],
      ["entry-binding", "c"],
      ["extra-binding", "d"],
      ["extra-entry", "e"],
    ]);
  });

  it("names no subscriber for a binding that is no subscriber's", () => {
    expect(
      subscribersOf([], [{ binding: "TO_ELSEWHERE", queue: "ledger-to-calendar" }], []),
    ).toEqual([["foreign-binding", undefined]]);
  });
});

describe("planBindings", () => {
  it("plans nothing when the files already match", () => {
    expect(
      planBindings(publisher, [wants("calendar")], [producer("calendar")], [entry("calendar")]),
    ).toEqual({ ...nothing });
  });

  it("plans nothing when nobody reads", () => {
    expect(planBindings(publisher, [], [], [])).toEqual({
      producers: [],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [],
    });
  });

  it("adds the binding and the entry of a subscriber that has neither, and the entry names no version", () => {
    const plan = planBindings(publisher, [wants("calendar", [created, changed])], [], []);
    expect(plan.added[0]).not.toHaveProperty("version");
    expect(plan).toEqual({
      producers: [producer("calendar")],
      added: [entry("calendar", [created, changed], "TO_CALENDAR")],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [],
    });
  });

  it("adds subscribers in the order given", () => {
    const plan = planBindings(publisher, [wants("a"), wants("b")], [], []);
    expect(plan.producers.map(({ binding }) => binding)).toEqual(["TO_A", "TO_B"]);
    expect(plan.added.map(({ subscriber }) => subscriber)).toEqual(["a", "b"]);
  });

  it("gives a new binding the name its subscriber's entry already uses", () => {
    expect(
      planBindings(
        publisher,
        [wants("calendar")],
        [],
        [entry("calendar", [created], "MY_CALENDAR")],
      ),
    ).toEqual({
      producers: [{ binding: "MY_CALENDAR", queue: "example-service-to-calendar" }],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [],
    });
  });

  it("gives a new entry the name of the binding that already sends to its queue", () => {
    expect(
      planBindings(publisher, [wants("calendar")], [producer("calendar", "MY_CALENDAR")], []),
    ).toEqual({
      producers: [],
      added: [entry("calendar", [created], "MY_CALENDAR")],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [],
    });
  });

  it("adds the types an entry lacks and keeps its binding", () => {
    expect(
      planBindings(
        publisher,
        [wants("calendar", [created, changed])],
        [producer("calendar", "MY_CALENDAR")],
        [entry("calendar", [created], "MY_CALENDAR")],
      ),
    ).toEqual({
      producers: [],
      added: [],
      widened: [{ subscriber: "calendar", types: [changed] }],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [],
    });
  });

  it("refuses to name a new binding with one that sends elsewhere, and writes nothing", () => {
    expect(
      planBindings(
        publisher,
        [wants("calendar")],
        [{ binding: "TO_CALENDAR", queue: "ledger-to-calendar" }],
        [],
      ),
    ).toEqual({
      producers: [],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [
        "Binding TO_CALENDAR already sends to ledger-to-calendar, so it cannot also send calendar's events to example-service-to-calendar. Rename one of them.",
      ],
    });
  });

  it("refuses two new subscribers whose entries name one binding", () => {
    const plan = planBindings(
      publisher,
      [wants("a"), wants("b")],
      [],
      [entry("a", [created], "SHARED"), entry("b", [created], "SHARED")],
    );
    expect(plan.problems).toEqual([
      "Binding SHARED already sends to example-service-to-a, so it cannot also send b's events to example-service-to-b. Rename one of them.",
    ]);
    expect(plan.producers).toEqual([]);
  });

  it("refuses two new subscribers whose names make one binding, the second naming the first's queue", () => {
    expect(bindingNameFor("a_b")).toBe(bindingNameFor("a-b"));
    expect(planBindings(publisher, [wants("a-b"), wants("a_b")], [], [])).toEqual({
      producers: [],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [
        "Binding TO_A_B already sends to example-service-to-a-b, so it cannot also send a_b's events to example-service-to-a_b. Rename one of them.",
      ],
    });
  });

  it("refuses a second new entry for a binding that two producers share, and writes nothing", () => {
    const plan = planBindings(
      publisher,
      [wants("a"), wants("b")],
      [producer("a", "SHARED"), producer("b", "SHARED")],
      [],
    );
    expect(plan).toEqual({
      producers: [],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [
        "b's subscription would use binding SHARED, which another subscription already uses. Rename one of them.",
      ],
    });
  });

  it("refuses a new binding whose name another subscriber's entry already holds, though no producer has it yet", () => {
    // The property below found this: both entries would hold TO_ALPHA, which no file can be read with.
    const plan = planBindings(
      publisher,
      [wants("alpha"), wants("gamma")],
      [],
      [entry("gamma", [created], "TO_ALPHA")],
    );
    expect(plan).toEqual({
      producers: [],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [
        "Binding TO_ALPHA already sends to example-service-to-gamma, so it cannot also send alpha's events to example-service-to-alpha. Rename one of them.",
      ],
    });
  });

  it("refuses a new entry that would take the binding another entry holds, when a producer already sends to its queue", () => {
    const plan = planBindings(
      publisher,
      [wants("alpha"), wants("gamma")],
      [producer("alpha")],
      [entry("gamma", [created], "TO_ALPHA")],
    );
    expect(plan).toEqual({
      producers: [],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [
        "alpha's subscription would use binding TO_ALPHA, which another subscription already uses. Rename one of them.",
        "Binding TO_ALPHA already sends to example-service-to-alpha, so it cannot also send gamma's events to example-service-to-gamma. Rename one of them.",
      ],
    });
  });

  it("gives an entry with no producer yet its own binding, and adds the producer for it", () => {
    expect(
      planBindings(publisher, [wants("alpha")], [], [entry("alpha", [created], "CUSTOM")]),
    ).toEqual({
      producers: [{ binding: "CUSTOM", queue: "example-service-to-alpha" }],
      added: [],
      widened: [],
      removedProducers: [],
      removed: [],
      narrowed: [],
      problems: [],
    });
  });

  it("removes the binding and the entry of a subscriber that no longer reads this service", () => {
    expect(planBindings(publisher, [], [producer("gone")], [entry("gone")])).toEqual({
      ...nothing,
      removedProducers: [{ subscriber: "gone", ...producer("gone") }],
      removed: ["gone"],
    });
  });

  it("removes a binding that has no entry, and an entry that has no binding, of a subscriber that left", () => {
    expect(planBindings(publisher, [], [producer("a")], [entry("b")])).toEqual({
      ...nothing,
      removedProducers: [{ subscriber: "a", ...producer("a") }],
      removed: ["b"],
    });
  });

  it("removes a binding whatever it is named, since the queue says whose it is", () => {
    expect(planBindings(publisher, [], [producer("gone", "MY_GONE")], [])).toEqual({
      ...nothing,
      removedProducers: [
        { subscriber: "gone", binding: "MY_GONE", queue: "example-service-to-gone" },
      ],
    });
  });

  it("removes only the subscriber that left, and keeps the one that still reads", () => {
    expect(
      planBindings(
        publisher,
        [wants("stays")],
        [producer("gone"), producer("stays")],
        [entry("gone"), entry("stays")],
      ),
    ).toEqual({
      ...nothing,
      removedProducers: [{ subscriber: "gone", ...producer("gone") }],
      removed: ["gone"],
    });
  });

  it("takes the types a subscriber no longer reads out of its entry, and keeps the rest", () => {
    expect(
      planBindings(
        publisher,
        [wants("calendar", [changed])],
        [producer("calendar")],
        [entry("calendar", [created, changed])],
      ),
    ).toEqual({ ...nothing, narrowed: [{ subscriber: "calendar", types: [created] }] });
  });

  it("widens and narrows one entry at once", () => {
    expect(
      planBindings(
        publisher,
        [wants("calendar", [changed])],
        [producer("calendar")],
        [entry("calendar", [created])],
      ),
    ).toEqual({
      ...nothing,
      widened: [{ subscriber: "calendar", types: [changed] }],
      narrowed: [{ subscriber: "calendar", types: [created] }],
    });
  });

  it("leaves alone a binding that sends to a queue that is no subscriber's", () => {
    expect(
      planBindings(publisher, [], [{ binding: "TO_LEDGER", queue: "ledger-to-calendar" }], []),
    ).toEqual(nothing);
  });

  it("leaves alone a binding to a subscriber's dead letter queue, which no subscriber owns as its queue", () => {
    expect(
      planBindings(
        publisher,
        [],
        [{ binding: "TO_CALENDAR_DLQ", queue: "example-service-to-calendar-dlq" }],
        [],
      ),
    ).toEqual(nothing);
  });

  it("leaves alone a binding that sends to another publisher's queue for a subscriber of the same name", () => {
    expect(
      planBindings(publisher, [], [{ binding: "TO_CALENDAR", queue: "ledger-to-calendar" }], []),
    ).toEqual(nothing);
  });

  it("removes nothing of a subscriber whose contract was not read, and says nothing of it", () => {
    expect(planBindings(publisher, [], [producer("quiet")], [entry("quiet")], ["quiet"])).toEqual(
      nothing,
    );
  });

  it("removes what a subscriber that was read has left, while keeping what an unread one holds", () => {
    expect(
      planBindings(
        publisher,
        [],
        [producer("gone"), producer("quiet")],
        [entry("gone"), entry("quiet")],
        ["quiet"],
      ),
    ).toEqual({
      ...nothing,
      removedProducers: [{ subscriber: "gone", ...producer("gone") }],
      removed: ["gone"],
    });
  });

  it("frees the binding name a subscriber that left held for one that joins", () => {
    expect(bindingNameFor("a_b")).toBe(bindingNameFor("a-b"));
    expect(planBindings(publisher, [wants("a_b")], [producer("a-b")], [entry("a-b")])).toEqual({
      ...nothing,
      producers: [producer("a_b")],
      added: [entry("a_b", [created], "TO_A_B")],
      removedProducers: [{ subscriber: "a-b", ...producer("a-b") }],
      removed: ["a-b"],
    });
  });

  it("still refuses a binding name clash, and removes nothing for the one that left", () => {
    expect(
      planBindings(
        publisher,
        [wants("calendar")],
        [{ binding: "TO_CALENDAR", queue: "ledger-to-calendar" }, producer("gone")],
        [entry("gone")],
      ),
    ).toEqual({
      ...nothing,
      problems: [
        "Binding TO_CALENDAR already sends to ledger-to-calendar, so it cannot also send calendar's events to example-service-to-calendar. Rename one of them.",
      ],
    });
  });
});

/** The producers and subscriptions after `plan` is written. */
const applied = (
  producers: readonly QueueProducer[],
  subscriptions: readonly Subscription[],
  plan: BindingPlan,
): { producers: readonly QueueProducer[]; subscriptions: readonly Subscription[] } => {
  const retyped: Subscription[] = [];
  for (const existing of subscriptions) {
    if (plan.removed.includes(existing.subscriber)) {
      continue;
    }
    const more = plan.widened.find(({ subscriber }) => subscriber === existing.subscriber);
    const less = plan.narrowed.find(({ subscriber }) => subscriber === existing.subscriber);
    retyped.push({
      subscriber: existing.subscriber,
      types: [
        ...existing.types.filter((type) => !(less?.types ?? []).includes(type)),
        ...(more?.types ?? []),
      ],
      transport: existing.transport,
      binding: existing.binding,
    });
  }
  return {
    producers: [
      ...producers.filter(
        ({ binding, queue }) =>
          !plan.removedProducers.some((gone) => gone.binding === binding && gone.queue === queue),
      ),
      ...plan.producers,
    ],
    subscriptions: [...retyped, ...plan.added],
  };
};

const names = ["alpha", "beta", "gamma", "delta"] as const;
const bindingNames = [...names.map((name) => bindingNameFor(name)), "CUSTOM_ONE", "CUSTOM_TWO"];

const scenario = fc
  .record({
    expected: fc.uniqueArray(
      fc.record({
        subscriber: fc.constantFrom(...names),
        types: fc.subarray(published, { minLength: 1 }),
      }),
      { selector: ({ subscriber }) => subscriber },
    ),
    producers: fc.uniqueArray(
      fc.record({
        binding: fc.constantFrom(...bindingNames),
        queue: fc.constantFrom(
          ...names.map((name) => queueNameFor(publisher, name)),
          "ledger-to-alpha",
        ),
      }),
      { selector: ({ binding }) => binding },
    ),
    subscriptions: fc.uniqueArray(
      fc.record({
        subscriber: fc.constantFrom(...names),
        types: fc.subarray(published, { minLength: 1 }),
        transport: fc.constant("queue" as const),
        binding: fc.constantFrom(...bindingNames),
      }),
      { selector: ({ subscriber }) => subscriber },
    ),
  })
  .map(({ expected, producers, subscriptions }) => ({
    expected: expected.map(
      ({ subscriber, types }): Expected => ({
        subscriber,
        types: published.filter((type) => types.includes(type)),
      }),
    ),
    producers,
    subscriptions,
  }))
  // subscriptions.json cannot name one binding twice, so no file the property reads does.
  .filter(
    ({ subscriptions }) =>
      new Set(subscriptions.map(({ binding }) => binding)).size === subscriptions.length,
  );

describe("planBindings, for any registry and any files", () => {
  it("writes nothing at all when it reports a problem", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        if (plan.problems.length > 0) {
          expect(plan).toEqual({ ...nothing, problems: plan.problems });
        }
      }),
    );
  });

  it("leaves no subscriber without its binding, its entry or the types it reads", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        fc.pre(plan.problems.length === 0);
        const after = applied(producers, subscriptions, plan);
        const kinds = bindingFindings(
          publisher,
          expected,
          after.producers,
          after.subscriptions,
        ).map(({ kind }) => kind);
        expect(kinds).not.toContain("no-binding");
        expect(kinds).not.toContain("no-entry");
        expect(kinds).not.toContain("entry-types");
      }),
    );
  });

  it("has nothing more to write once it has written", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        fc.pre(plan.problems.length === 0);
        const after = applied(producers, subscriptions, plan);
        expect(planBindings(publisher, expected, after.producers, after.subscriptions)).toEqual(
          nothing,
        );
      }),
    );
  });

  it("removes the binding and the entry of each subscriber that does not read, and of nobody else", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        fc.pre(plan.problems.length === 0);
        const reading = expected.map(({ subscriber }) => subscriber);
        for (const gone of plan.removedProducers) {
          expect(reading).not.toContain(gone.subscriber);
          expect(gone.queue).toBe(queueNameFor(publisher, gone.subscriber));
          expect(producers).toContainEqual({ binding: gone.binding, queue: gone.queue });
        }
        expect(plan.removed).toEqual(
          subscriptions
            .filter(({ subscriber }) => !reading.includes(subscriber))
            .map(({ subscriber }) => subscriber),
        );
        const after = applied(producers, subscriptions, plan);
        const kinds = bindingFindings(
          publisher,
          expected,
          after.producers,
          after.subscriptions,
        ).map(({ kind }) => kind);
        expect(kinds).not.toContain("extra-binding");
        expect(kinds).not.toContain("extra-entry");
      }),
    );
  });

  it("never removes a binding that sends to a queue that is no subscriber's", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        const after = applied(producers, subscriptions, plan);
        const foreign = (list: readonly QueueProducer[]) =>
          list.filter(({ queue }) => subscriberOfQueue(publisher, queue) === undefined);
        expect(foreign(after.producers)).toEqual(foreign(producers));
      }),
    );
  });

  it("keeps the binding of every entry it keeps, and leaves each one exactly the types its subscriber reads", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        fc.pre(plan.problems.length === 0);
        const after = applied(producers, subscriptions, plan);
        for (const before of subscriptions) {
          const now = after.subscriptions.find(
            ({ subscriber }) => subscriber === before.subscriber,
          );
          const wanted = expected.find(({ subscriber }) => subscriber === before.subscriber);
          if (wanted === undefined) {
            expect(now).toBeUndefined();
          } else {
            expect(now).toMatchObject({ binding: before.binding });
            expect(new Set(now?.types)).toEqual(new Set(wanted.types));
          }
        }
      }),
    );
  });

  it("removes and narrows nothing of a subscriber whose contract it was told was not read", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const unread = names.filter(
          (name) => !expected.some(({ subscriber }) => subscriber === name),
        );
        const plan = planBindings(publisher, expected, producers, subscriptions, unread);
        expect(plan.removedProducers).toEqual([]);
        expect(plan.removed).toEqual([]);
      }),
    );
  });

  it("gives every binding it adds the queue of a subscriber that reads, under a name no other binding has", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        const after = applied(producers, subscriptions, plan);
        for (const added of plan.producers) {
          expect(expected.map(({ subscriber }) => queueNameFor(publisher, subscriber))).toContain(
            added.queue,
          );
        }
        const bindings = after.producers.map(({ binding }) => binding);
        expect(new Set(bindings).size).toBe(bindings.length);
      }),
    );
  });
});

describe("withProducers", () => {
  it("adds the queues section a config without one lacks, and changes nothing else", () => {
    const text = withProducers(fixtureConfig, [producer("calendar")]);
    expect(producersOf(text)).toEqual([producer("calendar")]);
    expect({ ...readWorkerConfig(text), producers: [] }).toEqual({
      ...readWorkerConfig(fixtureConfig),
      producers: [],
    });
  });

  it("appends after the producers it has, in order", () => {
    const first = withProducers(fixtureConfig, [producer("alpha")]);
    expect(producersOf(withProducers(first, [producer("beta"), producer("gamma")]))).toEqual([
      producer("alpha"),
      producer("beta"),
      producer("gamma"),
    ]);
  });

  it("writes the producers in the two-space layout the repo's files use, with no tab", () => {
    const config = [
      "{",
      '  "name": "example-service",',
      '  "queues": {',
      '    "producers": [',
      '      { "binding": "TO_A", "queue": "example-service-to-a" }',
      "    ]",
      "  }",
      "}",
      "",
    ].join("\n");
    expect(withProducers(config, [producer("b")])).toBe(
      [
        "{",
        '  "name": "example-service",',
        '  "queues": {',
        '    "producers": [',
        "      {",
        '        "binding": "TO_A",',
        '        "queue": "example-service-to-a"',
        "      },",
        "      {",
        '        "binding": "TO_B",',
        '        "queue": "example-service-to-b"',
        "      }",
        "    ]",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("keeps the comments of the file", () => {
    const commented = fixtureConfig.replace("{", "{\n  // kept by the operator");
    expect(withProducers(commented, [producer("calendar")])).toContain("// kept by the operator");
  });

  it("returns the text it was given when there is nothing to add", () => {
    expect(withProducers(fixtureConfig, [])).toBe(fixtureConfig);
  });
});

const gone = (...subscribers: string[]) => subscribers.map((subscriber) => producer(subscriber));

/** `wrangler.jsonc` as an operator wrote it, with `lines` as the items of `queues.producers`. */
const commentedConfig = (...lines: string[]): string =>
  [
    "{",
    "  // kept by the operator",
    '  "name": "example-service",',
    '  "queues": {',
    '    "producers": [',
    ...lines,
    "    ]",
    "  }",
    "}",
    "",
  ].join("\n");

describe("withoutProducers", () => {
  it("takes out the producers named, keeps the others in order, and changes nothing else", () => {
    const three = withProducers(fixtureConfig, gone("a", "b", "c"));
    const text = withoutProducers(three, gone("a", "c"));
    expect(producersOf(text)).toEqual([producer("b")]);
    expect({ ...readWorkerConfig(text), producers: [] }).toEqual({
      ...readWorkerConfig(fixtureConfig),
      producers: [],
    });
  });

  it("takes out every producer, and the file still reads", () => {
    const text = withoutProducers(withProducers(fixtureConfig, gone("a", "b")), gone("b", "a"));
    expect(producersOf(text)).toEqual([]);
  });

  it("matches the binding and the queue together, so a binding of that name that sends elsewhere stays", () => {
    const text = withProducers(fixtureConfig, [
      { binding: "TO_A", queue: "ledger-to-a" },
      producer("a"),
    ]);
    expect(producersOf(withoutProducers(text, [producer("a")]))).toEqual([
      { binding: "TO_A", queue: "ledger-to-a" },
    ]);
  });

  it("skips a producer the file does not hold", () => {
    const text = withProducers(fixtureConfig, gone("a"));
    expect(withoutProducers(text, gone("b"))).toBe(text);
  });

  it("leaves the producers that stay on the lines they were on, and keeps the comments", () => {
    const a = '      { "binding": "TO_A", "queue": "example-service-to-a" },';
    const b =
      '      { "binding": "TO_B", "queue": "example-service-to-b" }, // the operator\'s note';
    const c = '      { "binding": "TO_C", "queue": "example-service-to-c" }';
    const config = commentedConfig(a, b, c);
    expect(withoutProducers(config, [producer("a")])).toBe(commentedConfig(b, c));
    expect(withoutProducers(config, [producer("b")])).toBe(commentedConfig(a, c));
    expect(withoutProducers(config, [producer("c")])).toBe(
      commentedConfig(
        a,
        '      { "binding": "TO_B", "queue": "example-service-to-b" } // the operator\'s note',
      ),
    );
  });

  it("takes out the last producer of a file written on one line, whatever the whitespace", () => {
    const compact = applyEdits(
      fixtureConfig,
      modify(
        fixtureConfig,
        ["queues"],
        { producers: [producer("a"), producer("b"), producer("c")] },
        {},
      ),
    );
    for (const [leaves, stays] of [
      [["c"], ["a", "b"]],
      [["b"], ["a", "c"]],
      [["a"], ["b", "c"]],
      [["a", "b", "c"], []],
    ] as const) {
      expect(producersOf(withoutProducers(compact, gone(...leaves)))).toEqual(gone(...stays));
    }
  });

  it("returns the text it was given when there is nothing to remove", () => {
    expect(withoutProducers(fixtureConfig, [])).toBe(fixtureConfig);
  });
});

describe("withSubscriptions", () => {
  it("adds each new entry at the end", () => {
    const existing = [entry("alpha")];
    const plan = { added: [entry("beta"), entry("gamma", [created, changed])], widened: [] };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([
      entry("alpha"),
      entry("beta"),
      entry("gamma", [created, changed]),
    ]);
  });

  it("adds an entry to a file that has none", () => {
    const plan = { added: [entry("beta")], widened: [] };
    expect(entriesOf(withSubscriptions(file([]), [], plan))).toEqual([entry("beta")]);
  });

  it("adds types after the ones an entry has, and touches no other entry", () => {
    const existing = [entry("alpha"), entry("beta", [changed], "TO_BETA")];
    const plan = { added: [], widened: [{ subscriber: "alpha", types: [changed] }] };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([
      entry("alpha", [created, changed]),
      entry("beta", [changed], "TO_BETA"),
    ]);
  });

  it("does both at once", () => {
    const existing = [entry("alpha")];
    const plan = { added: [entry("beta")], widened: [{ subscriber: "alpha", types: [changed] }] };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([
      entry("alpha", [created, changed]),
      entry("beta"),
    ]);
  });

  it("writes the entries in the two-space layout, an added entry after the widened one", () => {
    const existing = [entry("a")];
    const plan = { added: [entry("b")], widened: [{ subscriber: "a", types: [changed] }] };
    expect(withSubscriptions(file(existing), existing, plan)).toBe(
      [
        "{",
        '  "subscriptions": [',
        "    {",
        '      "subscriber": "a",',
        '      "types": [',
        '        "example.item.created",',
        '        "example.item.changed"',
        "      ],",
        '      "transport": "queue",',
        '      "binding": "TO_A"',
        "    },",
        "    {",
        '      "subscriber": "b",',
        '      "types": [',
        '        "example.item.created"',
        "      ],",
        '      "transport": "queue",',
        '      "binding": "TO_B"',
        "    }",
        "  ],",
        '  "reads": []',
        "}",
      ].join("\n"),
    );
  });

  it("ignores a widening of an entry the file does not have", () => {
    const existing = [entry("alpha")];
    const plan = { added: [], widened: [{ subscriber: "nobody", types: [changed] }] };
    expect(withSubscriptions(file(existing), existing, plan)).toBe(file(existing));
  });

  it("takes out the entries removed, wherever they are, and touches no other entry", () => {
    const existing = [entry("a"), entry("b", [changed], "TO_B"), entry("c"), entry("d")];
    const plan = { added: [], widened: [], removed: ["a", "c", "d"] };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([
      entry("b", [changed], "TO_B"),
    ]);
  });

  it("takes out every entry, and the file still reads", () => {
    const existing = [entry("a"), entry("b")];
    const plan = { added: [], widened: [], removed: ["b", "a"] };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([]);
  });

  it("takes the types narrowed out of an entry and keeps the others in order", () => {
    const existing = [entry("a", [created, changed]), entry("b", [created, changed])];
    const plan = { added: [], widened: [], narrowed: [{ subscriber: "a", types: [created] }] };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([
      entry("a", [changed]),
      entry("b", [created, changed]),
    ]);
  });

  it("narrows and widens one entry, removes another, and adds a third", () => {
    const existing = [entry("a", [created]), entry("b"), entry("c", [changed])];
    const plan = {
      added: [entry("d")],
      widened: [{ subscriber: "a", types: [changed] }],
      narrowed: [{ subscriber: "a", types: [created] }],
      removed: ["b"],
    };
    expect(entriesOf(withSubscriptions(file(existing), existing, plan))).toEqual([
      entry("a", [changed]),
      entry("c", [changed]),
      entry("d"),
    ]);
  });

  it("keeps the comments of the file when it removes an entry", () => {
    const existing = [entry("a"), entry("b")];
    const commented = file(existing).replace("{", "{\n  // kept by the operator");
    const plan = { added: [], widened: [], removed: ["a"] };
    expect(withSubscriptions(commented, existing, plan)).toContain("// kept by the operator");
  });

  it("writes what the plan says, for any registry and any files", () => {
    fc.assert(
      fc.property(scenario, ({ expected, producers, subscriptions }) => {
        const plan = planBindings(publisher, expected, producers, subscriptions);
        fc.pre(plan.problems.length === 0);
        const text = withSubscriptions(file(subscriptions), subscriptions, plan);
        expect(entriesOf(text)).toEqual(applied(producers, subscriptions, plan).subscriptions);
      }),
    );
  });
});
