/**
 * The queue a subscriber owns for one publisher is `<publisher>-to-<subscriber>`, and the queue that
 * takes its messages after their last retry is that name and this suffix. A Worker that consumes
 * both tells them apart by the name Cloudflare hands its `queue()` handler.
 */
export const deadLetterSuffix = "-dlq";

/** Whether `queue` is the name of a dead letter queue, which is the only thing its suffix says. */
export const isDeadLetterQueue = (queue: string): boolean => queue.endsWith(deadLetterSuffix);

/**
 * The queue a subscriber owns for one publisher: `<publisher>-to-<subscriber>`. The subscriber
 * creates it, consumes it, and tells the publisher its name through the producer binding the
 * publisher's `wrangler.jsonc` holds.
 */
export const queueNameFor = (publisher: string, subscriber: string): string =>
  `${publisher}-to-${subscriber}`;

/**
 * The subscriber that owns `queue` as its queue for `publisher`, which is the inverse of
 * `queueNameFor`. It is `undefined` for a queue that is not named that way and for a dead letter
 * queue, which no subscriber's name can end in (`parseSubscriptions` refuses it).
 */
export const subscriberOfQueue = (publisher: string, queue: string): string | undefined => {
  const prefix = queueNameFor(publisher, "");
  const subscriber = queue.startsWith(prefix) ? queue.slice(prefix.length) : "";
  return subscriber === "" || isDeadLetterQueue(subscriber) ? undefined : subscriber;
};
