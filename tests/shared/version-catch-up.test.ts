import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import { createMemoryReadVersions } from "../../src/core/adapters/memory/read-versions.ts";
import {
  type Backfill,
  type BackfillSummary,
  createBackfill,
  type FeedEvent,
  type FeedReader,
} from "../../src/core/events/backfill.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import type { ReadVersions } from "../../src/core/events/read-versions.ts";
import { createVersionCatchUp } from "../../src/core/events/version-catch-up.ts";
import {
  createHandle,
  type Handle,
  type Outcome,
  type ReadVersion,
} from "../../src/core/http/handle.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";
import { readsOf } from "../support/reads.ts";

/** A copy of an event: a row of the feed at a version. */
type Copy = FeedEvent & { readonly type: string; readonly version: number };

const source = "alpha";
const created = "probe.created";
const changed = "probe.changed";
const silent = createLogger(() => undefined, "catch-up");

const copyOf = (event: StoredEvent, pos: number, version: number): Copy => ({
  ...event,
  pos,
  version,
});

/** One event the publisher wrote at both versions: the same id and subject, a `pos` and a version for each. */
const copiesOf = (number: number, firstPos: number, type: string): readonly Copy[] =>
  [1, 2].map((version, index) =>
    copyOf(probeEvent({ number, subject: number, seq: 1, type }), firstPos + index, version),
  );

/** The feed of `count` events at versions 1 and 2, in the order the outbox writes them: pos 1 and 2 are one event. */
const bothVersions = (count: number, type = changed): readonly Copy[] =>
  Array.from({ length: count }, (_unused, index) =>
    copiesOf(index + 1, index * 2 + 1, type),
  ).flat();

/**
 * The publisher's feed as the reader sees it for `reads`: the rows whose version is the one asked
 * for the type, served `size` to a page from the `pos` the reader asks for. Each `after` it was
 * asked for is kept, and so are the reads it was made for.
 */
const feedFor = (events: readonly Copy[], size = 100) => {
  const asked: number[] = [];
  const made: string[][] = [];
  const readerFor = (reads: readonly ReadVersion[]): FeedReader => {
    made.push(reads.map((read) => `${read.type}@${read.version}`));
    return {
      read: (after) => {
        asked.push(after);
        return Promise.resolve({
          kind: "events",
          events: events
            .filter(
              (event) =>
                event.pos > after &&
                reads.some((read) => read.type === event.type && read.version === event.version),
            )
            .slice(0, size),
        });
      },
    };
  };
  return { readerFor, asked, made };
};

/** The subscriber's inbox, and the handle of the code that reads `version`: a deploy is a new handle on the same inbox. */
const subscriber = () => {
  const clock = createManualClock(TimestampSchema.parse("2026-11-27T12:00:00.000Z"));
  const inbox = createMemoryInbox([probeProjection]);
  const handleReading = (version: number): Handle =>
    createHandle({
      inbox,
      projections: [probeProjection],
      reads: readsOf([probeProjection], version),
      clock,
      ids: createIds(clock, systemRandomBytes),
    });
  return { inbox, handleReading };
};

const posOf = (body: unknown): number | undefined =>
  typeof body === "object" && body !== null && "pos" in body && typeof body.pos === "number"
    ? body.pos
    : undefined;

/** A backfill that gets `events` past the cursor it is given and then stops as `stopped` says. */
const stoppingAfter =
  (events: number, stopped: BackfillSummary["stopped"]): Backfill =>
  (after) =>
    Promise.resolve({
      counts: { applied: events, duplicate: 0, ignored: 0, retryable: 0, poison: 0 },
      after: after + events,
      stopped,
    });

const reading = (version: number) => [
  { type: created, version },
  { type: changed, version },
];

const catchUpFor = (
  deps: {
    readonly store: ReadVersions;
    readonly backfillFor: (reads: readonly ReadVersion[]) => Backfill;
  },
  version: number,
) =>
  createVersionCatchUp({
    source,
    reads: reading(version),
    store: deps.store,
    backfillFor: deps.backfillFor,
  });

describe("the catch-up after a switch of version", () => {
  it("applies an event whose two copies were each acked by the code that did not read them, once", async () => {
    const { inbox, handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    const events = bothVersions(1);
    const [v1Copy, v2Copy] = events;

    // The copy of version 2 reaches the code that reads 1, which acks it, and then the deploy
    // switches, and the copy of version 1 reaches the code that reads 2, which acks it too.
    expect(await handleReading(1)(v2Copy)).toMatchObject({ kind: "ignored" });
    const afterSwitch = handleReading(2);
    expect(await afterSwitch(v1Copy)).toMatchObject({ kind: "ignored" });
    expect(inbox.rows("probe")).toEqual([]);

    const feed = feedFor(events);
    const catchUp = catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: afterSwitch }),
      },
      2,
    );
    const summary = await catchUp(silent);

    expect(summary.caughtUp).toBe(true);
    expect(summary.run?.counts).toEqual({
      applied: 1,
      duplicate: 0,
      ignored: 0,
      retryable: 0,
      poison: 0,
    });
    expect(inbox.claimed()).toBe(1);
    expect(inbox.rows("probe").map((row) => row.seq)).toEqual([1]);
    expect(await store.rows(source, [created, changed])).toEqual([
      { type: created, saved: 2, pending: undefined },
      { type: changed, saved: 2, pending: undefined },
    ]);
    // The queue delivers the copy of version 2 late: the event is a duplicate and applies nothing twice.
    expect(await afterSwitch(v2Copy)).toEqual({ kind: "duplicate" });
    expect(inbox.claimed()).toBe(1);
  });

  it("asks the feed for the due reads at the version it now reads, and for no other", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, [{ type: created, version: 1 }]);
    await store.save(source, [{ type: changed, version: 2 }]);
    const feed = feedFor(bothVersions(2));
    const summary = await catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2) }),
      },
      2,
    )(silent);
    expect(summary.due).toEqual([{ type: created, version: 2 }]);
    expect(feed.made).toEqual([[`${created}@2`]]);
  });
});

describe("the catch-up that stops before the end of the feed", () => {
  it("saves the cursor and leaves the version when the budget runs out, then resumes from it and saves the version at the end", async () => {
    const { inbox, handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    const feed = feedFor(
      bothVersions(5).filter((event) => event.version === 2),
      2,
    );
    const catchUp = catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2), budget: 2 }),
      },
      2,
    );

    const first = await catchUp(silent);
    expect(first.caughtUp).toBe(false);
    expect(first.run).toMatchObject({ after: 4, stopped: { by: "budget" } });
    expect(await store.rows(source, [created])).toEqual([
      { type: created, saved: 1, pending: { version: 2, after: 4 } },
    ]);
    expect(feed.asked).toEqual([0]);

    const second = await catchUp(silent);
    expect(second.run).toMatchObject({ after: 8, stopped: { by: "budget" } });
    expect(feed.asked.slice(1)).toEqual([4]);
    expect((await store.rows(source, [created]))[0]?.saved).toBe(1);

    const third = await catchUp(silent);
    expect(third.caughtUp).toBe(true);
    expect(third.run).toMatchObject({ after: 10, stopped: { by: "end" } });
    expect(feed.asked.slice(2)).toEqual([8, 10]);
    expect(await store.rows(source, [created, changed])).toEqual([
      { type: created, saved: 2, pending: undefined },
      { type: changed, saved: 2, pending: undefined },
    ]);
    expect(inbox.claimed()).toBe(5);
  });

  it("saves the cursor before an event the store would not take, and applies it on the run after", async () => {
    const { inbox, handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    const real = handleReading(2);
    let down = true;
    const handle: Handle = (body) =>
      down && posOf(body) === 6
        ? Promise.resolve({ kind: "retryable", reason: "Error: D1 is down" } satisfies Outcome)
        : real(body);
    const feed = feedFor(bothVersions(4));
    const catchUp = catchUpFor(
      { store, backfillFor: (reads) => createBackfill({ feed: feed.readerFor(reads), handle }) },
      2,
    );

    const first = await catchUp(silent);
    expect(first.run?.stopped).toEqual({ by: "retryable", reason: "Error: D1 is down" });
    expect(await store.rows(source, [created])).toEqual([
      { type: created, saved: 1, pending: { version: 2, after: 4 } },
    ]);
    expect(inbox.claimed()).toBe(2);

    down = false;
    const second = await catchUp(silent);
    expect(second.caughtUp).toBe(true);
    expect(feed.asked.slice(-2)).toEqual([4, 8]);
    expect(inbox.claimed()).toBe(4);
  });

  it("saves the cursor when the feed cannot be read", async () => {
    const store = createMemoryReadVersions();
    const failing = stoppingAfter(3, { by: "feed", reason: "The feed answered 503." });
    const summary = await catchUpFor({ store, backfillFor: () => failing }, 2)(silent);
    expect(summary.caughtUp).toBe(false);
    expect(await store.rows(source, [created])).toEqual([
      { type: created, saved: undefined, pending: { version: 2, after: 3 } },
    ]);
  });

  it("starts again from the start of the feed when the cursor was kept for another version", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    await store.keep(source, reading(2), 6);
    const feed = feedFor(bothVersions(2));
    await catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(3) }),
      },
      3,
    )(silent);
    expect(feed.asked[0]).toBe(0);
  });

  it("starts from the lowest cursor of the reads it runs together", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    await store.keep(source, [{ type: created, version: 2 }], 6);
    await store.keep(source, [{ type: changed, version: 2 }], 2);
    const feed = feedFor(bothVersions(5));
    await catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2) }),
      },
      2,
    )(silent);
    expect(feed.asked[0]).toBe(2);
  });

  it("starts from the start when one of the reads has no cursor", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    await store.keep(source, [{ type: created, version: 2 }], 6);
    const feed = feedFor(bothVersions(5));
    await catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2) }),
      },
      2,
    )(silent);
    expect(feed.asked[0]).toBe(0);
  });

  it("returns a pruned feed as it is, with nothing saved, so the caller can rebuild", async () => {
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    await store.keep(source, reading(2), 3);
    // The run got past the stored cursor before the feed answered pruned.
    const pruned = stoppingAfter(2, { by: "pruned", prunedThrough: 50 });
    const summary = await catchUpFor({ store, backfillFor: () => pruned }, 2)(silent);
    expect(summary.caughtUp).toBe(false);
    expect(summary.run?.stopped).toEqual({ by: "pruned", prunedThrough: 50 });
    expect(await store.rows(source, [created])).toEqual([
      { type: created, saved: 1, pending: { version: 2, after: 3 } },
    ]);
  });
});

describe("the catch-up when nothing is due", () => {
  it("reads no feed when every saved version is the one configured", async () => {
    const store = createMemoryReadVersions();
    await store.save(source, reading(2));
    let built = 0;
    const summary = await catchUpFor(
      {
        store,
        backfillFor: () => {
          built += 1;
          return () => Promise.reject(new Error("The feed must not be read."));
        },
      },
      2,
    )(silent);
    expect(summary).toEqual({ due: [], run: undefined, caughtUp: true });
    expect(built).toBe(0);
  });

  it("reads no feed after a run that finished, and when a newer version was saved than the one configured", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, reading(1));
    const feed = feedFor(bothVersions(2));
    const catchUp = catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2) }),
      },
      2,
    );
    await catchUp(silent);
    const reads = feed.asked.length;
    expect((await catchUp(silent)).run).toBeUndefined();
    await store.save(source, reading(3));
    expect((await catchUp(silent)).run).toBeUndefined();
    expect(feed.asked).toHaveLength(reads);
  });

  it("catches up a type that has no row, which counts as a switch, from the start of the feed", async () => {
    const { inbox, handleReading } = subscriber();
    const store = createMemoryReadVersions();
    await store.save(source, [{ type: changed, version: 1 }]);
    const events = bothVersions(3, created).filter((event) => event.version === 1);
    const feed = feedFor(events);
    const summary = await catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(1) }),
      },
      1,
    )(silent);
    expect(summary.due).toEqual([{ type: created, version: 1 }]);
    expect(summary.caughtUp).toBe(true);
    expect(feed.made).toEqual([[`${created}@1`]]);
    expect(await store.rows(source, [created])).toEqual([
      { type: created, saved: 1, pending: undefined },
    ]);
    expect(inbox.claimed()).toBe(3);
  });

  it("catches up a subscriber whose store holds nothing at all", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    const feed = feedFor(bothVersions(2).filter((event) => event.type === created));
    const summary = await catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(1) }),
      },
      1,
    )(silent);
    expect(summary.due).toEqual(reading(1));
    expect(feed.asked[0]).toBe(0);
    expect(summary.caughtUp).toBe(true);
  });

  it("does nothing for a subscriber that reads no type", async () => {
    const store = createMemoryReadVersions();
    const summary = await createVersionCatchUp({
      source,
      reads: [],
      store,
      backfillFor: () => () => Promise.reject(new Error("The feed must not be read.")),
    })(silent);
    expect(summary).toEqual({ due: [], run: undefined, caughtUp: true });
  });
});

describe("the catch-up, keeping the books", () => {
  it("lets a failure of the store through, and saves nothing, when the version cannot be saved at the end", async () => {
    const { handleReading } = subscriber();
    const memory = createMemoryReadVersions();
    const store: ReadVersions = {
      ...memory,
      save: () => Promise.reject(new Error("D1 is down")),
    };
    const feed = feedFor(bothVersions(1));
    const catchUp = catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2) }),
      },
      2,
    );
    await expect(catchUp(silent)).rejects.toThrow("D1 is down");
    expect(await memory.rows(source, [created])).toEqual([]);
  });

  it("logs what it ran and where it stopped, and says so quietly when nothing was due", async () => {
    const { handleReading } = subscriber();
    const store = createMemoryReadVersions();
    const logged: Record<string, unknown>[] = [];
    const log = createLogger((_level, line) => {
      logged.push(parseLine(line));
    }, "catch-up");
    const feed = feedFor(bothVersions(2));
    const catchUp = catchUpFor(
      {
        store,
        backfillFor: (reads) =>
          createBackfill({ feed: feed.readerFor(reads), handle: handleReading(2) }),
      },
      2,
    );
    await catchUp(log);
    await catchUp(log);
    const stopped = logged.find((entry) => entry["msg"] === "version catch-up stopped");
    expect(stopped).toMatchObject({
      level: "info",
      due: [`${created}@2`, `${changed}@2`],
      from: 0,
      after: 4,
      stopped: { by: "end" },
    });
    expect(logged.at(-1)).toMatchObject({ level: "debug", msg: "version catch-up not due" });
  });
});
