import type { ReadVersion } from "../http/handle.ts";
import type { Logger } from "../shared/log/log.ts";
import type { Backfill, BackfillSummary } from "./backfill.ts";
import type { ReadVersionRow, ReadVersions } from "./read-versions.ts";

export interface VersionCatchUpSummary {
  /** The reads it caught up, or tried to: those whose saved version was older, or missing. */
  readonly due: readonly ReadVersion[];
  /** The backfill it ran over `due`. Nothing when no read was due, and then the feed was not read. */
  readonly run: BackfillSummary | undefined;
  /**
   * Whether every read is caught up: none was due, or the run reached the end of the feed and the
   * versions are saved. Anything else says to run again, and `run.stopped` says whether from the
   * stored cursor or, for `pruned`, only after a rebuild.
   */
  readonly caughtUp: boolean;
}

export type VersionCatchUp = (log: Logger) => Promise<VersionCatchUpSummary>;

export interface VersionCatchUpDeps {
  readonly source: string;
  /** The versions the subscriber is configured to read now, which `subscriptions.json` lists under `reads`. */
  readonly reads: readonly ReadVersion[];
  readonly store: ReadVersions;
  /** The backfill of the feed at `reads`: it asks the feed for those types and versions and no others. */
  readonly backfillFor: (reads: readonly ReadVersion[]) => Backfill;
}

const isBehind = (read: ReadVersion, row: ReadVersionRow | undefined): boolean =>
  row?.saved === undefined || row.saved < read.version;

/** Where a run for `read` goes on from: the cursor of a stopped run at this version, and else the start. */
const cursorOf = (read: ReadVersion, row: ReadVersionRow | undefined): number =>
  row?.pending?.version === read.version ? row.pending.after : 0;

/**
 * The catch-up after a switch of version. A publisher that serves two versions of a type sends each
 * event twice, and a subscriber applies the copy of the version it reads and acks the other. When
 * the subscriber switches from one version to the next, the copy of the new version may have come
 * before it did and been acked unread, and the copy of the old version comes after and is acked
 * too, so the event is never applied. The catch-up rereads the feed at the version the subscriber
 * now reads and gives each event to `handle`, as the join backfill does, and the inbox keeps an
 * event applied by the queue from being applied twice.
 *
 * Each run looks at the saved version of every read. A read whose version is older than the one
 * configured, or that has no row, is due: a type that has never been caught up counts as a switch,
 * so a subscriber's first run rereads the feed once. When none is due the run does nothing and the
 * feed is not read. Otherwise it runs the backfill over the due reads from their stored cursor,
 * which is the one a stopped run saved at the same version and the start of the feed when there is
 * none, or when the reads disagree.
 *
 * What it saves depends on how the backfill stopped. At `end` it saves the versions and clears the
 * cursor in one step, so a version is never saved before the feed was reread. At `budget`,
 * `retryable` or `feed` it saves the cursor `after` and leaves the version, so the next run goes on
 * from there, and a run that was killed before it saved anything starts from the cursor of the one
 * before. At `pruned` it saves nothing and returns the stop as it is: the feed no longer holds
 * every event, so the caller rebuilds from a snapshot and then saves the versions with
 * `ReadVersions.save`.
 *
 * A run that starts while another runs reads the same feed. The inbox absorbs the events given
 * twice, and a version that is saved twice is saved once, so the two cost time and nothing else.
 */
export const createVersionCatchUp =
  ({ source, reads, store, backfillFor }: VersionCatchUpDeps): VersionCatchUp =>
  async (log) => {
    const rows = new Map(
      (
        await store.rows(
          source,
          reads.map((read) => read.type),
        )
      ).map((row) => [row.type, row]),
    );
    const due = reads.filter((read) => isBehind(read, rows.get(read.type)));
    if (due.length === 0) {
      log.debug("version catch-up not due");
      return { due, run: undefined, caughtUp: true };
    }
    const from = Math.min(...due.map((read) => cursorOf(read, rows.get(read.type))));
    const run = await backfillFor(due)(from, log);
    if (run.stopped.by === "end") {
      await store.save(source, due);
    } else if (run.stopped.by !== "pruned") {
      await store.keep(source, due, run.after);
    }
    log.info("version catch-up stopped", {
      due: due.map((read) => `${read.type}@${read.version}`),
      from,
      after: run.after,
      stopped: run.stopped,
    });
    return { due, run, caughtUp: run.stopped.by === "end" };
  };
