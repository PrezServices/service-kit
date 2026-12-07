import type { WebhookLog, WebhookLogEntry } from "../../http/webhooks.ts";

export interface MemoryWebhookLog extends WebhookLog {
  /** Every delivery recorded, in the order it arrived. */
  all(): readonly WebhookLogEntry[];
}

/** The log in memory. An id that is already recorded throws, as the primary key of the table does. */
export const createMemoryWebhookLog = (): MemoryWebhookLog => {
  const entries: WebhookLogEntry[] = [];
  return {
    record: (entry) => {
      if (entries.some((existing) => existing.id === entry.id)) {
        return Promise.reject(new Error(`Delivery ${entry.id} is already recorded.`));
      }
      entries.push({ ...entry });
      return Promise.resolve();
    },
    all: () => structuredClone(entries),
  };
};
