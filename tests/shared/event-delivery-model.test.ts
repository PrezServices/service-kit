import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox, type ProjectionRow } from "../../src/core/adapters/memory/inbox.ts";
import { createMemoryOutbox } from "../../src/core/adapters/memory/outbox.ts";
import { createBackfill, type FeedReader } from "../../src/core/events/backfill.ts";
import { type EventVersions, eventVersionsOf } from "../../src/core/events/event-versions.ts";
import type { EventDraft, StoredEvent } from "../../src/core/events/outbox.ts";
import { createHandle, type Handle, type Outcome } from "../../src/core/http/handle.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { feedEventOf } from "../support/feed-event.ts";
import { inOrder } from "../support/in-order.ts";
import { probeEvent, probeProjection } from "../support/probe.ts";
import { readsOf } from "../support/reads.ts";

/**
 * The scenario of `formal/EventDelivery.tla`, replayed on the real `handle`: publisher p1's events
 * e1, e2 and e3 for subject s1, where e3 is a deletion, and publisher p2's event, which has the id
 * of e1 and is about another subject. The model proves its invariants over every order TLC can
 * reach. This test holds the code to the same ones, over every order of the four events in which
 * each arrives once or twice, so a duplicate and an ack lost before the queue saw it are both in.
 */
const e1 = probeEvent({ number: 1, subject: 1, seq: 1, source: "p1" });
const e2 = probeEvent({ number: 2, subject: 1, seq: 2, source: "p1" });
const e3 = probeEvent({
  number: 3,
  subject: 1,
  seq: 3,
  source: "p1",
  data: { name: "Ana", email: "ana@example.test", score: 3, deleted: true },
});
const foreign = probeEvent({ number: 1, subject: 2, seq: 1, source: "p2" });
const events = [e1, e2, e3, foreign];

/** Every order in which event `index` arrives `left[index]` more times, once for each distinct order. */
const arrangements = (left: readonly number[]): number[][] =>
  left.every((count) => count === 0)
    ? [[]]
    : left.flatMap((count, index) =>
        count === 0
          ? []
          : arrangements(left.map((other, at) => (at === index ? other - 1 : other))).map((rest) =>
              [index].concat(rest),
            ),
      );

const copies = [1, 2];
const allArrivals = copies
  .flatMap((a) => copies.flatMap((b) => copies.flatMap((c) => copies.map((d) => [a, b, c, d]))))
  .flatMap((counts) => arrangements(counts));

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

const byId = (rows: readonly ProjectionRow[]): readonly ProjectionRow[] =>
  rows.toSorted((left, right) => left.id.localeCompare(right.id));

const inOrderRows = async (): Promise<readonly ProjectionRow[]> => {
  const { inbox, handle } = subscriber();
  await inOrder(events, (event) => handle(event));
  return byId(inbox.rows("probe"));
};

/** What the model's invariants say the projection must hold once `arrived` have been handled. */
const expectedRow = (subject: number, arrived: ReadonlySet<number>): ProjectionRow | undefined => {
  const here = events.filter(
    (event, index) => arrived.has(index) && event.subject.id === events[subject]?.subject.id,
  );
  const newest = here.toSorted((left, right) => right.subject.seq - left.subject.seq).at(0);
  if (newest === undefined) {
    return undefined;
  }
  const deleted = here.some((event) => event === e3);
  return {
    id: newest.subject.id,
    seq: newest.subject.seq,
    deleted,
    fields: deleted
      ? { name: null, email: null, score: 3 }
      : {
          name: `Name ${newest.subject.seq}`,
          email: `name${newest.subject.seq}@example.test`,
          score: newest.subject.seq,
        },
  };
};

describe("the scenario of EventDelivery.tla, on the real handle", () => {
  it("covers every order of the four events, each arriving once or twice", () => {
    expect(allArrivals).toHaveLength(6384);
    expect(new Set(allArrivals.map((arrival) => arrival.join(""))).size).toBe(6384);
  });

  it("holds NoEventAppliedTwice, DuplicateMeansSeenBefore, OlderNeverOverwritesNewer, DeletedStaysDeleted and EveryEventHasItsRows after every step of every order", async () => {
    const problems: string[] = [];
    await inOrder(allArrivals, async (arrival) => {
      const { inbox, handle } = subscriber();
      const arrived = new Set<number>();
      await inOrder(arrival, async (index, step) => {
        const outcome = await handle(events[index]);
        const first = !arrived.has(index);
        arrived.add(index);
        const where = `order ${arrival.join("")} step ${step + 1}`;
        if (outcome.kind !== (first ? "applied" : "duplicate")) {
          problems.push(`${where}: ${outcome.kind} for a ${first ? "first" : "repeated"} arrival`);
        }
        if (inbox.claimed() !== arrived.size) {
          problems.push(`${where}: ${inbox.claimed()} claims for ${arrived.size} events`);
        }
        const rows = byId(inbox.rows("probe"));
        const wanted = byId(
          [expectedRow(0, arrived), expectedRow(3, arrived)].filter((row) => row !== undefined),
        );
        if (JSON.stringify(rows) !== JSON.stringify(wanted)) {
          problems.push(`${where}: rows ${JSON.stringify(rows)}, wanted ${JSON.stringify(wanted)}`);
        }
      });
    });
    expect(problems).toEqual([]);
  });

  it("ends in the state in-order delivery gives, whichever order the events came in", async () => {
    const reference = await inOrderRows();
    const different: string[] = [];
    await inOrder(allArrivals, async (arrival) => {
      const { inbox, handle } = subscriber();
      await inOrder(arrival, (index) => handle(events[index]));
      if (JSON.stringify(byId(inbox.rows("probe"))) !== JSON.stringify(reference)) {
        different.push(arrival.join(""));
      }
    });
    expect(different).toEqual([]);
  });

  it("leaves the deleted subject with no personal data, and the other subject with its own", async () => {
    const rows = await inOrderRows();
    expect(rows).toEqual([
      { id: e1.subject.id, seq: 3, deleted: true, fields: { name: null, email: null, score: 3 } },
      {
        id: foreign.subject.id,
        seq: 1,
        deleted: false,
        fields: { name: "Name 1", email: "name1@example.test", score: 1 },
      },
    ]);
  });
});

/**
 * The `versions` scenario of the same model, replayed on the real outbox, `handle` and join
 * backfill. The publisher serves `probe.changed` at v1 and v2 and writes two events for one subject
 * in that window, which is four rows: a copy of each event at each version, each with its own `pos`.
 * Subscriber x reads v1, then switches to v2 in one deploy, at any point of the arrivals. The queue
 * hands x each copy once, or one of them twice, in any order. A copy of the version x does not read
 * is acked with no claim, so an event whose v2 copy came before the switch and whose v1 copy after it
 * is lost to the queue, and only a backfill of the feed at v2 that follows the switch gives it back.
 */
const ChangedData = z.object({ name: z.string(), email: z.string(), score: z.number() });
const Copy = z.object({
  id: z.string(),
  version: z.number(),
  subject: z.object({ seq: z.number() }),
});

/** v2 puts a ` v2` after the name, and v1 is what a reader of v1 has always been sent. */
const windowVersions = eventVersionsOf(
  { "probe.changed": { 1: true, 2: true } },
  {
    "probe.changed": {
      1: (newest) => {
        const data = ChangedData.parse(newest);
        return { ...data, name: data.name.replace(/ v2$/u, "") };
      },
    },
  },
);

const oneVersion = eventVersionsOf({ "probe.changed": { 1: true } }, {});

const nameAt = (seq: number, version: number): string =>
  version === 2 ? `Name ${seq} v2` : `Name ${seq}`;

/** What a handler builds for event `seq` of the one subject, at the newest version served. */
const draftOf = (seq: number, version: number): EventDraft => ({
  id: UlidSchema.parse(`01JE${seq.toString().padStart(22, "0")}`),
  type: "probe.changed",
  version,
  occurredAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
  subject: { type: "probe", id: UlidSchema.parse(`01JZ${"1".padStart(22, "0")}`), seq },
  data: { name: nameAt(seq, version), email: `name${seq}@example.test`, score: seq },
});

/** The rows the outbox stores when a handler builds each of `drafts` in turn, as the feed holds them. */
const storedBy = (
  versions: EventVersions,
  drafts: readonly EventDraft[],
): readonly StoredEvent[] => {
  const outbox = createMemoryOutbox({ source: "p1", subscriptions: [], versions });
  for (const draft of drafts) {
    outbox.append(draft);
  }
  return outbox.all();
};

const windowRows = storedBy(windowVersions, [draftOf(1, 2), draftOf(2, 2)]);

type CatchUp = "at the switch" | "at the end" | "never";

interface Seen {
  readonly id: string;
  readonly seq: number;
  readonly version: number;
  /** The version x read when it handled this copy. */
  readonly reading: number;
  readonly kind: Outcome["kind"];
}

/**
 * Hands `rows` to x in the order `arrival` names, by index. x reads v1 until `switchAt` copies have
 * arrived and v2 from then on, and its deploy runs the backfill of the feed at v2 when `catchUp`
 * says: at the switch, or after the last arrival. Everything `handle` was given, whichever path
 * brought it, is in `seen`.
 */
const replaySwitch = async (
  rows: readonly StoredEvent[],
  arrival: readonly number[],
  switchAt: number,
  catchUp: CatchUp,
) => {
  const clock = createManualClock(TimestampSchema.parse("2026-11-27T12:00:00.000Z"));
  const inbox = createMemoryInbox([probeProjection]);
  const ids = createIds(clock, systemRandomBytes);
  const handleAt = (version: number): Handle =>
    createHandle({
      inbox,
      projections: [probeProjection],
      reads: readsOf([probeProjection], version),
      clock,
      ids,
    });
  const seen: Seen[] = [];
  let reading = 1;
  let handle = handleAt(reading);
  const tracked: Handle = async (body) => {
    const copy = Copy.parse(body);
    const outcome = await handle(body);
    seen.push({
      id: copy.id,
      seq: copy.subject.seq,
      version: copy.version,
      reading,
      kind: outcome.kind,
    });
    return outcome;
  };
  const feed: FeedReader = {
    read: (after) =>
      Promise.resolve({
        kind: "events",
        events: rows
          .filter((row) => row.pos > after && row.version === reading)
          .map((row) => feedEventOf(row)),
      }),
  };
  const catchUpNow = () => createBackfill({ feed, handle: tracked })(0, silent);
  const deploy = async (): Promise<void> => {
    reading = 2;
    handle = handleAt(reading);
    if (catchUp === "at the switch") {
      await catchUpNow();
    }
  };
  await inOrder(arrival, async (index, step) => {
    if (step === switchAt) {
      await deploy();
    }
    await tracked(JSON.parse(JSON.stringify(rows[index])));
  });
  if (switchAt === arrival.length) {
    await deploy();
  }
  if (catchUp === "at the end") {
    await catchUpNow();
  }
  return { seen, claimed: inbox.claimed(), rows: inbox.rows("probe") };
};

const silent = createLogger(() => undefined, "versions");

/**
 * What the invariants of the model say about a replay, computed apart from the code under test: a
 * copy of the version x reads is applied the first time its event is seen and a duplicate after, a
 * copy of another version is ignored and claims nothing, and the projection holds the newest event
 * that was applied, as the version it was applied at.
 */
const problemsOf = (
  run: Awaited<ReturnType<typeof replaySwitch>>,
  where: string,
  accounted: number,
): string[] => {
  const problems: string[] = [];
  const claimed = new Set<string>();
  const applied: Seen[] = [];
  for (const copy of run.seen) {
    const wanted =
      copy.version === copy.reading ? (claimed.has(copy.id) ? "duplicate" : "applied") : "ignored";
    if (copy.kind !== wanted) {
      problems.push(
        `${where}: ${copy.id} at v${copy.version} while reading v${copy.reading} was ${copy.kind}, wanted ${wanted}`,
      );
    }
    if (wanted === "applied") {
      claimed.add(copy.id);
      applied.push(copy);
    }
  }
  if (run.claimed !== claimed.size || claimed.size !== accounted) {
    problems.push(
      `${where}: ${run.claimed} claims, ${claimed.size} events applied, wanted ${accounted}`,
    );
  }
  const newest = applied.toSorted((left, right) => right.seq - left.seq).at(0);
  const wantedRows =
    newest === undefined
      ? []
      : [
          {
            id: UlidSchema.parse(`01JZ${"1".padStart(22, "0")}`),
            seq: newest.seq,
            deleted: false,
            fields: {
              name: nameAt(newest.seq, newest.version),
              email: `name${newest.seq}@example.test`,
              score: newest.seq,
            },
          },
        ];
  if (JSON.stringify(run.rows) !== JSON.stringify(wantedRows)) {
    problems.push(
      `${where}: rows ${JSON.stringify(run.rows)}, wanted ${JSON.stringify(wantedRows)}`,
    );
  }
  return problems;
};

/** Every order the four copies arrive in once each, and each order with one of them arriving twice. */
const copyArrivals: readonly (readonly number[])[] = [
  ...arrangements([1, 1, 1, 1]),
  ...[0, 1, 2, 3].flatMap((twice) =>
    arrangements([1, 1, 1, 1].map((once, index) => (index === twice ? 2 : once))),
  ),
];

const switchPoints = (arrival: readonly number[]): readonly number[] =>
  Array.from({ length: arrival.length + 1 }, (_, point) => point);

/** The events of `windowRows` the model accounts for: all of them, unless nothing catches the loss up. */
const accountedFor = (arrival: readonly number[], switchAt: number, catchUp: CatchUp): number => {
  if (catchUp !== "never") {
    return 2;
  }
  const ids = [...new Set(windowRows.map((row) => row.id))];
  return ids.filter((id) =>
    arrival.some((index, step) => {
      const copy = windowRows[index];
      return copy?.id === id && (copy.version === 1 ? step < switchAt : step >= switchAt);
    }),
  ).length;
};

describe("the versions scenario of EventDelivery.tla, on the real outbox, handle and backfill", () => {
  it("writes the four rows of the window: a copy of each event at each version, each with its own pos", () => {
    const Named = z.object({ name: z.string() });
    expect(
      windowRows.map((row) => [row.pos, row.subject.seq, row.version, Named.parse(row.data).name]),
    ).toEqual([
      [1, 1, 1, "Name 1"],
      [2, 1, 2, "Name 1 v2"],
      [3, 2, 1, "Name 2"],
      [4, 2, 2, "Name 2 v2"],
    ]);
  });

  it("covers every order of the four copies, once each or with one twice, at every switch point", () => {
    expect(copyArrivals).toHaveLength(24 + 4 * 60);
    expect(new Set(copyArrivals.map((arrival) => arrival.join(""))).size).toBe(24 + 4 * 60);
  });

  it.each(["at the switch", "at the end"] as const)(
    "holds NoEventAppliedTwice, DuplicateMeansSeenBefore, AppliedAtTheVersionRead and EveryEventHasItsRows for every order and switch point, with the catch-up %s",
    async (catchUp) => {
      const problems: string[] = [];
      await inOrder(copyArrivals, (arrival) =>
        inOrder(switchPoints(arrival), async (switchAt) => {
          const run = await replaySwitch(windowRows, arrival, switchAt, catchUp);
          problems.push(
            ...problemsOf(
              run,
              `order ${arrival.join("")} switch ${switchAt}`,
              accountedFor(arrival, switchAt, catchUp),
            ),
          );
        }),
      );
      expect(problems).toEqual([]);
    },
  );

  it("loses an event in some order when the switch is not followed by a catch-up, which is why the deploy runs one", async () => {
    const lost: string[] = [];
    const problems: string[] = [];
    await inOrder(copyArrivals, (arrival) =>
      inOrder(switchPoints(arrival), async (switchAt) => {
        const run = await replaySwitch(windowRows, arrival, switchAt, "never");
        problems.push(
          ...problemsOf(
            run,
            `order ${arrival.join("")} switch ${switchAt}`,
            accountedFor(arrival, switchAt, "never"),
          ),
        );
        if (run.claimed < 2) {
          lost.push(`${arrival.join("")}@${switchAt}`);
        }
      }),
    );
    expect(problems).toEqual([]);
    expect(lost).toContain("1302@2");
    expect(lost.length).toBeGreaterThan(0);
  });

  it("loses an event written before the window when x switches before it is applied, which is why the switch waits", async () => {
    const before = storedBy(oneVersion, [draftOf(1, 1)]);
    expect(before.map((row) => row.version)).toEqual([1]);
    const switchedFirst = await replaySwitch(before, [0], 0, "at the switch");
    expect(switchedFirst.claimed).toBe(0);
    const appliedFirst = await replaySwitch(before, [0], 1, "at the switch");
    expect(appliedFirst.claimed).toBe(1);
    expect(appliedFirst.rows).toEqual([
      {
        id: before[0]?.subject.id,
        seq: 1,
        deleted: false,
        fields: { name: "Name 1", email: "name1@example.test", score: 1 },
      },
    ]);
  });
});
