import type { Handle } from "../http/handle.ts";
import { reasonOfFailure } from "../shared/failure.ts";
import type { Logger } from "../shared/log/log.ts";
import {
  type BackfillSummary,
  backfillBudget,
  createBackfill,
  type FeedReader,
} from "./backfill.ts";
import type { RebuildInbox } from "./inbox.ts";
import { type Projection, type ProjectionWrite, subjectWrite } from "./projection.ts";
import type { SnapshotReader } from "./snapshot.ts";

/** A projection to rebuild, and the snapshot its publisher serves for the subjects it keeps. */
export interface RebuildTarget {
  readonly projection: Projection;
  readonly snapshot: SnapshotReader;
}

export interface RebuildDeps {
  /** The publisher whose events the targets keep, as the events name it in `source`. */
  readonly source: string;
  /** The projections `source` feeds, each with its snapshot. At least one. */
  readonly targets: readonly [RebuildTarget, ...RebuildTarget[]];
  readonly inbox: RebuildInbox;
  /** The feed the replay reads: the one `handle` is given the events of, from `source`. */
  readonly feed: FeedReader;
  /** The `handle` live delivery calls, so a replayed event is applied as a delivered one is. */
  readonly handle: Handle;
  /** The most events one replay gives to `handle`. */
  readonly budget?: number;
  /** The most snapshots one rebuild takes: the first, and one more each time the feed is pruned past the replay. */
  readonly snapshots?: number;
}

/**
 * Why a rebuild stopped. `end` is the only one that means the copy is whole: it equals what the
 * publisher holds, as far as the feed went. `budget`, `retryable` and `feed` come from the replay and
 * say to run the backfill from `after`, which needs no new wipe. `pruned` says the feed was pruned past
 * the replay each time a snapshot was taken, so the rebuild gave up. `snapshot` and `store` say a
 * snapshot could not be read or the inbox could not take a step, and the copy may be empty or
 * partial: run the rebuild again.
 */
type RebuildStopped =
  | BackfillSummary["stopped"]
  | { readonly by: "snapshot"; readonly reason: string }
  | { readonly by: "store"; readonly reason: string };

interface RebuildSummary {
  /** How many snapshots were taken. */
  readonly snapshots: number;
  /** How many entries were given to the inbox, written or left alone for a newer `seq`. */
  readonly loaded: number;
  /** How many entries no projection could read, so none was written for them. */
  readonly unreadable: number;
  /** The `pos` the last replay began from: the lowest `asOfPos` of the last snapshots. 0 when none was taken. */
  readonly asOfPos: number;
  /** How many replayed events ended in each outcome, over every replay. */
  readonly counts: BackfillSummary["counts"];
  /** The `pos` of the last event that was dealt with. The next backfill asks the feed for what follows. */
  readonly after: number;
  readonly stopped: RebuildStopped;
}

/** What a rebuild has done before it knows why it stopped. */
type Progress = Omit<RebuildSummary, "stopped">;

export type Rebuild = (log: Logger) => Promise<RebuildSummary>;

/** The most snapshots one rebuild takes unless it is told otherwise. */
const rebuildSnapshots = 3;

const nothingYet: BackfillSummary["counts"] = {
  applied: 0,
  duplicate: 0,
  ignored: 0,
  retryable: 0,
  poison: 0,
};

const none: Progress = {
  snapshots: 0,
  loaded: 0,
  unreadable: 0,
  asOfPos: 0,
  counts: nothingYet,
  after: 0,
};

const sumOf = (
  first: BackfillSummary["counts"],
  second: BackfillSummary["counts"],
): BackfillSummary["counts"] => ({
  applied: first.applied + second.applied,
  duplicate: first.duplicate + second.duplicate,
  ignored: first.ignored + second.ignored,
  retryable: first.retryable + second.retryable,
  poison: first.poison + second.poison,
});

const finish = (log: Logger, summary: RebuildSummary): RebuildSummary => {
  log.info("rebuild stopped", {
    snapshots: summary.snapshots,
    loaded: summary.loaded,
    unreadable: summary.unreadable,
    asOfPos: summary.asOfPos,
    ...summary.counts,
    after: summary.after,
    stopped: summary.stopped,
  });
  return summary;
};

/**
 * The rebuild of a subscriber's copy of one source, which takes the copy back to what the publisher
 * holds when it cannot catch up from the feed, because the feed was pruned past it, or because it
 * is wrong:
 *
 * 1. in one step, delete the source's claims and every row of the projections it feeds. A claim
 *    that outlived its row would make the replay of its event a duplicate that writes nothing;
 * 2. read each target's snapshot and load its entries as events are written, so an entry replaces a
 *    row only for a higher `seq`, and a deleted subject's tombstone is one of them;
 * 3. replay the feed from the lowest `asOfPos` of the snapshots through `handle`, page by page, to its
 *    end. An event the snapshot already holds is not written, by the same guard on `seq`;
 * 4. when the feed answers pruned during the replay, take new snapshots and replay again, as many
 *    times as `snapshots` allows. The inbox is not wiped again.
 *
 * Live delivery may run meanwhile: it goes through the same `handle` and the same guard. A rebuild
 * never throws, and a stopped one is run again from step 1 or, when its `stopped` says so, finished
 * by a backfill from `after`.
 */
export const createRebuild = ({
  source,
  targets,
  inbox,
  feed,
  handle,
  budget = backfillBudget,
  snapshots = rebuildSnapshots,
}: RebuildDeps): Rebuild => {
  const backfill = createBackfill({ feed, handle, budget });
  const tables = targets.map(({ projection }) => projection.table);

  const take = async (log: Logger, summary: Progress): Promise<RebuildSummary> => {
    const taken = await Promise.all(
      targets.map(async ({ projection, snapshot }) => ({
        projection,
        read: await snapshot.read(),
      })),
    ).then(
      (read) => ({ read }),
      (error: unknown) => ({ failed: reasonOfFailure(error) }),
    );
    if ("failed" in taken) {
      return finish(log, { ...summary, stopped: { by: "snapshot", reason: taken.failed } });
    }
    const written = taken.read.flatMap(({ projection, read }) =>
      read.entries.map((entry) =>
        subjectWrite(projection, { id: entry.id, seq: entry.seq, data: entry }),
      ),
    );
    const writes = written.filter((write): write is ProjectionWrite => write !== undefined);
    const asOfPos = Math.min(...taken.read.map(({ read }) => read.asOfPos));
    const loaded: Progress = {
      ...summary,
      snapshots: summary.snapshots + 1,
      unreadable: summary.unreadable + written.length - writes.length,
      asOfPos,
      after: asOfPos,
    };
    const stored = await inbox.load(writes).then(
      () => undefined,
      (error: unknown) => reasonOfFailure(error),
    );
    if (stored !== undefined) {
      return finish(log, { ...loaded, stopped: { by: "store", reason: stored } });
    }
    const replay = await backfill(asOfPos, log);
    const replayed: RebuildSummary = {
      ...loaded,
      loaded: loaded.loaded + writes.length,
      counts: sumOf(loaded.counts, replay.counts),
      after: replay.after,
      stopped: replay.stopped,
    };
    return replay.stopped.by === "pruned" && replayed.snapshots < snapshots
      ? take(log, replayed)
      : finish(log, replayed);
  };

  return async (log) => {
    const wiped = await inbox.wipe(source, tables).then(
      () => undefined,
      (error: unknown) => reasonOfFailure(error),
    );
    return wiped === undefined
      ? take(log, none)
      : finish(log, { ...none, stopped: { by: "store", reason: wiped } });
  };
};
