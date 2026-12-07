import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import { createBackfill, type FeedEvent, type FeedReader } from "../../src/core/events/backfill.ts";
import type { RebuildInbox } from "../../src/core/events/inbox.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import { createRebuild, type RebuildTarget } from "../../src/core/events/rebuild.ts";
import type { SnapshotReader } from "../../src/core/events/snapshot.ts";
import { createHandle } from "../../src/core/http/handle.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { defineProjection } from "../../src/core/schemas/projection.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";
import { createProbePublisher, idOf } from "../support/probe-publisher.ts";
import { readsOf } from "../support/reads.ts";

const silent = createLogger(() => undefined, "rebuild");

const noteProjection = defineProjection({
  table: "note",
  subjectType: "note",
  types: ["note.changed"],
  columns: ["text"],
  personal: [],
  schema: z.object({ text: z.string() }),
});

const subscriber = (projections = [probeProjection]) => {
  const clock = createManualClock(TimestampSchema.parse("2026-11-27T12:00:00.000Z"));
  const inbox = createMemoryInbox(projections);
  const handle = createHandle({
    inbox,
    projections,
    reads: readsOf(projections),
    clock,
    ids: createIds(clock, systemRandomBytes),
  });
  return { inbox, handle };
};

/** What a copy that was given every event of the publisher, in order, holds. */
const liveCopy = (publisher: ReturnType<typeof createProbePublisher>) => {
  const { inbox, handle } = subscriber();
  return publisher
    .everything()
    .reduce(async (previous, event) => {
      await previous;
      await handle(event);
    }, Promise.resolve())
    .then(() => inbox.rows("probe"));
};

const feedEvent = (event: StoredEvent): FeedEvent => ({ ...event });

const sorted = <Row extends { readonly id: string }>(rows: readonly Row[]): readonly Row[] =>
  rows.toSorted((left, right) => left.id.localeCompare(right.id));

const targetOf = (publisher: ReturnType<typeof createProbePublisher>): RebuildTarget => ({
  projection: probeProjection,
  snapshot: publisher.snapshot,
});

const noteSnapshot = (asOfPos: number, text: string): SnapshotReader => ({
  read: () =>
    Promise.resolve({
      asOfPos,
      entries: [{ id: idOf(90), seq: 2, text }],
    }),
});

const failing = (inbox: RebuildInbox, step: "wipe" | "load"): RebuildInbox => ({
  apply: (claim, write) => inbox.apply(claim, write),
  wipe: (source, tables) =>
    step === "wipe" ? Promise.reject(new Error("D1 is down")) : inbox.wipe(source, tables),
  load: (writes) =>
    step === "load" ? Promise.reject(new Error("D1 is down")) : inbox.load(writes),
});

describe("the rebuild, a copy behind a feed that was pruned", () => {
  it("ends equal to a copy that was given every event, though the feed no longer holds them", async () => {
    const publisher = createProbePublisher(2);
    publisher.changes(1, 2, 3, 1, 2, 1);
    publisher.remove(3);
    publisher.prune(5);
    publisher.change(2);
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({ snapshots: 1, stopped: { by: "end" } });
    expect(sorted(inbox.rows("probe"))).toEqual(sorted(await liveCopy(publisher)));
  });

  it("replays from the snapshot's position and not from the start, which the feed would refuse", async () => {
    const publisher = createProbePublisher(2);
    publisher.changes(1, 2, 3);
    publisher.prune(3);
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary.asOfPos).toBe(3);
    expect(summary.after).toBe(3);
    expect(summary.counts).toEqual({
      applied: 0,
      duplicate: 0,
      ignored: 0,
      retryable: 0,
      poison: 0,
    });
    expect(inbox.rows("probe")).toHaveLength(3);
  });

  it("deletes the rows and claims the copy held, so a stale row the publisher no longer lists is gone", async () => {
    const publisher = createProbePublisher();
    publisher.change(1);
    const { inbox, handle } = subscriber();
    const stale = probeEvent({ number: 9, subject: 9, seq: 1 });
    await handle(stale);
    expect(inbox.rows("probe")).toHaveLength(1);
    await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(inbox.rows("probe").map((row) => row.id)).toEqual([
      probeEvent({ number: 1, subject: 1, seq: 1 }).subject.id,
    ]);
  });

  it("keeps the claims of another source, and takes the events of this one again", async () => {
    const publisher = createProbePublisher();
    publisher.change(1);
    const { inbox, handle } = subscriber();
    await handle(probeEvent({ number: 5, subject: 5, seq: 1, source: "beta" }));
    await handle(publisher.everything()[0]);
    await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(inbox.claimed()).toBe(1);
  });

  it("lists a deleted subject as a tombstone with its personal fields empty", async () => {
    const publisher = createProbePublisher();
    publisher.change(1, { name: "Ana", email: "ana@example.test" });
    publisher.remove(1);
    publisher.prune(2);
    const { inbox, handle } = subscriber();
    await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(inbox.rows("probe")).toEqual([
      {
        id: probeEvent({ number: 1, subject: 1, seq: 1 }).subject.id,
        seq: 2,
        deleted: true,
        fields: { name: null, email: null, score: 1 },
      },
    ]);
  });
});

describe("the rebuild, a feed pruned again while it replays", () => {
  it("takes a newer snapshot and goes on, without wiping again", async () => {
    const publisher = createProbePublisher(1, (read) => {
      if (read === 1) {
        publisher.change(1);
        publisher.prune(3);
      }
    });
    publisher.change(1);
    publisher.change(2);
    publisher.prune(2);
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({ snapshots: 2, asOfPos: 3, stopped: { by: "end" } });
    expect(sorted(inbox.rows("probe"))).toEqual(sorted(await liveCopy(publisher)));
  });

  it("gives up with pruned after as many snapshots as it was allowed", async () => {
    const publisher = createProbePublisher();
    publisher.change(1);
    const feed: FeedReader = { read: () => Promise.resolve({ kind: "pruned", prunedThrough: 99 }) };
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed,
      handle,
      snapshots: 2,
    })(silent);
    expect(summary).toMatchObject({ snapshots: 2, stopped: { by: "pruned", prunedThrough: 99 } });
    expect(publisher.reads().snapshot).toBe(2);
  });

  it("takes three snapshots when it is not told how many", async () => {
    const publisher = createProbePublisher();
    const feed: FeedReader = { read: () => Promise.resolve({ kind: "pruned", prunedThrough: 99 }) };
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({ snapshots: 3, stopped: { by: "pruned" } });
    expect(publisher.reads().snapshot).toBe(3);
  });

  it("takes one snapshot when it is allowed one", async () => {
    const publisher = createProbePublisher();
    const feed: FeedReader = { read: () => Promise.resolve({ kind: "pruned", prunedThrough: 99 }) };
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed,
      handle,
      snapshots: 1,
    })(silent);
    expect(summary.snapshots).toBe(1);
    expect(publisher.reads().snapshot).toBe(1);
  });
});

describe("the rebuild, two projections that one publisher feeds", () => {
  it("replays from the lowest of the snapshots' positions, and the higher snapshot is not overwritten by what it replays", async () => {
    const publisher = createProbePublisher(2);
    publisher.changes(1, 2, 3);
    const { inbox, handle } = subscriber([probeProjection, noteProjection]);
    const summary = await createRebuild({
      source: "alpha",
      targets: [
        targetOf(publisher),
        { projection: noteProjection, snapshot: noteSnapshot(1, "the note") },
      ],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({ snapshots: 1, asOfPos: 1, loaded: 4, stopped: { by: "end" } });
    expect(inbox.rows("note")).toEqual([
      { id: idOf(90), seq: 2, deleted: false, fields: { text: "the note" } },
    ]);
    expect(inbox.rows("probe")).toHaveLength(3);
  });

  it("wipes the tables of every target", async () => {
    const publisher = createProbePublisher();
    const { inbox, handle } = subscriber([probeProjection, noteProjection]);
    await inbox.load([
      {
        table: "note",
        id: idOf(91),
        seq: 1,
        deleted: false,
        fields: { text: "stale" },
      },
    ]);
    await createRebuild({
      source: "alpha",
      targets: [
        targetOf(publisher),
        {
          projection: noteProjection,
          snapshot: { read: () => Promise.resolve({ asOfPos: 0, entries: [] }) },
        },
      ],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(inbox.rows("note")).toEqual([]);
  });
});

describe("the rebuild, the outcome of every replayed event", () => {
  it("counts each kind once over the replay, and stops at the event the store would not take", async () => {
    const first = probeEvent({ number: 1, subject: 1, seq: 1 });
    const events = [
      first,
      { ...first, pos: 2 },
      probeEvent({ number: 3, subject: 2, seq: 1, type: "probe.unread" }),
      probeEvent({ number: 4, subject: 3, seq: 1, data: { name: 5 } }),
      probeEvent({ number: 5, subject: 4, seq: 1 }),
      probeEvent({ number: 6, subject: 5, seq: 1 }),
    ];
    const feed: FeedReader = {
      read: (after) =>
        Promise.resolve({
          kind: "events",
          events: events.filter((event) => event.pos > after).map((event) => feedEvent(event)),
        }),
    };
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [
        {
          projection: probeProjection,
          snapshot: { read: () => Promise.resolve({ asOfPos: 0, entries: [] }) },
        },
      ],
      inbox,
      feed,
      handle: (body) =>
        z.object({ pos: z.number() }).parse(body).pos === 5
          ? Promise.reject(new Error("D1 is down"))
          : handle(body),
    })(silent);
    expect(summary.counts).toEqual({
      applied: 1,
      duplicate: 1,
      ignored: 1,
      retryable: 1,
      poison: 1,
    });
    expect(summary.stopped).toEqual({ by: "retryable", reason: "Error: D1 is down" });
    expect(summary.after).toBe(4);
  });
});

describe("the rebuild, an entry no projection can read", () => {
  it("counts it, writes nothing for it, and loads the others", async () => {
    const snapshot: SnapshotReader = {
      read: () =>
        Promise.resolve({
          asOfPos: 0,
          entries: [
            { id: idOf(92), seq: 1, name: 5 },
            { id: idOf(93), seq: 1, name: "Bo", email: null, score: 1 },
          ],
        }),
    };
    const { inbox, handle } = subscriber();
    const publisher = createProbePublisher();
    const summary = await createRebuild({
      source: "alpha",
      targets: [{ projection: probeProjection, snapshot }],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({ loaded: 1, unreadable: 1, stopped: { by: "end" } });
    expect(inbox.rows("probe")).toHaveLength(1);
  });
});

describe("the rebuild, a failure in each step", () => {
  it("answers store when the wipe fails, and has loaded nothing", async () => {
    const publisher = createProbePublisher();
    publisher.change(1);
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox: failing(inbox, "wipe"),
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({
      snapshots: 0,
      loaded: 0,
      stopped: { by: "store", reason: "Error: D1 is down" },
    });
    expect(publisher.reads()).toEqual({ feed: 0, snapshot: 0 });
  });

  it("answers store when the load fails, and has loaded nothing", async () => {
    const publisher = createProbePublisher();
    publisher.change(1);
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox: failing(inbox, "load"),
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({
      snapshots: 1,
      loaded: 0,
      stopped: { by: "store", reason: "Error: D1 is down" },
    });
    expect(publisher.reads().feed).toBe(0);
  });

  it("answers snapshot when the snapshot cannot be read, naming what failed", async () => {
    const publisher = createProbePublisher();
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [
        {
          projection: probeProjection,
          snapshot: { read: () => Promise.reject(new Error("The snapshot route answered 503.")) },
        },
      ],
      inbox,
      feed: publisher.feed,
      handle,
    })(silent);
    expect(summary).toMatchObject({
      snapshots: 0,
      stopped: { by: "snapshot", reason: "Error: The snapshot route answered 503." },
    });
  });

  it("answers what the replay stopped on, and a backfill from after finishes it", async () => {
    const publisher = createProbePublisher(2, (read) => {
      if (read === 1) {
        publisher.changes(1, 2, 3);
      }
    });
    publisher.changes(1, 2, 3);
    publisher.prune(3);
    const { inbox, handle } = subscriber();
    const summary = await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
      budget: 1,
    })(silent);
    expect(summary).toMatchObject({ asOfPos: 3, after: 4, stopped: { by: "budget" } });
    const caughtUp = await createBackfill({ feed: publisher.feed, handle })(summary.after, silent);
    expect(caughtUp.stopped).toEqual({ by: "end" });
    expect(sorted(inbox.rows("probe"))).toEqual(sorted(await liveCopy(publisher)));
  });

  it("answers the feed's own failure in the replay, and runs again to the end", async () => {
    const publisher = createProbePublisher(50, (read) => {
      if (read === 1) {
        publisher.change(1);
      }
    });
    publisher.change(1);
    publisher.prune(1);
    publisher.change(1);
    let broken = true;
    const feed: FeedReader = {
      read: (after) =>
        broken ? Promise.reject(new Error("The feed answered 503.")) : publisher.feed.read(after),
    };
    const { inbox, handle } = subscriber();
    const rebuild = createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed,
      handle,
    });
    expect(await rebuild(silent)).toMatchObject({
      stopped: { by: "feed", reason: "Error: The feed answered 503." },
      after: 2,
    });
    broken = false;
    expect(await rebuild(silent)).toMatchObject({ stopped: { by: "end" } });
    expect(sorted(inbox.rows("probe"))).toEqual(sorted(await liveCopy(publisher)));
  });
});

describe("the rebuild, what it logs", () => {
  it("writes one line when it stops, with the counts, and nothing out of an entry", async () => {
    const publisher = createProbePublisher();
    publisher.change(1, { name: "ana@example.test", email: "ana@example.test" });
    const lines: Record<string, unknown>[] = [];
    const log = createLogger((_level, line) => {
      lines.push(parseLine(line));
    }, "run-1");
    const { inbox, handle } = subscriber();
    await createRebuild({
      source: "alpha",
      targets: [targetOf(publisher)],
      inbox,
      feed: publisher.feed,
      handle,
    })(log);
    const rebuilt = lines.filter((line) => line["msg"] === "rebuild stopped");
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0]).toMatchObject({
      snapshots: 1,
      loaded: 1,
      unreadable: 0,
      stopped: { by: "end" },
    });
    expect(JSON.stringify(lines)).not.toContain("ana@example.test");
  });
});
