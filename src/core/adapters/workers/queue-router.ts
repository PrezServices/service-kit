import { isDeadLetterQueue } from "../../events/queue-names.ts";
import type { QueueBatch } from "./queue.ts";

/** What a Worker's `queue()` handler is called with: the messages, and the name of the queue they came from. */
export interface NamedBatch extends QueueBatch {
  readonly queue: string;
}

export interface QueueRouterDeps {
  /** The consumer of `<publisher>-to-<subscriber>`. */
  readonly main: (batch: QueueBatch) => Promise<void>;
  /** The consumer of `<publisher>-to-<subscriber>-dlq`. */
  readonly deadLetter: (batch: QueueBatch) => Promise<void>;
}

/**
 * The `queue()` handler of a subscriber that consumes both of its queues: a batch from a queue
 * whose name ends in `-dlq` goes to the dead letter consumer, and any other batch goes to the main
 * one. A message of the dead letter queue therefore never reaches `handle`, which would apply it a
 * second time, and a message of the main queue is never recorded as a failure.
 */
export const createQueueRouter =
  ({ main, deadLetter }: QueueRouterDeps) =>
  (batch: NamedBatch): Promise<void> =>
    isDeadLetterQueue(batch.queue) ? deadLetter(batch) : main(batch);
