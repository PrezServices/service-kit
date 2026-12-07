import type { Logger } from "../shared/log/log.ts";
import type { Wired } from "../shared/ports.ts";

/**
 * Work the service does on a schedule. `cron` is one of the expressions `wrangler.jsonc` lists in
 * `triggers.crons`, and a job runs when the trigger that fires is the one it names. `run` is given
 * what a feature is: the wired use cases and the ports, and a logger that tags each line with the id of this run.
 */
export interface Job {
  readonly name: string;
  readonly cron: string;
  readonly run: (wired: Wired, log: Logger) => Promise<void>;
}

/** A use case bound to a schedule. A job module exports its `job`, as a handler module exports its `feature`. */
export const defineJob = (job: Job): Job => job;
