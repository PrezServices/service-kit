import { isDeepStrictEqual } from "node:util";
import {
  type Arbitrary,
  array,
  asyncProperty,
  boolean,
  constant,
  constantFrom,
  integer,
  oneof,
  record,
  tuple,
} from "fast-check";
import { expect } from "vitest";
import { createManualClock } from "../../src/core/adapters/memory/clock.ts";
import { createMemoryInbox, type ProjectionRow } from "../../src/core/adapters/memory/inbox.ts";
import type { RebuildInbox } from "../../src/core/events/inbox.ts";
import { createRebuild, type Rebuild } from "../../src/core/events/rebuild.ts";
import type { Snapshot, SnapshotEntry, SnapshotReader } from "../../src/core/events/snapshot.ts";
import { createHandle } from "../../src/core/http/handle.ts";
import { TimestampSchema } from "../../src/core/schemas/brands.ts";
import { createIds, systemRandomBytes } from "../../src/core/shared/ids.ts";
import { createLogger } from "../../src/core/shared/log/log.ts";
import { inOrder } from "./in-order.ts";
import { probeProjection } from "./probe.ts";
import { createProbePublisher } from "./probe-publisher.ts";
import { readsOf } from "./reads.ts";

/**
 * The scenario of `formal/Rebuild.tla`, replayed on the real rebuild: a publisher that writes four
 * events (subject 1 created, changed and deleted, then subject 2 created), a relay and queue that
 * deliver them in any order and redeliver after a lost ack, a prune job, and a rebuild that runs
 * while all of it goes on. The steps are the model's, and the rebuild's own steps are the places a
 * schedule puts live steps between.
 */
const eventCount = 4;
const first = 1;
const maxFaults = 1;

/** One step of the publisher, its relay, its prune job or the queue. A step that is not enabled does nothing. */
export type Step =
  | Readonly<{ kind: "write" }>
  | Readonly<{ kind: "send"; pos: number }>
  | Readonly<{ kind: "prune"; pos: number }>
  | Readonly<{ kind: "receive"; pos: number; lose: boolean }>;

export interface Schedule {
  /** The live steps before the rebuild starts. */
  readonly before: readonly Step[];
  /** Whether the subscriber rebuilds at all: a copy that never does must end equal too. */
  readonly rebuild: boolean;
  /** The live steps at each place the rebuild stops, in the order it reaches them. */
  readonly gaps: readonly (readonly Step[])[];
  /** For each snapshot, how many events its replica is behind the head. */
  readonly lags: readonly number[];
}

/** The rejected designs of the model, each one a choice the real rebuild makes the other way. */
export interface Design {
  readonly wipe: "batch" | "split" | "keep-inbox";
  readonly load: "seq" | "blind";
  readonly asOf: "batch" | "after";
  readonly snapshot: "tombstones" | "live-only";
  readonly gone: "told" | "silent";
}

/** The design the code has. */
export const correct: Design = {
  wipe: "batch",
  load: "seq",
  asOf: "batch",
  snapshot: "tombstones",
  gone: "told",
};

export type Invariant = "CopyEqualsLive" | "SnapshotIsACut";

export interface Replayed {
  /** The model's invariants this run broke. */
  readonly broken: readonly Invariant[];
  /** What the subscriber holds once everything is delivered, by subject. */
  readonly copy: readonly ProjectionRow[];
  /** What the publisher holds, by subject. */
  readonly held: readonly ProjectionRow[];
  /** What the rebuild reported, when the schedule ran one. */
  readonly rebuilt: Awaited<ReturnType<Rebuild>> | undefined;
}

const nobody = "nobody";
const log = createLogger(() => undefined, "rebuild-model");

const byId = <Row extends { readonly id: string }>(rows: readonly Row[]): readonly Row[] =>
  rows.toSorted((left, right) => left.id.localeCompare(right.id));

const isDeleted = (entry: SnapshotEntry): boolean => entry["deleted"] === true;

/**
 * Runs `schedule` against the real rebuild, built as `design` says, and reports which of the
 * model's invariants it broke: `CopyEqualsLive` once all is delivered, and `SnapshotIsACut` for
 * each snapshot the rebuild was given.
 */
export const replayRebuild = async (schedule: Schedule, design: Design): Promise<Replayed> => {
  const clock = createManualClock(TimestampSchema.parse("2026-11-27T12:00:00.000Z"));
  const publisher = createProbePublisher();
  const inbox = createMemoryInbox([probeProjection]);
  const handle = createHandle({
    inbox,
    projections: [probeProjection],
    reads: readsOf([probeProjection]),
    clock,
    ids: createIds(clock, systemRandomBytes),
  });
  const sent = new Set<number>();
  const pruned = new Set<number>();
  const queue = new Set<number>();
  const broken = new Set<Invariant>();
  let written = 0;
  let lost = 0;
  let gapAt = 0;
  let snapshotsRead = 0;

  const writeNext = (): void => {
    if (written >= eventCount) {
      return;
    }
    written += 1;
    if (written === 3) {
      publisher.remove(1);
    } else {
      publisher.change(written === 4 ? 2 : 1);
    }
  };

  const live = async (step: Step): Promise<void> => {
    if (step.kind === "write") {
      writeNext();
    } else if (step.kind === "send") {
      if (step.pos <= written && !sent.has(step.pos) && !pruned.has(step.pos)) {
        sent.add(step.pos);
        queue.add(step.pos);
      }
    } else if (step.kind === "prune") {
      if (step.pos <= written && sent.has(step.pos) && !pruned.has(step.pos)) {
        pruned.add(step.pos);
        publisher.pruneRow(step.pos);
      }
    } else {
      const event = publisher.everything()[step.pos - 1];
      if (event !== undefined && queue.has(step.pos)) {
        await handle(event);
        if (step.lose && lost < maxFaults) {
          lost += 1;
        } else {
          queue.delete(step.pos);
        }
      }
    }
  };

  const gap = async (): Promise<void> => {
    const steps = schedule.gaps[gapAt] ?? [];
    gapAt += 1;
    await inOrder(steps, live);
  };

  const listed = (entries: readonly SnapshotEntry[]): readonly SnapshotEntry[] =>
    design.snapshot === "live-only" ? entries.filter((entry) => !isDeleted(entry)) : entries;

  const snapshot: SnapshotReader = {
    read: async (): Promise<Snapshot> => {
      await gap();
      const lag = schedule.lags[snapshotsRead] ?? 0;
      snapshotsRead += 1;
      const rows = publisher.snapshotAt(Math.max(0, publisher.head() - lag));
      await gap();
      const read: Snapshot = {
        asOfPos: design.asOf === "after" ? publisher.head() : rows.asOfPos,
        entries: listed(rows.entries),
      };
      if (
        !isDeepStrictEqual(
          byId(read.entries),
          byId(listed(publisher.snapshotAt(read.asOfPos).entries)),
        )
      ) {
        broken.add("SnapshotIsACut");
      }
      return read;
    },
  };

  const projectionTables = [probeProjection.table];
  const rebuildInbox: RebuildInbox = {
    apply: (claim, row) => inbox.apply(claim, row),
    wipe: async (source, tables) => {
      if (design.wipe === "keep-inbox") {
        await inbox.wipe(nobody, tables);
      } else if (design.wipe === "split") {
        await inbox.wipe(source, []);
        await gap();
        await inbox.wipe(nobody, tables);
      } else {
        await inbox.wipe(source, tables);
      }
      await gap();
    },
    load: async (writes) => {
      if (design.load === "blind") {
        await inbox.wipe(nobody, projectionTables);
      }
      await inbox.load(writes);
    },
  };

  const rebuild = createRebuild({
    source: "alpha",
    targets: [{ projection: probeProjection, snapshot }],
    inbox: rebuildInbox,
    feed: {
      read: async (after) => {
        await gap();
        return design.gone === "told" ? publisher.feed.read(after) : publisher.silent.read(after);
      },
    },
    handle: async (body) => {
      const outcome = await handle(body);
      await gap();
      return outcome;
    },
    snapshots: 12,
  });

  await inOrder(schedule.before, live);
  const rebuilt = schedule.rebuild ? await rebuild(log) : undefined;

  const positions = Array.from({ length: eventCount }, (_, index) => first + index);
  await inOrder(positions, () => live({ kind: "write" }));
  await inOrder(positions, (pos) => live({ kind: "send", pos }));
  await inOrder(positions, (pos) => live({ kind: "receive", pos, lose: false }));
  if (queue.size > 0 || positions.some((pos) => !(sent.has(pos) || pruned.has(pos)))) {
    throw new Error("The replay did not reach the quiet state of the model.");
  }

  const copy = byId(inbox.rows(probeProjection.table));
  const held = byId(publisher.held());
  if (!isDeepStrictEqual(copy, held)) {
    broken.add("CopyEqualsLive");
  }
  return { broken: [...broken], copy, held, rebuilt };
};

const write: Step = { kind: "write" };
const send = (pos: number): Step => ({ kind: "send", pos });
const receive = (pos: number): Step => ({ kind: "receive", pos, lose: false });
const prune = (pos: number): Step => ({ kind: "prune", pos });
const upTo = (count: number): readonly number[] =>
  Array.from({ length: count }, (_, index) => first + index);

const writes = (count: number): readonly Step[] => upTo(count).map(() => write);
const sends = (count: number): readonly Step[] => upTo(count).map((pos) => send(pos));
const receives = (count: number): readonly Step[] => upTo(count).map((pos) => receive(pos));

/** Written, sent and received, all of the first `count` events. */
const delivered = (count: number): readonly Step[] => [
  ...writes(count),
  ...sends(count),
  ...receives(count),
];

const beforeRebuild = (
  count: number,
  doomed: readonly number[],
  more: readonly Step[],
): readonly Step[] => [...delivered(count), ...doomed.map((pos) => prune(pos)), ...more];

const positions = integer({ min: first, max: eventCount });

const steps: Arbitrary<Step> = oneof(
  { weight: 3, arbitrary: constant<Step>({ kind: "write" }) },
  { weight: 3, arbitrary: positions.map((pos): Step => ({ kind: "send", pos })) },
  { weight: 2, arbitrary: positions.map((pos): Step => ({ kind: "prune", pos })) },
  {
    weight: 3,
    arbitrary: tuple(positions, boolean()).map(
      ([pos, lose]): Step => ({ kind: "receive", pos, lose }),
    ),
  },
);

/**
 * The steps before the rebuild: any steps at all, or a publisher whose first events were delivered
 * and then pruned, which is how a feed ends up below what a subscriber asks for.
 */
const befores: Arbitrary<readonly Step[]> = oneof(
  array(steps, { maxLength: 16 }),
  tuple(
    integer({ min: 0, max: eventCount }),
    array(positions, { maxLength: eventCount }),
    array(steps, { maxLength: 4 }),
  ).map(([count, doomed, more]) => beforeRebuild(count, doomed, more)),
);

/** Every shape of run: steps before, a rebuild or none, steps at the places it stops, and a replica behind or not. */
const schedules: Arbitrary<Schedule> = record({
  before: befores,
  rebuild: constantFrom(true, true, true, false),
  gaps: array(array(steps, { maxLength: 3 }), { maxLength: 14 }),
  lags: array(integer({ min: 0, max: eventCount }), { maxLength: 4 }),
});

const allInvariants: readonly Invariant[] = ["CopyEqualsLive", "SnapshotIsACut"];

/** The property that a design keeps `invariants` over every schedule. */
export const keepsTheModel = (design: Design, invariants: readonly Invariant[] = allInvariants) =>
  asyncProperty(schedules, async (schedule) => {
    const { broken } = await replayRebuild(schedule, design);
    expect(broken.filter((invariant) => invariants.includes(invariant))).toEqual([]);
  });

/** A rejected design, the run in which it ends unequal to the publisher, and what it breaks. */
export type Variant = readonly [
  label: string,
  design: Design,
  schedule: Schedule,
  expected: readonly Invariant[],
];

/** The rejected designs of `formal/Rebuild.tla` that have a port in the code, each with a run the model finds. */
export const variants: readonly Variant[] = [
  [
    "a wipe that keeps the inbox rows",
    { ...correct, wipe: "keep-inbox" },
    { before: delivered(4), rebuild: true, gaps: [], lags: [4] },
    ["CopyEqualsLive"],
  ],
  [
    "a wipe in two steps",
    { ...correct, wipe: "split" },
    {
      before: [...writes(4), ...sends(4), ...receives(3)],
      rebuild: true,
      gaps: [[receive(4)]],
      lags: [4],
    },
    ["CopyEqualsLive"],
  ],
  [
    "a load that writes whatever the row holds",
    { ...correct, load: "blind" },
    {
      before: [...writes(4), ...sends(4)],
      rebuild: true,
      gaps: [[receive(4)]],
      lags: [1],
    },
    ["CopyEqualsLive"],
  ],
  [
    "a snapshot that leaves out the deleted",
    { ...correct, snapshot: "live-only" },
    { before: delivered(4), rebuild: true, gaps: [], lags: [] },
    ["CopyEqualsLive"],
  ],
  [
    "a feed that stays silent below the pruned position",
    { ...correct, gone: "silent" },
    {
      before: [...delivered(4), prune(1), prune(2), prune(3)],
      rebuild: true,
      gaps: [],
      lags: [3],
    },
    ["CopyEqualsLive"],
  ],
  [
    "a position read after the rows",
    { ...correct, asOf: "after" },
    { before: delivered(4), rebuild: true, gaps: [], lags: [1] },
    ["CopyEqualsLive", "SnapshotIsACut"],
  ],
];

/** Runs of the model that end where it says, for the real code to reach. */
export const reached = [
  {
    label: "a copy that is never rebuilt gets every event, out of order and one of them twice",
    schedule: {
      before: [
        ...writes(4),
        ...sends(4),
        receive(3),
        receive(1),
        { kind: "receive", pos: 4, lose: true },
        receive(2),
      ],
      rebuild: false,
      gaps: [],
      lags: [],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.rebuilt).toBeUndefined();
      expect(replayed.copy).toHaveLength(2);
    },
  },
  {
    label: "a rebuild runs while live delivery goes on in every gap, and the copy ends equal",
    schedule: {
      before: [write, write, send(1), send(2), receive(1)],
      rebuild: true,
      gaps: [
        [write, send(3), receive(2)],
        [write, send(4), receive(3)],
        [receive(4), prune(1)],
        [prune(2)],
        [],
        [],
      ],
      lags: [1],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.rebuilt?.stopped).toEqual({ by: "end" });
    },
  },
  {
    label: "a snapshot that is behind the pruned position is told so and replaced by a newer one",
    schedule: {
      before: [...delivered(4), prune(1), prune(2), prune(3)],
      rebuild: true,
      gaps: [],
      lags: [3],
    } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.rebuilt?.snapshots).toBe(2);
      expect(replayed.rebuilt?.stopped).toEqual({ by: "end" });
      expect(replayed.copy.map((row) => row.deleted)).toEqual([true, false]);
    },
  },
  {
    label: "a snapshot of a deleted subject keeps its tombstone, with its personal fields null",
    schedule: { before: delivered(4), rebuild: true, gaps: [], lags: [] } satisfies Schedule,
    holds: (replayed: Replayed) => {
      expect(replayed.rebuilt?.loaded).toBe(2);
      expect(replayed.copy[0]).toMatchObject({
        deleted: true,
        fields: { name: null, email: null },
      });
    },
  },
];
