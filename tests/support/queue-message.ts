import type { QueueMessage } from "../../src/core/workers/queue.ts";

/** How a test's message was settled: acknowledged, or sent back to the queue after a delay. */
export type Settling = "ack" | `retry ${number}`;

export interface TestMessage {
  readonly message: QueueMessage;
  /** What the consumer did with it, in order. A message the consumer settled twice shows both. */
  readonly settled: Settling[];
}

let counter = 0;

/** A queue message with `body`, which records how it was settled. `attempts` is 1 on a first delivery. */
export const queueMessage = (body: unknown, attempts = 1): TestMessage => {
  counter += 1;
  const settled: Settling[] = [];
  return {
    settled,
    message: {
      id: `message-${counter}`,
      body,
      attempts,
      ack: () => {
        settled.push("ack");
      },
      retry: ({ delaySeconds }) => {
        settled.push(`retry ${delaySeconds}`);
      },
    },
  };
};
