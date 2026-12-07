import { type Clock, secondsAfter } from "../jobs/clock.ts";
import { defineJob, type Job } from "../jobs/job.ts";
import type { Timestamp } from "../schemas/brands.ts";
import { errorFields, type Logger } from "../shared/log/log.ts";
import { backoffSeconds } from "./backoff.ts";
import type { DeliveryStore, PendingDelivery, Publisher, Relay, RelaySummary } from "./delivery.ts";

/**
 * The most deliveries one run takes for each subscriber in `subscriptions.json`. A bigger backlog
 * drains over the runs that follow, and a subscriber's backlog never takes a place from another's.
 */
export const relayLimit = 100;

/** Every way one delivery of a run can end, named as the count of the summary that holds it. */
type Outcome = Exclude<keyof RelaySummary, "unreadable" | "unknownSubscriber">;

export interface RelayDeps {
  readonly deliveries: DeliveryStore;
  readonly publisher: Publisher;
  /** The subscribers named in `subscriptions.json`. */
  readonly subscribers: readonly string[];
  readonly clock: Clock;
}

const nothingYet: RelaySummary = {
  sent: 0,
  refused: 0,
  unknownSubscriber: 0,
  unreadable: 0,
  unrecorded: 0,
};

const identity = (owed: PendingDelivery) => ({
  eventId: owed.event.id,
  version: owed.event.version,
  subscriber: owed.subscriber,
});

/**
 * The relay. One run reads the deliveries that are due, up to `relayLimit` for each subscriber that
 * `subscriptions.json` lists, the earliest event first, and gives each to the publisher. A send
 * that returns marks the delivery sent. A send that throws holds it back with a longer wait each
 * time, and the next delivery is tried all the same. A subscriber's deliveries take only its own
 * places in a run, so one that refuses, or that has left, never holds up another.
 *
 * A delivery owed to a subscriber that the file does not list is never sent. It stays pending, and
 * each run logs how many each such subscriber has and counts them as `unknownSubscriber`.
 *
 * A write to the database that fails after a send is logged and counted as `unrecorded`, and the
 * run goes on. The delivery stays pending, so a later run sends it again, which the subscriber's
 * inbox absorbs. Two runs at once may send a delivery twice for the same reason.
 */
export const createRelay = ({ deliveries, publisher, subscribers, clock }: RelayDeps): Relay => {
  const deliver = async (owed: PendingDelivery, now: Timestamp, log: Logger): Promise<Outcome> => {
    try {
      await publisher.publish(owed.event, owed.subscriber);
    } catch (error) {
      log.warn("send refused", {
        ...identity(owed),
        attempts: owed.attempts,
        ...errorFields(error),
      });
      try {
        await deliveries.recordFailure(
          owed.event.id,
          owed.event.version,
          owed.subscriber,
          secondsAfter(now, backoffSeconds(owed.attempts)),
        );
        return "refused";
      } catch (recording) {
        log.error("refusal not recorded", { ...identity(owed), ...errorFields(recording) });
        return "unrecorded";
      }
    }
    try {
      await deliveries.markSent(owed.event.id, owed.event.version, owed.subscriber);
      return "sent";
    } catch (error) {
      log.error("send not recorded, it will be sent again", {
        ...identity(owed),
        ...errorFields(error),
      });
      return "unrecorded";
    }
  };

  return async (log) => {
    const now = clock.now();
    const due = await deliveries.due(now, subscribers, relayLimit);
    for (const row of due.unreadable) {
      log.error("delivery row cannot be read, skipped", { ...row });
    }
    for (const row of due.unlisted) {
      log.warn("deliveries are owed to a subscriber that subscriptions.json does not list", {
        ...row,
      });
    }
    const unknownSubscriber = due.unlisted.reduce((total, row) => total + row.count, 0);
    const summary = await due.pending.reduce(
      async (counted: Promise<RelaySummary>, owed) => {
        const before = await counted;
        const outcome = await deliver(owed, now, log);
        return { ...before, [outcome]: before[outcome] + 1 };
      },
      Promise.resolve<RelaySummary>({
        ...nothingYet,
        unknownSubscriber,
        unreadable: due.unreadable.length,
      }),
    );
    if (due.pending.length + due.unreadable.length + unknownSubscriber > 0) {
      log.info("relay finished", { ...summary });
    }
    return summary;
  };
};

const readMethods: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Whether the relay should run now, after the entry answered `request` with `response`. A request
 * that may have stored an event, which is any that is not a read, and that the service accepted,
 * starts a run, so a subscriber sees the change within seconds and not at the next minute.
 */
export const relaysAfter = (request: Request, response: Response): boolean =>
  response.ok && !readMethods.has(request.method);

/** The cron that fires the relay. `wrangler.jsonc` lists it in `triggers.crons`, and a test holds them equal. */
export const relayCron = "* * * * *";

/** The relay as a job, so the cron trigger backs up the run that follows each write. */
export const createRelayJob = (relay: Relay): Job =>
  defineJob({
    name: "relay-events",
    cron: relayCron,
    run: async (_wired, log) => {
      await relay(log);
    },
  });
