import type { EventFeed } from "../events/outbox.ts";
import { secondsBefore } from "./clock.ts";
import { defineJob, type Job } from "./job.ts";

/** How long an event stays in the feed once it was delivered, in days. */
export const feedWindowDays = 30;

const secondsPerDay = 86_400;

/** The cron that fires the prune. `wrangler.jsonc` lists it in `triggers.crons`, and a test holds them equal. */
export const pruneCron = "30 5 * * *";

/**
 * The kit's `prune-events` job, for the feed a service publishes. It deletes every event that
 * occurred more than `feedWindowDays` before the run and that every subscriber has been sent, with
 * its deliveries, and records how far the feed was pruned, so `GET /events` can tell a reader that
 * asks for older events to take a snapshot. An event that is still owed to a subscriber is never
 * deleted, however old it is.
 */
export const createPruneEventsJob = (events: EventFeed): Job =>
  defineJob({
    name: "prune-events",
    cron: pruneCron,
    run: async ({ ports: { clock } }, log) => {
      const { pruned, prunedThrough } = await events.prune(
        secondsBefore(clock.now(), feedWindowDays * secondsPerDay),
      );
      log.info("events pruned", { pruned, prunedThrough });
    },
  });
