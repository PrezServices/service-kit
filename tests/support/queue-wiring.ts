import type { Subscription } from "../../src/core/delivery.ts";
import { deadLetterSuffix, isDeadLetterQueue, queueNameFor } from "../../src/core/queue-names.ts";
import { consumedQueues, type WorkerConfig } from "../../src/lib/worker-ids.ts";

/**
 * What is wrong with the publisher's side of the queues of `subscriptions`, one sentence each: a
 * subscription whose producer binding the publisher does not declare or points at another queue, a
 * binding that sends to a dead letter queue, and a queue of a subscriber that the publisher
 * consumes, which `bootstrap` would then create. A publisher sends to a queue and owns none.
 */
export const publisherWiringProblems = (
  publisher: WorkerConfig,
  subscriptions: readonly Subscription[],
): string[] => {
  const problems: string[] = [];
  const consumed = consumedQueues(publisher);
  for (const { subscriber, binding } of subscriptions) {
    const queue = queueNameFor(publisher.name, subscriber);
    const producer = publisher.producers.find((candidate) => candidate.binding === binding);
    if (producer === undefined) {
      problems.push(`The publisher declares no producer binding ${binding}, for ${subscriber}.`);
    } else if (producer.queue !== queue) {
      problems.push(
        `The producer binding ${binding} sends to ${producer.queue}, not to ${queue}, the queue of ${subscriber}.`,
      );
    }
    for (const owned of [queue, `${queue}${deadLetterSuffix}`]) {
      if (consumed.includes(owned)) {
        problems.push(
          `The publisher consumes ${owned}, so its bootstrap would create it. ${subscriber} owns that queue.`,
        );
      }
    }
  }
  for (const { binding, queue } of publisher.producers) {
    if (isDeadLetterQueue(queue)) {
      problems.push(`The producer binding ${binding} sends to ${queue}, a dead letter queue.`);
    }
  }
  return problems;
};
