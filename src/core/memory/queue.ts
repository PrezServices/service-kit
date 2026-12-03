import type { QueueBinding } from "../workers/queue-publisher.ts";

/** A queue in memory. A test reads what the publisher sent, and makes the next sends throw. */
export interface MemoryQueue extends QueueBinding {
  /** Every message sent and accepted, in the order sent, as the JSON a consumer would read. */
  readonly messages: () => readonly unknown[];
  /** Makes each send from now on throw `error`, until `accept` is called. */
  readonly refuse: (error: Error) => void;
  /** Makes each send from now on succeed. */
  readonly accept: () => void;
}

export const createMemoryQueue = (): MemoryQueue => {
  const sent: unknown[] = [];
  let refusal: Error | undefined;
  return {
    send: (message) => {
      if (refusal !== undefined) {
        return Promise.reject(refusal);
      }
      const copy: unknown = JSON.parse(JSON.stringify(message));
      sent.push(copy);
      return Promise.resolve();
    },
    messages: () => [...sent],
    refuse: (error) => {
      refusal = error;
    },
    accept: () => {
      refusal = undefined;
    },
  };
};
