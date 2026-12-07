import { z } from "zod";
import type { StoredEvent } from "../events/outbox.ts";
import { fail, ok, type Result } from "../shared/result.ts";
import { TimestampSchema, UlidSchema } from "./brands.ts";

export const StoredEventSchema = z.object({
  pos: z.int().min(1),
  source: z.string().min(1),
  id: UlidSchema,
  type: z.string().min(1),
  version: z.int().min(1),
  occurredAt: TimestampSchema,
  subject: z.object({ type: z.string().min(1), id: UlidSchema, seq: z.int().min(1) }),
  data: z.json(),
});

/** An adapter reads a row through this, so a row that is not a `StoredEvent` throws where it is read. */
export const parseStoredEvent = (row: unknown): StoredEvent => StoredEventSchema.parse(row);

/**
 * The event a message body is, or what is wrong with it. Each problem names a field and the rule
 * it broke and never the value it held, so a log line made of them holds no personal data.
 */
export const readEnvelope = (body: unknown): Result<StoredEvent, readonly string[]> => {
  const parsed = StoredEventSchema.safeParse(body);
  return parsed.success
    ? ok(parsed.data)
    : fail(
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.code}`),
      );
};
