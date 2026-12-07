import type { Publisher, Subscription } from "../../events/delivery.ts";

/**
 * The part of a queue producer binding (`queues.producers` in `wrangler.jsonc`) the adapter uses.
 * The adapter sends the envelope as JSON, so a consumer that is not a Worker can read it.
 */
export interface QueueBinding {
  send(message: unknown, options: { readonly contentType: "json" }): Promise<void>;
}

/**
 * Sends each event to the queue its subscriber owns. `queues` holds the producer bindings by name,
 * and a subscription's `binding` says which one is its. A subscriber with no binding is a bug of
 * the config, so the publish throws and the delivery stays pending until the config is fixed.
 */
export const createQueuePublisher = (
  subscriptions: readonly Subscription[],
  queues: Readonly<Record<string, QueueBinding>>,
): Publisher => ({
  publish: async (event, subscriber) => {
    const binding = subscriptions.find((entry) => entry.subscriber === subscriber)?.binding;
    const queue = binding === undefined ? undefined : queues[binding];
    if (queue === undefined) {
      throw new Error(`Subscriber ${subscriber} has no queue binding.`);
    }
    await queue.send(event, { contentType: "json" });
  },
});
