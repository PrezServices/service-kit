import { z } from "zod";
import type { EffectKey, PendingEffect } from "../events/effects.ts";
import { fail, ok, type Result } from "../shared/result.ts";

const JsonText = z
  .string()
  .transform((text, context): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      context.issues.push({ code: "custom", message: "body is not JSON", input: text });
      return z.NEVER;
    }
  })
  .pipe(z.json());

const EffectRowSchema = z.object({
  status: z.literal("pending"),
  attempts: z.int().min(0),
  target: z.string(),
  /** The `body` column: the JSON text of what the target is sent. */
  body: JsonText,
});

/**
 * An effect row, as a store reads it. A row whose status is anything but `pending`, or whose body is
 * not JSON, is not an effect the relay may send: the result says why, in words that name a field and
 * a rule and never the value, so the relay can log it and go on with the rest.
 */
export const readEffect = (key: EffectKey, row: unknown): Result<PendingEffect, string> => {
  const parsed = EffectRowSchema.safeParse(row);
  if (!parsed.success) {
    return fail(
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    );
  }
  const { target, body, attempts } = parsed.data;
  return ok({ key, target, body, attempts });
};
