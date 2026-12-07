import type { Handle, Outcome } from "../../http/handle.ts";
import { errorFields, type Level, type Logger } from "../../shared/log/log.ts";
import { ack, inTurn, type QueueBatch, type QueueMessage, retryAfter } from "./queue.ts";

interface Handling {
  /** The level and the words of the log line the outcome gets. */
  readonly level: Level;
  readonly line: string;
  readonly settle: (message: QueueMessage) => void;
}

/**
 * What the adapter does for each outcome, the table of the ticket. Everything is acknowledged but
 * `retryable`, which is what lets the queue count the retries and, after the last, move the message
 * to the dead letter queue. A poison message is acknowledged because it will fail the same way
 * every time, so retrying it only fills the dead letter queue.
 */
const handlings: Readonly<Record<Outcome["kind"], Handling>> = {
  applied: { level: "info", line: "event applied", settle: ack },
  duplicate: { level: "info", line: "event already applied, acknowledged", settle: ack },
  ignored: { level: "warn", line: "message ignored, acknowledged", settle: ack },
  poison: { level: "error", line: "message cannot be applied, acknowledged", settle: ack },
  retryable: { level: "warn", line: "event not stored, will be retried", settle: retryAfter },
};

export interface QueueConsumerDeps {
  readonly handle: Handle;
  /** A logger for one message, which it names by the message's id. */
  readonly logger: (messageId: string) => Logger;
}

/**
 * The queue consumer: today's delivery adapter for `handle`. It takes the messages of a batch one
 * at a time, in order, and settles each on its own, so a message that cannot be stored never holds
 * back the ones after it, and the batch is never acknowledged or retried as a whole.
 *
 * `handle` does not throw to mean retry, so a throw from it is a bug in the subscriber's own code.
 * It is logged and the message is retried, as a store that failed would be. A message that cannot be
 * acknowledged or retried is logged and left to the queue, which delivers it again.
 */
export const createQueueConsumer = ({ handle, logger }: QueueConsumerDeps) => {
  const settle = async (message: QueueMessage): Promise<void> => {
    const log = logger(message.id);
    const outcome = await handle(message.body).catch((error: unknown): Outcome => {
      log.error("handle threw, the message is retried", errorFields(error));
      return { kind: "retryable", reason: "handle threw" };
    });
    const handling = handlings[outcome.kind];
    log[handling.level](handling.line, {
      attempts: message.attempts,
      outcome: outcome.kind,
      ...("reason" in outcome ? { reason: outcome.reason } : {}),
    });
    try {
      handling.settle(message);
    } catch (error) {
      log.error("message not settled, the queue will deliver it again", errorFields(error));
    }
  };
  return async (batch: QueueBatch): Promise<void> => {
    await inTurn(batch.messages, settle);
  };
};
