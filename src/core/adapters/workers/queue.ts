import { backoffSeconds } from "../../events/backoff.ts";

/**
 * The part of a message a queue consumer is handed that the adapters use. `attempts` is 1 on the
 * first delivery. The adapters take this and not the type from `@cloudflare/workers-types`, because
 * that package and `@types/node` cannot share one program.
 */
export interface QueueMessage {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options: { readonly delaySeconds: number }): void;
}

export interface QueueBatch {
  readonly messages: readonly QueueMessage[];
}

export const ack = (message: QueueMessage): void => {
  message.ack();
};

/** How long the queue holds a message back before it delivers it again, after its `attempts`th delivery. */
export const retryAfter = (message: QueueMessage): void => {
  message.retry({ delaySeconds: backoffSeconds(Math.max(message.attempts - 1, 0)) });
};

/**
 * The messages of a batch one at a time, in order, each settled before the next starts. A batch is
 * never settled as a whole, so a message that cannot be stored never holds back the ones after it.
 */
export const inTurn = async (
  messages: readonly QueueMessage[],
  step: (message: QueueMessage) => Promise<void>,
): Promise<void> => {
  await messages.reduce(async (previous: Promise<void>, message) => {
    await previous;
    await step(message);
  }, Promise.resolve());
};
