import { z } from "zod";
import type { PendingDelivery } from "../events/delivery.ts";
import { fail, ok, type Result } from "../shared/result.ts";
import { StoredEventSchema } from "./stored-event.ts";

const JsonText = z
  .string()
  .transform((text, context): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      context.issues.push({ code: "custom", message: "data is not JSON", input: text });
      return z.NEVER;
    }
  })
  .pipe(z.json());

const DeliveryRowSchema = z.object({
  status: z.literal("pending"),
  attempts: z.int().min(0),
  subscriber: z.string().min(1),
  /** The event row as the outbox table holds it: `data` is still the JSON text. */
  event: StoredEventSchema.extend({ data: JsonText }),
});

/**
 * A delivery row joined to its event row, as a store reads it. A row whose status is anything but
 * `pending`, whose event is gone, or whose event is not a `StoredEvent` is not a delivery: the
 * result says why, so the relay can log it and go on with the rest. The event is the one of the
 * delivery's own version, because the join is on the `pos` the delivery was made for, which only
 * one row of the outbox has.
 */
export const readDelivery = (row: unknown): Result<PendingDelivery, string> => {
  const parsed = DeliveryRowSchema.safeParse(row);
  if (!parsed.success) {
    return fail(
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    );
  }
  const { event, subscriber, attempts } = parsed.data;
  return ok({ event, subscriber, attempts });
};
