import type { Handle, Outcome } from "../http/handle.ts";
import { reasonOfFailure } from "../shared/failure.ts";
import type { Logger } from "../shared/log/log.ts";

/** One event of the feed as it came: its `pos`, and the rest of the envelope for `handle` to read. */
export interface FeedEvent {
  readonly pos: number;
  readonly [field: string]: unknown;
}

/**
 * What a read of the feed answered. `events` is a page, and an empty one means the reader has
 * reached the end. `pruned` says the feed no longer holds every event above `after`, because it
 * was pruned through `prunedThrough`, so the reader cannot go on from `after` and has to recover
 * through a snapshot.
 */
type FeedRead =
  | { readonly kind: "events"; readonly events: readonly FeedEvent[] }
  | { readonly kind: "pruned"; readonly prunedThrough: number };

/** Reads the publisher's `GET /events`. */
export interface FeedReader {
  /** The events with a `pos` above `after`, in `pos` order. Throws when the feed cannot be read. */
  read(after: number): Promise<FeedRead>;
}

/**
 * The most events one run gives to `handle`. Each costs a subrequest to the database, and a Worker
 * invocation may make 1000 on Workers Paid, so a bigger backlog takes several runs, each resumed
 * from where the one before stopped.
 */
export const backfillBudget = 500;

/**
 * Why a run stopped. `end` is the only one that means the subscriber has caught up. `pruned` says
 * the feed was pruned past `after`, so running again from there reads nothing the subscriber can
 * use: it has to rebuild from a snapshot. The others say to run again from `after`: the inbox
 * absorbs any event given twice, so a run that starts earlier than it must costs time and nothing
 * else.
 */
type Stopped =
  | { readonly by: "end" }
  | { readonly by: "budget" }
  | { readonly by: "retryable"; readonly reason: string }
  | { readonly by: "feed"; readonly reason: string }
  | { readonly by: "pruned"; readonly prunedThrough: number };

export interface BackfillSummary {
  /** How many events ended in each outcome. The event that stopped a run is counted in its own. */
  readonly counts: Readonly<Record<Outcome["kind"], number>>;
  /** The `pos` of the last event that was dealt with. The next run asks the feed for what follows. */
  readonly after: number;
  readonly stopped: Stopped;
}

export type Backfill = (after: number, log: Logger) => Promise<BackfillSummary>;

export interface BackfillDeps {
  readonly feed: FeedReader;
  readonly handle: Handle;
  /** The most events one run gives to `handle`. */
  readonly budget?: number;
}

interface Run {
  readonly counts: BackfillSummary["counts"];
  readonly after: number;
  readonly stop: Stopped | undefined;
}

const nothingYet: BackfillSummary["counts"] = {
  applied: 0,
  duplicate: 0,
  ignored: 0,
  retryable: 0,
  poison: 0,
};

const stoppedAt = (run: Run, stopped: Stopped): BackfillSummary => ({
  counts: run.counts,
  after: run.after,
  stopped,
});

const total = (counts: BackfillSummary["counts"]): number =>
  Object.values(counts).reduce((sum, count) => sum + count, 0);

/**
 * The join backfill: a subscriber that has just been added reads the publisher's whole feed from
 * `after` and gives each event to `handle`, the way a queue message would be. An event it already
 * has is a duplicate, and one that arrives while the queue delivers the same event is too, so the
 * two paths can run together and meet with nothing lost and nothing applied twice.
 *
 * It takes the events one at a time, in `pos` order, and stops at the first one the store would not
 * take, because the ones after it may depend on it and the next run starts from the one before. An
 * event that is ignored or poison is skipped, as it would be from a queue, so it never holds the
 * run up.
 */
export const createBackfill = ({
  feed,
  handle,
  budget = backfillBudget,
}: BackfillDeps): Backfill => {
  const handleEvent = async (run: Run, event: FeedEvent): Promise<Run> => {
    if (run.stop !== undefined) {
      return run;
    }
    if (total(run.counts) >= budget) {
      return { ...run, stop: { by: "budget" } };
    }
    const outcome = await handle(event).catch(
      (error: unknown): Outcome => ({ kind: "retryable", reason: reasonOfFailure(error) }),
    );
    const counts = { ...run.counts, [outcome.kind]: run.counts[outcome.kind] + 1 };
    return outcome.kind === "retryable"
      ? { counts, after: run.after, stop: { by: "retryable", reason: outcome.reason } }
      : { counts, after: event.pos, stop: undefined };
  };

  const readPage = async (run: Run): Promise<BackfillSummary> => {
    if (total(run.counts) >= budget) {
      return stoppedAt(run, { by: "budget" });
    }
    const page = await feed.read(run.after).then(
      (answer): FeedRead | { readonly failed: string } => answer,
      (error: unknown) => ({ failed: reasonOfFailure(error) }),
    );
    if ("failed" in page) {
      return stoppedAt(run, { by: "feed", reason: page.failed });
    }
    if (page.kind === "pruned") {
      return stoppedAt(run, { by: "pruned", prunedThrough: page.prunedThrough });
    }
    if (page.events.length === 0) {
      return stoppedAt(run, { by: "end" });
    }
    const handled = await page.events.reduce(
      async (previous: Promise<Run>, event) => handleEvent(await previous, event),
      Promise.resolve(run),
    );
    if (handled.stop !== undefined) {
      return stoppedAt(handled, handled.stop);
    }
    return handled.after > run.after
      ? readPage(handled)
      : stoppedAt(handled, {
          by: "feed",
          reason: `The feed gave events that are not past pos ${run.after}.`,
        });
  };

  return async (from, log) => {
    const summary = await readPage({ counts: nothingYet, after: from, stop: undefined });
    log.info("backfill stopped", {
      ...summary.counts,
      after: summary.after,
      stopped: summary.stopped,
    });
    return summary;
  };
};
