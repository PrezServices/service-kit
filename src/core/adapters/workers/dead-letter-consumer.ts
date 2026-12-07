import type { DeadLetters } from "../../events/dead-letters.ts";
import type { Clock } from "../../jobs/clock.ts";
import { readEnvelope } from "../../schemas/stored-event.ts";
import { reasonOfFailure } from "../../shared/failure.ts";
import { errorFields, type Fields, type Level, type Logger } from "../../shared/log/log.ts";
import { ack, inTurn, type QueueBatch, type QueueMessage, retryAfter } from "./queue.ts";

/**
 * What became of one message of the dead letter queue.
 *
 * - `recorded`: the event was not recorded before, and it is now.
 * - `known`: the event was recorded before, which is a message the queue delivered twice.
 * - `unreadable`: the body is not an event, so there is no event id to record.
 * - `failed`: the store could not take the record.
 */
type Recording = "recorded" | "known" | "unreadable" | "failed";

interface Settling {
  readonly level: Level;
  readonly line: string;
  readonly settle: (message: QueueMessage) => void;
}

/**
 * What the consumer does for each recording. Every message is acknowledged but one that could not be
 * stored: that one is retried, on the dead letter queue itself, which delivers it a few more times
 * and then lets it go, so the `failed` lines are the trace of a letter that never got recorded. An
 * unreadable body can only be logged, with the id of the message, because it holds no event id to
 * name. No row of this table sends anything to the main queue.
 */
const settlings: Readonly<Record<Recording, Settling>> = {
  recorded: { level: "warn", line: "event dead-lettered, recorded", settle: ack },
  known: { level: "info", line: "dead letter already recorded, acknowledged", settle: ack },
  unreadable: { level: "error", line: "dead letter is not an event, acknowledged", settle: ack },
  failed: { level: "error", line: "dead letter not recorded, will be retried", settle: retryAfter },
};

export interface DeadLetterConsumerDeps {
  readonly deadLetters: DeadLetters;
  readonly clock: Clock;
  /** A logger for one message, which it names by the message's id. */
  readonly logger: (messageId: string) => Logger;
}

/**
 * The subscriber's consumer of its own dead letter queue. It records the event of each message, its
 * id and when it was recorded, so ops can see what the queue gave up on, and acknowledges the
 * message. It holds no producer and no binding of the main queue, so it cannot put a message back:
 * re-sending a dead letter is the subscriber's own redrive.
 *
 * Like the main consumer it takes the messages of a batch one at a time and settles each on its own.
 * What it logs names the event and its source and type, which are not personal data, and never the
 * event's `data`.
 */
export const createDeadLetterConsumer = ({
  deadLetters,
  clock,
  logger,
}: DeadLetterConsumerDeps) => {
  const record = async (
    message: QueueMessage,
  ): Promise<{ readonly recording: Recording; readonly fields: Fields }> => {
    const envelope = readEnvelope(message.body);
    if (!envelope.ok) {
      return { recording: "unreadable", fields: { reason: envelope.error.join(", ") } };
    }
    const { source, id, type } = envelope.value;
    const fields = { source, eventId: id, type };
    try {
      const recording = await deadLetters.record({
        source,
        eventId: id,
        recordedAt: clock.now(),
      });
      return { recording, fields };
    } catch (error) {
      return { recording: "failed", fields: { ...fields, reason: reasonOfFailure(error) } };
    }
  };
  const settle = async (message: QueueMessage): Promise<void> => {
    const log = logger(message.id);
    const { recording, fields } = await record(message);
    const settling = settlings[recording];
    log[settling.level](settling.line, { attempts: message.attempts, ...fields });
    try {
      settling.settle(message);
    } catch (error) {
      log.error("message not settled, the queue will deliver it again", errorFields(error));
    }
  };
  return async (batch: QueueBatch): Promise<void> => {
    await inTurn(batch.messages, settle);
  };
};
