import type { WebhookLog } from "../../http/webhooks.ts";
import type { Database } from "./database.ts";
import { webhookLog } from "./schema.ts";

export const createD1WebhookLog = (db: Database): WebhookLog => ({
  record: async (entry) => {
    await db.insert(webhookLog).values({
      id: entry.id,
      source: entry.source,
      receivedAt: entry.receivedAt,
      signatureOk: entry.signatureOk ? 1 : 0,
      body: entry.body,
    });
  },
});
