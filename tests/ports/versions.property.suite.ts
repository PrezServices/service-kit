import { array, assert, asyncProperty, constantFrom, integer, option, subarray } from "fast-check";
import { describe, expect, it } from "vitest";
import type { Subscription } from "../../src/core/events/delivery.ts";
import type { EventVersions } from "../../src/core/events/event-versions.ts";
import type { EventFeed, EventSelector, StoredEvent } from "../../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { inOrder } from "../support/in-order.ts";
import {
  built,
  changed,
  deleted,
  fixtureVersions,
  subscriptionTo,
  type VersionsHarness,
} from "./versions.suite.ts";

const muchLater = TimestampSchema.parse("2026-11-27T13:00:00.000Z");
const everything = 1000;

/** The row a store must hold, as the test works it out from the events it appended. */
interface Row {
  readonly pos: number;
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly data: unknown;
}

const rowOf = (event: StoredEvent): Row => ({
  pos: event.pos,
  id: event.id,
  type: event.type,
  version: event.version,
  data: event.data,
});

/** An event id for the change at `index` of a run, one no other change of the run has. */
const idOf = (index: number) => UlidSchema.parse(`01JV${index.toString().padStart(22, "0")}`);

/** Every row the service must write for what was built, in `pos` order, as the ticket's rule says. */
const expectedRows = (types: readonly string[]): readonly Row[] => {
  const rows: Row[] = [];
  types.forEach((type, index) => {
    const id = idOf(index);
    const draft = built(type, index + 1, id);
    const versions = fixtureVersions.served(type);
    for (const version of versions) {
      rows.push({
        pos: rows.length + 1,
        id,
        type,
        version,
        data:
          version === versions.at(-1)
            ? draft.data
            : fixtureVersions.derive(type, version, draft.data),
      });
    }
  });
  return rows;
};

const selects = (selectors: readonly EventSelector[] | undefined, row: Row): boolean =>
  selectors === undefined ||
  selectors.some(({ type, version }) => type === row.type && version === row.version);

/** Every row of the feed for `selectors`, read `limit` at a time from `after`, in the order it is served. */
const pagedFrom = async (
  store: EventFeed,
  selectors: readonly EventSelector[] | undefined,
  limit: number,
  after: number,
): Promise<readonly Row[]> => {
  const next = await store.read({ after, types: selectors, limit });
  const last = next.at(-1);
  if (last === undefined) {
    return [];
  }
  return [
    ...next.map((row) => rowOf(row)),
    ...(await pagedFrom(store, selectors, limit, last.pos)),
  ];
};

const everySelector: readonly EventSelector[] = [
  { type: changed, version: 1 },
  { type: changed, version: 2 },
  { type: deleted, version: 1 },
];

/**
 * Properties of an outbox that serves two versions of an event type, over any run of events of the
 * two types the harness serves. Each run starts from empty tables, which `reset` makes, and from a
 * store of its own. A run is a sequence of changes stored one after the other, as writes landing in
 * the order they were committed.
 */
export const versionsPropertySuite = (
  name: string,
  make: (subscriptions: readonly Subscription[], versions: EventVersions) => VersionsHarness,
  reset: () => Promise<void>,
  numRuns: number,
): void => {
  describe(`the ${name} outbox that serves two versions, over any run of events`, () => {
    const subscriptions = [
      subscriptionTo("alpha", [changed, deleted]),
      subscriptionTo("beta", [changed]),
    ];
    const run = array(constantFrom(changed, deleted), { maxLength: 10 });

    const fill = async (types: readonly string[]) => {
      await reset();
      const harness = make(subscriptions, fixtureVersions);
      await inOrder(types, (type, index) => harness.append(built(type, index + 1, idOf(index))));
      return harness.store;
    };

    it("writes the rows the rule says, in the order of the changes, a pos to each", async () => {
      await assert(
        asyncProperty(run, async (types) => {
          const store = await fill(types);
          const stored = await store.read({ after: 0, types: undefined, limit: everything });
          expect(stored.map((row) => rowOf(row))).toEqual(expectedRows(types));
        }),
        { numRuns },
      );
    });

    it("gives a feed asked for versions only the rows of them, in pos order, a page at a time", async () => {
      await assert(
        asyncProperty(
          run,
          option(subarray([...everySelector]), { nil: undefined }),
          integer({ min: 0, max: 24 }),
          integer({ min: 1, max: 6 }),
          async (types, selectors, after, limit) => {
            const store = await fill(types);
            const wanted = expectedRows(types).filter((row) => selects(selectors, row));

            const page = await store.read({ after, types: selectors, limit });
            expect(page.map((row) => rowOf(row))).toEqual(
              wanted.filter((row) => row.pos > after).slice(0, limit),
            );

            const paged = await pagedFrom(store, selectors, limit, 0);
            expect(paged).toEqual(wanted);
            expect(paged.map((row) => row.pos)).toEqual(
              paged.map((row) => row.pos).toSorted((left, right) => left - right),
            );
          },
        ),
        { numRuns },
      );
    });

    it("owes each subscriber one delivery for each served version of each type it lists", async () => {
      await assert(
        asyncProperty(run, async (types) => {
          const store = await fill(types);
          const due = await store.due(muchLater, ["alpha", "beta"], everything);
          const owed = due.pending.map((delivery) => [
            delivery.event.pos,
            delivery.event.version,
            delivery.subscriber,
          ]);
          const expected = expectedRows(types).flatMap((row) =>
            subscriptions
              .filter((subscription) => subscription.types.includes(row.type))
              .map((subscription) => [row.pos, row.version, subscription.subscriber]),
          );
          expect(owed).toEqual(expected);
        }),
        { numRuns },
      );
    });

    it("sends each delivery once, and prunes a row only after every delivery of it is sent", async () => {
      await assert(
        asyncProperty(
          run,
          array(integer({ min: 0, max: 40 }), { maxLength: 12 }),
          async (types, picks) => {
            const store = await fill(types);
            const all = (await store.due(muchLater, ["alpha", "beta"], everything)).pending;
            const sent = new Set<string>();
            await inOrder(picks, async (pick) => {
              const delivery = all[pick % Math.max(all.length, 1)];
              if (delivery !== undefined) {
                await store.markSent(
                  delivery.event.id,
                  delivery.event.version,
                  delivery.subscriber,
                );
                sent.add(`${delivery.event.pos}:${delivery.subscriber}`);
              }
            });
            const left = (await store.due(muchLater, ["alpha", "beta"], everything)).pending;
            expect(left.map((delivery) => `${delivery.event.pos}:${delivery.subscriber}`)).toEqual(
              all
                .map((delivery) => `${delivery.event.pos}:${delivery.subscriber}`)
                .filter((key) => !sent.has(key)),
            );

            await store.prune(muchLater);
            const kept = new Set(left.map((delivery) => delivery.event.pos));
            const rows = await store.read({ after: 0, types: undefined, limit: everything });
            expect(rows.map((row) => row.pos)).toEqual(
              expectedRows(types)
                .map((row) => row.pos)
                .filter((pos) => kept.has(pos)),
            );
          },
        ),
        { numRuns },
      );
    });
  });
};
