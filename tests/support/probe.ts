import { z } from "zod";
import type { StoredEvent } from "../../src/core/events/outbox.ts";
import { TimestampSchema, UlidSchema } from "../../src/core/schemas/brands.ts";
import { defineProjection } from "../../src/core/schemas/projection.ts";

/**
 * A projection of the kit's own, for tests of the kit that are not about any context: subjects of
 * type `probe`, with personal fields `name` and `email` and a `score` that a deletion keeps.
 */
export const probeProjection = defineProjection({
  table: "probe",
  subjectType: "probe",
  types: ["probe.created", "probe.changed"],
  columns: ["name", "email", "score"],
  personal: ["name", "email"],
  schema: z.object({
    name: z.string().nullable(),
    email: z.string().nullable(),
    score: z.number(),
  }),
});

export interface ProbeEventOptions {
  /** Which event this is: its id, and the `pos` it has in its publisher's feed. */
  readonly number: number;
  /** Which subject it is about, and the `seq` it carries for that subject. */
  readonly subject: number;
  readonly seq: number;
  readonly source?: string;
  readonly type?: string;
  readonly data?: StoredEvent["data"];
}

const padded = (prefix: string, position: number): string =>
  `${prefix}${position.toString().padStart(26 - prefix.length, "0")}`;

/** An event for the probe projection. Its data is the subject's state at `seq` unless it is given. */
export const probeEvent = ({
  number,
  subject,
  seq,
  source = "alpha",
  type = "probe.changed",
  data = { name: `Name ${seq}`, email: `name${seq}@example.test`, score: seq },
}: ProbeEventOptions): StoredEvent => ({
  pos: number,
  source,
  id: UlidSchema.parse(padded("01JE", number)),
  type,
  version: 1,
  occurredAt: TimestampSchema.parse("2026-11-27T12:00:00.000Z"),
  subject: { type: "probe", id: UlidSchema.parse(padded("01JZ", subject)), seq },
  data,
});
