import { isD1Timeout } from "../adapters/d1/timeout.ts";
import { errorFields, type Logger } from "../shared/log/log.ts";
import type { Wired } from "../shared/ports.ts";
import type { Job } from "./job.ts";

export interface ScheduledDeps {
  readonly jobs: readonly Job[];
  readonly wired: Wired;
  /** Tags each line with the id of this run. */
  readonly log: Logger;
  /**
   * Runs one job's work and answers what it answers, so the job gets what a scope holds of its
   * own, such as a database connection. Each due job runs in its own call, started with the others.
   * With none, a job runs as it is.
   */
  readonly scoped?: <T>(work: () => Promise<T>) => Promise<T>;
}

/**
 * Runs every job whose cron is the one that fired, all at once, and waits for all of them. A job
 * that throws, or that fails before its first await, is logged and does not stop the others. A job
 * that failed on a D1 timeout is logged by name alone, because the error of the query layer holds the
 * statement and the values bound to it.
 */
export const runDueJobs = async (
  { jobs, wired, log, scoped = (work) => work() }: ScheduledDeps,
  cron: string,
): Promise<void> => {
  const due = jobs.filter((job) => job.cron === cron);
  const outcomes = await Promise.allSettled(
    due.map((job) =>
      scoped(async () => {
        log.info("job started", { job: job.name, cron });
        await job.run(wired, log);
        log.info("job finished", { job: job.name });
      }),
    ),
  );
  outcomes.forEach((outcome, index) => {
    if (outcome.status !== "rejected") {
      return;
    }
    const job = due[index]?.name;
    if (isD1Timeout(outcome.reason)) {
      log.error("d1 timed out", { job });
    } else {
      log.error("job failed", { job, ...errorFields(outcome.reason) });
    }
  });
};
