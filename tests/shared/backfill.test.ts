import { describe, expect, it } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox } from "../../src/core/adapters/memory/inbox.ts";
import {
  type BackfillSummary,
  backfillBudget,
  createBackfill,
  type FeedEvent,
  type FeedReader,
} from "../../src/core/events/backfill.ts";
import { createHandle, type Handle, type Outcome } from "../../src/core/http/handle.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { parseLine } from "../support/log.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";
import { readsOf } from "../support/reads.ts";

/** The feed as a list of events, served `size` to a page from the `pos` the reader asks for. */
const feedOf = (events: readonly FeedEvent[], size: number) => {
  const reads: number[] = [];
  const reader: FeedReader = {
    read: (after) => {
      reads.push(after);
      return Promise.resolve({
        kind: "events",
        events: events.filter((event) => event.pos > after).slice(0, size),
      });
    },
  };
  return { reader, reads };
};

/** One event of the feed for each number: its own subject and a `seq` of 1, so each is applied. */
const eventsOf = (count: number): readonly FeedEvent[] =>
  Array.from({ length: count }, (_unused, index) => ({
    ...probeEvent({ number: index + 1, subject: index + 1, seq: 1 }),
  }));

const subscriber = () => {
  const clock = createManualClock(TimestampSchema.parse("2026-11-27T12:00:00.000Z"));
  const inbox = createMemoryInbox([probeProjection]);
  const handle = createHandle({
    inbox,
    projections: [probeProjection],
    reads: readsOf([probeProjection]),
    clock,
    ids: createIds(clock, systemRandomBytes),
  });
  return { inbox, handle };
};

const silent = createLogger(() => undefined, "backfill");

const none: BackfillSummary["counts"] = {
  applied: 0,
  duplicate: 0,
  ignored: 0,
  retryable: 0,
  poison: 0,
};

const isFeedEvent = (body: unknown): body is FeedEvent =>
  typeof body === "object" && body !== null && "pos" in body && typeof body.pos === "number";

const answering =
  (answer: (event: FeedEvent) => Outcome): Handle =>
  (body) =>
    Promise.resolve(
      isFeedEvent(body) ? answer(body) : { kind: "ignored", reason: "Not a feed event." },
    );

const throwing: Handle = () => Promise.reject(new Error("bug"));

describe("the backfill, reading the feed", () => {
  it("gives every event of the feed to handle in order, page after page, and stops at an empty page", async () => {
    const { inbox, handle } = subscriber();
    const feed = feedOf(eventsOf(7), 3);
    const summary = await createBackfill({ feed: feed.reader, handle })(0, silent);
    expect(summary).toEqual({ counts: { ...none, applied: 7 }, after: 7, stopped: { by: "end" } });
    expect(feed.reads).toEqual([0, 3, 6, 7]);
    expect(inbox.rows("probe").map((row) => row.seq)).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });

  it("ends at once for an empty feed, with the point it was asked to start from", async () => {
    const feed = feedOf([], 3);
    const summary = await createBackfill({ feed: feed.reader, handle: subscriber().handle })(
      4,
      silent,
    );
    expect(summary).toEqual({ counts: none, after: 4, stopped: { by: "end" } });
    expect(feed.reads).toEqual([4]);
  });

  it("resumes after the pos it is given, and gives handle nothing before it", async () => {
    const seen: number[] = [];
    const handle = answering((event) => {
      seen.push(event.pos);
      return { kind: "applied" };
    });
    const summary = await createBackfill({ feed: feedOf(eventsOf(6), 4).reader, handle })(
      2,
      silent,
    );
    expect(seen).toEqual([3, 4, 5, 6]);
    expect(summary.after).toBe(6);
  });

  it("gives handle each event whole, as the feed served it", async () => {
    const bodies: unknown[] = [];
    const handle = answering((event) => {
      bodies.push(event);
      return { kind: "applied" };
    });
    const events = eventsOf(2);
    await createBackfill({ feed: feedOf(events, 5).reader, handle })(0, silent);
    expect(bodies).toEqual(events);
  });
});

describe("the backfill, meeting the queue", () => {
  it("counts as duplicate an event the queue delivered first, and applies nothing twice", async () => {
    const { inbox, handle } = subscriber();
    const events = eventsOf(5);
    await Promise.all(events.slice(0, 3).map((event) => handle(event)));
    const summary = await createBackfill({ feed: feedOf(events, 2).reader, handle })(0, silent);
    expect(summary.counts).toEqual({ ...none, duplicate: 3, applied: 2 });
    expect(inbox.claimed()).toBe(5);
    expect(inbox.rows("probe")).toHaveLength(5);
  });

  it("agrees with the queue when both deliver the feed at once, in whatever way they interleave", async () => {
    const { inbox, handle } = subscriber();
    const events = eventsOf(9);
    const [summary] = await Promise.all([
      createBackfill({ feed: feedOf(events, 2).reader, handle })(0, silent),
      Promise.all(events.toReversed().map((event) => handle(event))),
    ]);
    expect(summary.stopped).toEqual({ by: "end" });
    expect(summary.counts.applied + summary.counts.duplicate).toBe(9);
    expect(inbox.claimed()).toBe(9);
    expect(inbox.rows("probe")).toHaveLength(9);
  });

  it("runs a second time over the same feed and finds every event a duplicate", async () => {
    const { handle } = subscriber();
    const backfill = createBackfill({ feed: feedOf(eventsOf(4), 3).reader, handle });
    await backfill(0, silent);
    expect((await backfill(0, silent)).counts).toEqual({ ...none, duplicate: 4 });
  });
});

describe("the backfill, an event that cannot be applied", () => {
  it("skips an ignored or poison event, as a queue would, and carries on", async () => {
    const outcomes: Readonly<Record<number, Outcome>> = {
      1: { kind: "applied" },
      2: { kind: "ignored", reason: "not read" },
      3: { kind: "poison", reason: "unreadable" },
      4: { kind: "duplicate" },
    };
    const handle = answering((event) => outcomes[event.pos] ?? { kind: "applied" });
    const summary = await createBackfill({ feed: feedOf(eventsOf(5), 2).reader, handle })(
      0,
      silent,
    );
    expect(summary).toEqual({
      counts: { applied: 2, duplicate: 1, ignored: 1, retryable: 0, poison: 1 },
      after: 5,
      stopped: { by: "end" },
    });
  });

  it("stops at an event the store would not take, and at the one before it for the next run", async () => {
    const handled: number[] = [];
    const handle = answering((event) => {
      handled.push(event.pos);
      return event.pos === 4
        ? { kind: "retryable", reason: "Error: D1 is down" }
        : { kind: "applied" };
    });
    const feed = feedOf(eventsOf(8), 3);
    const summary = await createBackfill({ feed: feed.reader, handle })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, applied: 3, retryable: 1 },
      after: 3,
      stopped: { by: "retryable", reason: "Error: D1 is down" },
    });
    expect(handled).toEqual([1, 2, 3, 4]);
    expect(feed.reads).toEqual([0, 3]);
  });

  it("stops at a first event the store would not take, with the point it started from", async () => {
    const handle = answering(() => ({ kind: "retryable", reason: "down" }));
    const summary = await createBackfill({ feed: feedOf(eventsOf(3), 3).reader, handle })(
      2,
      silent,
    );
    expect(summary).toEqual({
      counts: { ...none, retryable: 1 },
      after: 2,
      stopped: { by: "retryable", reason: "down" },
    });
  });

  it("finishes when run again from where it stopped, once the store is back", async () => {
    const { inbox, handle: working } = subscriber();
    let down = true;
    const handle: Handle = (body) =>
      down && isFeedEvent(body) && body.pos === 4
        ? Promise.resolve({ kind: "retryable", reason: "down" })
        : working(body);
    const backfill = createBackfill({ feed: feedOf(eventsOf(6), 2).reader, handle });
    const first = await backfill(0, silent);
    down = false;
    const second = await backfill(first.after, silent);
    expect(second).toEqual({ counts: { ...none, applied: 3 }, after: 6, stopped: { by: "end" } });
    expect(inbox.rows("probe")).toHaveLength(6);
  });

  it("treats a handle that throws as a store that would not take the event", async () => {
    const summary = await createBackfill({
      feed: feedOf(eventsOf(2), 2).reader,
      handle: throwing,
    })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, retryable: 1 },
      after: 0,
      stopped: { by: "retryable", reason: "Error: bug" },
    });
  });
});

describe("the backfill, how much one run does", () => {
  const applied = answering(() => ({ kind: "applied" }));

  it("stops in the middle of a page when the budget is used up, with the pos of the last event it dealt with", async () => {
    const feed = feedOf(eventsOf(9), 3);
    const summary = await createBackfill({ feed: feed.reader, handle: applied, budget: 4 })(
      0,
      silent,
    );
    expect(summary).toEqual({
      counts: { ...none, applied: 4 },
      after: 4,
      stopped: { by: "budget" },
    });
    expect(feed.reads).toEqual([0, 3]);
  });

  it("stops without reading another page when the budget ends with a page", async () => {
    const feed = feedOf(eventsOf(9), 3);
    const summary = await createBackfill({ feed: feed.reader, handle: applied, budget: 6 })(
      0,
      silent,
    );
    expect(summary).toEqual({
      counts: { ...none, applied: 6 },
      after: 6,
      stopped: { by: "budget" },
    });
    expect(feed.reads).toEqual([0, 3]);
  });

  it("says budget and not end when the budget runs out as the feed does, and the next run ends at once", async () => {
    const feed = feedOf(eventsOf(3), 3);
    const summary = await createBackfill({ feed: feed.reader, handle: applied, budget: 3 })(
      0,
      silent,
    );
    expect(summary.stopped).toEqual({ by: "budget" });
    const resumed = await createBackfill({ feed: feed.reader, handle: applied, budget: 3 })(
      summary.after,
      silent,
    );
    expect(resumed).toEqual({ counts: none, after: 3, stopped: { by: "end" } });
  });

  it("counts the events that are not applied against the budget as well", async () => {
    const handle = answering(() => ({ kind: "ignored", reason: "not read" }));
    const summary = await createBackfill({
      feed: feedOf(eventsOf(9), 3).reader,
      handle,
      budget: 5,
    })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, ignored: 5 },
      after: 5,
      stopped: { by: "budget" },
    });
  });

  it("takes 500 events in a run unless it is told another budget", async () => {
    expect(backfillBudget).toBe(500);
    const summary = await createBackfill({
      feed: feedOf(eventsOf(520), 50).reader,
      handle: applied,
    })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, applied: 500 },
      after: 500,
      stopped: { by: "budget" },
    });
  });
});

describe("the backfill, a feed that cannot be read", () => {
  it("stops with what the feed's error says, keeping the pos it had reached", async () => {
    const events = eventsOf(6);
    let reads = 0;
    const feed: FeedReader = {
      read: (after) => {
        reads += 1;
        return reads === 3
          ? Promise.reject(new Error("The feed answered 503."))
          : Promise.resolve({
              kind: "events",
              events: events.filter((event) => event.pos > after).slice(0, 2),
            });
      },
    };
    const summary = await createBackfill({ feed, handle: subscriber().handle })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, applied: 4 },
      after: 4,
      stopped: { by: "feed", reason: "Error: The feed answered 503." },
    });
  });

  it("stops at a feed that serves events it has already served, which would otherwise repeat for ever", async () => {
    const feed: FeedReader = {
      read: () => Promise.resolve({ kind: "events", events: eventsOf(3) }),
    };
    const summary = await createBackfill({ feed, handle: subscriber().handle })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, applied: 3, duplicate: 3 },
      after: 3,
      stopped: { by: "feed", reason: "The feed gave events that are not past pos 3." },
    });
  });
});

const pruned = (prunedThrough: number): FeedReader => ({
  read: () => Promise.resolve({ kind: "pruned", prunedThrough }),
});

describe("the backfill, a feed that was pruned", () => {
  it("stops at once with how far the feed was pruned, applying nothing", async () => {
    const { inbox, handle } = subscriber();
    const summary = await createBackfill({ feed: pruned(40), handle })(5, silent);
    expect(summary).toEqual({
      counts: none,
      after: 5,
      stopped: { by: "pruned", prunedThrough: 40 },
    });
    expect(inbox.claimed()).toBe(0);
  });

  it("keeps the events it took before the feed answered pruned, and the pos it reached", async () => {
    const events = eventsOf(4);
    let reads = 0;
    const feed: FeedReader = {
      read: (after) => {
        reads += 1;
        return Promise.resolve(
          reads === 3
            ? { kind: "pruned", prunedThrough: 9 }
            : { kind: "events", events: events.filter((event) => event.pos > after).slice(0, 2) },
        );
      },
    };
    const { inbox, handle } = subscriber();
    const summary = await createBackfill({ feed, handle })(0, silent);
    expect(summary).toEqual({
      counts: { ...none, applied: 4 },
      after: 4,
      stopped: { by: "pruned", prunedThrough: 9 },
    });
    expect(inbox.rows("probe")).toHaveLength(4);
  });

  it("logs that it stopped because the feed was pruned, and how far", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger((_level, line) => {
      lines.push(parseLine(line));
    }, "run-1");
    await createBackfill({ feed: pruned(12), handle: subscriber().handle })(0, log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ stopped: { by: "pruned", prunedThrough: 12 } });
  });
});

describe("the backfill, what it logs", () => {
  it("writes one line when it stops, with the counts and the reason, and nothing out of an event", async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger((_level, line) => {
      lines.push(parseLine(line));
    }, "run-1");
    const events = [
      {
        ...probeEvent({
          number: 1,
          subject: 1,
          seq: 1,
          data: { name: "ana@example.test", email: null, score: 1 },
        }),
      },
    ];
    await createBackfill({ feed: feedOf(events, 5).reader, handle: subscriber().handle })(0, log);
    expect(lines).toEqual([
      {
        level: "info",
        msg: "backfill stopped",
        requestId: "run-1",
        ...none,
        applied: 1,
        after: 1,
        stopped: { by: "end" },
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("ana@example.test");
  });
});
