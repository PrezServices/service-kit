import type { Timestamp, Ulid } from "../schemas/brands.ts";
import type { Logger } from "../shared/log/log.ts";
import type { StoredEvent } from "./outbox.ts";

/**
 * One subscriber of this service's events. The publisher writes a delivery for it for every event
 * whose type is in `types`, one for each version the service serves of that type, and sends it the
 * way `transport` says. `binding` names the producer binding of the subscriber's queue. A
 * subscription names no version: the subscriber says which it reads in its own `reads`, and
 * acknowledges the copies of the other versions without applying them.
 */
export interface Subscription {
  readonly subscriber: string;
  readonly types: readonly string[];
  /** `queue` is the only transport that is built. `config.ts` refuses any other value. */
  readonly transport: "queue";
  readonly binding: string;
}

/** An event still owed to one subscriber. `attempts` is how many sends of it have thrown. */
export interface PendingDelivery {
  readonly event: StoredEvent;
  readonly subscriber: string;
  readonly attempts: number;
}

/** A delivery row the store could not read, for the relay to log and skip. */
export interface UnreadableDelivery {
  readonly eventId: string;
  readonly version: number;
  readonly subscriber: string;
  /** Why the row is not a delivery, for the log. */
  readonly problem: string;
}

/** The deliveries still owed to a subscriber that `subscriptions.json` does not list. */
interface UnlistedDeliveries {
  readonly subscriber: string;
  /** How many of its deliveries are not sent, due or not. */
  readonly count: number;
}

/** What one read of the due deliveries found. */
export interface DueDeliveries {
  readonly pending: readonly PendingDelivery[];
  readonly unreadable: readonly UnreadableDelivery[];
  /** What is owed to subscribers that are not in the list, one entry each in name order. It stays pending. */
  readonly unlisted: readonly UnlistedDeliveries[];
}

/**
 * The deliveries the outbox write created. `pending` and `sent` are the only statuses. A delivery
 * is sent once the subscriber's queue accepted the message, and nothing follows it from there.
 */
export interface DeliveryStore {
  /**
   * For each of `subscribers`, up to `perSubscriber` deliveries that are not sent and whose
   * `next_attempt_at` is at or before `now`, the earliest event first, so the deliveries of one
   * subscriber never take a place from another. They come back in the order of their event's
   * `pos`, then by subscriber. A row whose status is neither `pending` nor `sent` comes back as
   * unreadable, and is not part of `pending`. A delivery for a subscriber that is not in
   * `subscribers` takes no place, and is counted in `unlisted`.
   */
  due(
    now: Timestamp,
    subscribers: readonly string[],
    perSubscriber: number,
  ): Promise<DueDeliveries>;
  /**
   * The subscriber's queue accepted the event at `version`. Marking a delivery that is already sent
   * changes nothing, and the delivery of another version of the same event is another delivery.
   */
  markSent(eventId: Ulid, version: number, subscriber: string): Promise<void>;
  /** A send threw. Adds 1 to `attempts` and holds the delivery back until `nextAttemptAt`. */
  recordFailure(
    eventId: Ulid,
    version: number,
    subscriber: string,
    nextAttemptAt: Timestamp,
  ): Promise<void>;
}

/**
 * Carries one event to one subscriber. Today's adapter sends it to the subscriber's queue. A later
 * one will write it to a stream, and may ignore `subscriber`. It throws when the transport refuses
 * the event, and the relay keeps the delivery pending.
 */
export interface Publisher {
  publish(event: StoredEvent, subscriber: string): Promise<void>;
}

/**
 * What one relay run did, one count for each thing a delivery can come to. `unrecorded` is a send
 * or a refusal that the database did not take: the delivery stays as it was and a later run
 * tries it again.
 */
export interface RelaySummary {
  readonly sent: number;
  readonly refused: number;
  readonly unknownSubscriber: number;
  readonly unreadable: number;
  readonly unrecorded: number;
}

/** One relay run, over the deliveries that are due now. `log` tags each line with the id of the run. */
export type Relay = (log: Logger) => Promise<RelaySummary>;
