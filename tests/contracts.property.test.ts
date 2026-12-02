import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Subscription } from "../src/core/delivery.ts";
import {
  type Outcome,
  type PublisherView,
  publisherGate,
  render,
  type Served,
  type SubscriberView,
  subscriberGate,
} from "../src/gates/contracts.ts";
import type { QueueProducer } from "../src/lib/worker-ids.ts";
import { registryRepository } from "./support/cli.ts";
import {
  contractUrlOf,
  type Event,
  entry,
  liveBody,
  type ReadOf,
  registryOf,
  run,
  self,
  service,
  subscriptionsFor,
  wranglerFor,
} from "./support/contracts-run.ts";

const typeNames = ["thing.a", "thing.b", "thing.c", "thing.d"] as const;
const subscriberNames = ["alpha", "calendar", "carrier", "delta"] as const;
const otherPublishers = ["ledger", "vault"] as const;

const versionsArb: fc.Arbitrary<number[]> = fc
  .uniqueArray(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 4 })
  .map((versions) => versions.toSorted((left, right) => left - right));

/** What a service serves: each type once, at some versions, oldest first. */
const servedArb: fc.Arbitrary<Served> = fc
  .array(fc.tuple(fc.constantFrom(...typeNames), versionsArb), { maxLength: 4 })
  .map((entries) => new Map(entries));

const pairsOf = (served: Served): ReadOf[] =>
  [...served].flatMap(([type, versions]) =>
    versions.map((version) => ({ publisher: self, type, version })),
  );

const permutationOf = <Item>(items: readonly Item[]): fc.Arbitrary<Item[]> =>
  fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

const queueOf = (name: string): QueueProducer => ({
  binding: `TO_${name.toUpperCase()}`,
  queue: `${self}-to-${name}`,
});

interface World {
  readonly served: Served;
  readonly subscribers: ReadonlyMap<string, SubscriberView>;
  readonly producers: readonly QueueProducer[];
  readonly subscriptions: readonly Subscription[];
}

const gateOf = (world: World): readonly Outcome[] => publisherGate({ self, ...world });

const failuresOf = (outcomes: readonly Outcome[]): string[] =>
  outcomes.filter(({ result }) => result === "fail").map(({ message }) => message);

const passesOf = (outcomes: readonly Outcome[]): string[] =>
  outcomes.filter(({ result }) => result === "pass").map(({ message }) => message);

/** A service the registry lists that reads some of what `served` holds, with the binding and the entry that says so. */
const consistentWorld: fc.Arbitrary<World> = servedArb.chain((served) =>
  fc
    .array(
      fc.tuple(
        fc.constantFrom(...subscriberNames),
        fc.subarray(pairsOf(served)),
        fc.subarray(
          otherPublishers.map((publisher) => ({
            publisher,
            type: "ledger.entry.posted",
            version: 1,
          })),
        ),
      ),
      { maxLength: 4 },
    )
    .map((rows) => {
      const subscribers = new Map<string, SubscriberView>(
        rows.map(([name, ofSelf, ofOthers]) => [
          name,
          { kind: "reads", reads: [...ofSelf, ...ofOthers] },
        ]),
      );
      const reading = [...subscribers].flatMap(([name, view]) => {
        if (view.kind !== "reads") {
          return [];
        }
        const types = [
          ...new Set(
            view.reads.filter(({ publisher }) => publisher === self).map(({ type }) => type),
          ),
        ].toSorted((left, right) => left.localeCompare(right, "en"));
        return types.length === 0 ? [] : [{ name, types }];
      });
      return {
        served,
        subscribers,
        producers: reading.map(({ name }) => queueOf(name)),
        subscriptions: reading.map(({ name, types }) => entry(name, types)),
      };
    }),
);

describe("the publisher gate, over every world that agrees with itself", () => {
  it("passes a world whose bindings, entries and reads agree", () => {
    fc.assert(
      fc.property(consistentWorld, (world) => {
        expect(failuresOf(gateOf(world))).toEqual([]);
      }),
    );
  });

  it("never fails once the local contract gains a type or a version, which is adding", () => {
    fc.assert(
      fc.property(
        consistentWorld,
        fc.constantFrom("type", "version"),
        fc.nat(),
        (world, how, which) => {
          const next = new Map(world.served);
          const types = [...next];
          const at = types[which % Math.max(types.length, 1)];
          if (how === "version" && at !== undefined) {
            next.set(at[0], [...at[1], Math.max(...at[1]) + 1]);
          } else {
            next.set("thing.new", [1]);
          }
          const after = gateOf({ ...world, served: next });
          expect(failuresOf(after)).toEqual([]);
          expect(passesOf(after)).toEqual(passesOf(gateOf(world)));
        },
      ),
    );
  });

  it("fails once a type or version that is still read is taken away", () => {
    fc.assert(
      fc.property(
        consistentWorld.filter(({ subscribers }) =>
          [...subscribers.values()].some(
            (view) =>
              view.kind === "reads" && view.reads.some(({ publisher }) => publisher === self),
          ),
        ),
        fc.nat(),
        (world, which) => {
          const read = [...world.subscribers].flatMap(([name, view]) =>
            view.kind === "reads"
              ? view.reads
                  .filter(({ publisher }) => publisher === self)
                  .map((one) => ({ name, one }))
              : [],
          );
          const target = read[which % read.length];
          expect(target).toBeDefined();
          if (target === undefined) {
            return;
          }
          const next = new Map(world.served);
          next.set(
            target.one.type,
            (next.get(target.one.type) ?? []).filter((version) => version !== target.one.version),
          );
          if (next.get(target.one.type)?.length === 0) {
            next.delete(target.one.type);
          }
          const after = failuresOf(gateOf({ ...world, served: next }));
          expect(after.some((message) => message.includes(`still read by ${target.name}`))).toBe(
            true,
          );
        },
      ),
    );
  });
});

/** Any view of a subscriber, whether its bindings agree or not. */
const subscriberViewArb: fc.Arbitrary<SubscriberView> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .tuple(
        servedArb,
        fc.subarray(otherPublishers.map((publisher) => ({ publisher, type: "x", version: 1 }))),
      )
      .chain(([served, others]) =>
        fc.subarray(pairsOf(served)).map(
          (reads): SubscriberView => ({
            kind: "reads",
            reads: [...reads, ...others],
          }),
        ),
      ),
  },
  {
    weight: 1,
    arbitrary: fc.constant<SubscriberView>({
      kind: "unread",
      where: "https://x/contract",
      why: "HTTP 500",
    }),
  },
  { weight: 1, arbitrary: fc.constant<SubscriberView>({ kind: "no-url", stage: "production" }) },
);

const anyWorld: fc.Arbitrary<World> = fc
  .tuple(
    servedArb,
    fc.uniqueArray(fc.tuple(fc.constantFrom(...subscriberNames), subscriberViewArb), {
      selector: ([name]) => name,
      maxLength: 4,
    }),
    fc.uniqueArray(
      fc.constantFrom(...subscriberNames.map((name) => queueOf(name)), {
        binding: "TO_ELSEWHERE",
        queue: "ledger-to-calendar",
      }),
      { selector: ({ queue }) => queue },
    ),
    fc.uniqueArray(fc.tuple(fc.constantFrom(...subscriberNames), fc.subarray([...typeNames])), {
      selector: ([name]) => name,
    }),
  )
  .map(([served, views, producers, entries]) => ({
    served,
    subscribers: new Map(views),
    producers,
    subscriptions: entries.map(([name, types]) => entry(name, types)),
  }));

describe("the publisher gate, whatever the order it was told things in", () => {
  it("answers the same for any order of the services, the reads, the bindings and the entries", () => {
    fc.assert(
      fc.property(
        anyWorld.chain((world) =>
          fc.tuple(
            fc.constant(world),
            permutationOf([...world.subscribers]),
            permutationOf(world.producers),
            permutationOf(world.subscriptions),
            fc.tuple(
              ...[...world.subscribers].map(([, view]) =>
                view.kind === "reads" ? permutationOf(view.reads) : fc.constant([]),
              ),
            ),
          ),
        ),
        ([world, services, producers, subscriptions, reads]) => {
          const shuffled = new Map(
            services.map(([name, view]): [string, SubscriberView] => {
              const original = [...world.subscribers.keys()].indexOf(name);
              const swapped = reads[original];
              return [
                name,
                view.kind === "reads" && swapped !== undefined
                  ? { kind: "reads", reads: swapped }
                  : view,
              ];
            }),
          );
          expect(gateOf({ ...world, subscribers: shuffled, producers, subscriptions })).toEqual(
            gateOf(world),
          );
        },
      ),
    );
  });
});

/** The oracle for the subscriber gate: a read passes when its publisher serves the type at that version. */
const servedBy = (
  views: ReadonlyMap<string, PublisherView>,
  { publisher, type, version }: ReadOf,
): boolean => {
  const view = views.get(publisher);
  return view?.kind === "serves" && (view.served.get(type) ?? []).includes(version);
};

const publisherViewArb: fc.Arbitrary<PublisherView> = fc.oneof(
  { weight: 4, arbitrary: servedArb.map((served): PublisherView => ({ kind: "serves", served })) },
  {
    weight: 1,
    arbitrary: fc.constant<PublisherView>({ kind: "unread", where: "u", why: "HTTP 500" }),
  },
  { weight: 1, arbitrary: fc.constant<PublisherView>({ kind: "no-url", stage: "dev" }) },
  { weight: 1, arbitrary: fc.constant<PublisherView>({ kind: "no-checkout" }) },
);

const readArb: fc.Arbitrary<ReadOf> = fc.record({
  publisher: fc.constantFrom(...otherPublishers, "absent"),
  type: fc.constantFrom(...typeNames),
  version: fc.integer({ min: 1, max: 5 }),
});

const subscriberInputs = fc.tuple(
  fc.array(readArb, { maxLength: 6 }),
  fc.uniqueArray(fc.tuple(fc.constantFrom(...otherPublishers), publisherViewArb), {
    selector: ([name]) => name,
  }),
);

describe("the subscriber gate", () => {
  it("passes a read when, and only when, its publisher serves that type at that version", () => {
    fc.assert(
      fc.property(subscriberInputs, ([reads, entries]) => {
        const views = new Map(entries);
        const passed = passesOf(subscriberGate(reads, views, registryRepository));
        const expected = reads
          .filter((read) => servedBy(views, read))
          .map(
            ({ publisher, type, version }) =>
              `contracts: ${publisher} serves ${type} v${String(version)}`,
          );
        expect(passed).toEqual(
          [...new Set(expected)].toSorted((left, right) => left.localeCompare(right, "en")),
        );
      }),
    );
  });

  it("answers the same for any order of the reads and of the publishers, and for a read made twice", () => {
    fc.assert(
      fc.property(
        subscriberInputs.chain(([reads, entries]) =>
          fc.tuple(
            fc.constant(reads),
            fc.constant(entries),
            permutationOf([...reads, ...reads.slice(0, 2)]),
            permutationOf(entries),
          ),
        ),
        ([reads, entries, shuffledReads, shuffledEntries]) => {
          expect(
            subscriberGate(shuffledReads, new Map(shuffledEntries), registryRepository),
          ).toEqual(subscriberGate(reads, new Map(entries), registryRepository));
        },
      ),
    );
  });
});

describe("render", () => {
  const outcomeArb: fc.Arbitrary<Outcome> = fc.record({
    result: fc.constantFrom("pass", "skip", "fail"),
    message: fc.string({ minLength: 1, maxLength: 12 }),
    service: fc.option(fc.constantFrom(...subscriberNames), { nil: undefined }),
  });

  it("exits 1 when, and only when, an outcome failed, and counts exactly the failures", () => {
    fc.assert(
      fc.property(fc.array(outcomeArb, { maxLength: 8 }), fc.boolean(), (outcomes, afterDeploy) => {
        const failed = outcomes.filter(({ result }) => result === "fail").length;
        const rendered = render(outcomes, afterDeploy);
        expect(rendered.code).toBe(failed === 0 ? 0 : 1);
        expect(rendered.stderr.length === 0).toBe(failed === 0);
        if (failed > 0) {
          expect(rendered.stderr).toContain(
            `contracts: FAIL (${String(failed)} ${failed === 1 ? "problem" : "problems"})`,
          );
        }
      }),
    );
  });
});

/** Runs the command against registered services in `states`, with `order` as the order the registry lists them. */
type State =
  | { readonly kind: "serves"; readonly versions: readonly number[] }
  | { readonly kind: "down" }
  | { readonly kind: "no-url" }
  | { readonly kind: "reads"; readonly version: number };

const stateArb: fc.Arbitrary<State> = fc.oneof(
  fc.uniqueArray(fc.integer({ min: 1, max: 4 }), { maxLength: 3 }).map(
    (versions): State => ({
      kind: "serves",
      versions: versions.toSorted((left, right) => left - right),
    }),
  ),
  fc.constant<State>({ kind: "down" }),
  fc.constant<State>({ kind: "no-url" }),
  fc.integer({ min: 1, max: 2 }).map((version): State => ({ kind: "reads", version })),
);

const eventsOf = (versions: readonly number[]): Event[] => [
  { type: "ledger.entry.posted", versions },
];

describe("the command, whatever the order the registry lists the services in", () => {
  const outsideWorld = fc.uniqueArray(
    fc.tuple(fc.constantFrom("ledger", "calendar", "carrier", "vault"), stateArb),
    { selector: ([name]) => name, minLength: 1 },
  );

  it("prints the same lines and exits the same", async () => {
    await fc.assert(
      fc.asyncProperty(
        outsideWorld.chain((states) => fc.tuple(fc.constant(states), permutationOf(states))),
        async ([states, order]) => {
          const setup = (listed: typeof states) => {
            const contracts = Object.fromEntries(
              states.flatMap(([name, state]) =>
                state.kind === "serves"
                  ? [[contractUrlOf(name), liveBody(name, eventsOf(state.versions))]]
                  : state.kind === "reads"
                    ? [
                        [
                          contractUrlOf(name),
                          liveBody(
                            name,
                            [],
                            [
                              {
                                publisher: self,
                                type: "example.item.created",
                                version: state.version,
                              },
                            ],
                          ),
                        ],
                      ]
                    : [],
              ),
            );
            const subscribers = states.flatMap(([name, state]) =>
              state.kind === "reads" ? [name] : [],
            );
            return {
              argv: ["live"],
              env: { CONTRACT_READ_KEY: "secret-key" },
              registry: registryOf(
                ...listed.map(([name, state]) =>
                  service(name, state.kind === "no-url" ? [] : ["production"]),
                ),
              ),
              contracts,
              subscribers,
              files: {
                "wrangler.jsonc": wranglerFor(subscribers),
                "subscriptions.json": subscriptionsFor(subscribers),
              },
            };
          };
          const first = await run(setup(states));
          const second = await run(setup(order));
          expect([second.code, second.out, second.err]).toEqual([first.code, first.out, first.err]);
        },
      ),
      { numRuns: 60 },
    );
  });
});

const schemaOf = (optional: boolean): object => ({
  type: "object",
  properties: { id: { type: "string" }, ...(optional ? { note: { type: "string" } } : {}) },
  required: ["id"],
});

const contractFileOf = (
  events: readonly Event[],
  optional: boolean,
): { "contract/generated/contract.json": string } => ({
  "contract/generated/contract.json": JSON.stringify({
    events: events.map(({ type, versions }) => ({
      type,
      versions: versions.map((version) => ({ version, schema: schemaOf(optional) })),
    })),
    api: {},
    subscriptions: [],
    reads: [],
  }),
});

describe("the command, when the local contract gains a type, a version or an optional field", () => {
  it("passes a run that passed, and says the same of each service that reads it", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(["alpha", "calendar", "carrier"], { minLength: 1 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (readers, addType, addVersion, addField) => {
          const base: Event[] = [{ type: "example.item.created", versions: [1] }];
          const grown: Event[] = [
            { type: "example.item.created", versions: addVersion ? [1, 2] : [1] },
            ...(addType ? [{ type: "example.item.moved", versions: [1] }] : []),
          ];
          const at = (events: readonly Event[], optional: boolean) =>
            run({
              argv: ["live"],
              env: { CONTRACT_READ_KEY: "secret-key" },
              reads: [],
              registry: registryOf(...readers.map((name) => service(name))),
              contracts: Object.fromEntries(
                readers.map((name) => [
                  contractUrlOf(name),
                  liveBody(
                    name,
                    [],
                    [{ publisher: self, type: "example.item.created", version: 1 }],
                  ),
                ]),
              ),
              subscribers: readers,
              files: contractFileOf(events, optional),
            });
          const before = await at(base, false);
          const after = await at(grown, addField);
          expect(before.code).toBe(0);
          expect([after.code, after.out, after.err]).toEqual([before.code, before.out, before.err]);
        },
      ),
      { numRuns: 40 },
    );
  });
});
