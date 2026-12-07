import type { EventDraft } from "../../src/core/events/outbox.ts";
import {
  type Timestamp,
  TimestampSchema,
  type Ulid,
  UlidSchema,
} from "../../src/core/schemas/brands.ts";

/** The event types the outbox suites store: a thing made, a thing changed, and one nobody here reads. */
export const thingTypes = {
  created: "fixture.thing.created",
  changed: "fixture.thing.changed",
  unrelated: "fixture.invoice.paid",
} as const;

/** The moment the suites' events occurred at unless a test says another. */
export const occurredAt = TimestampSchema.parse("2026-11-27T12:00:00.000Z");

/** The moment of a change that came after the thing was made. */
export const changedAt = TimestampSchema.parse("2026-11-27T12:00:09.000Z");

const ulid = (prefix: string, position: number): Ulid =>
  UlidSchema.parse(`${prefix}${position.toString().padStart(22, "0")}`);

/** The id of the thing numbered `position`. */
const thingId = (position: number): Ulid => ulid("01JZ", position);

let eventCount = 0;

/** An event id no other event of this run has, because the outbox keeps every id unique. */
export const nextEventId = (): Ulid => {
  eventCount += 1;
  return ulid("01JE", eventCount);
};

/** What an event of a thing carries as `data`: the full thing after the change. */
const dataOf = (position: number, seq: number, name: string) => ({
  id: thingId(position),
  seq,
  name,
});

/** An event as a handler builds it, for the thing numbered `position` at its `seq`. */
export const thingEvent = (
  type: string,
  position: number,
  seq: number,
  when: Timestamp = occurredAt,
  options: { readonly id?: Ulid; readonly name?: string } = {},
): EventDraft => ({
  id: options.id ?? nextEventId(),
  type,
  version: 1,
  occurredAt: when,
  subject: { type: "thing", id: thingId(position), seq },
  data: dataOf(position, seq, options.name ?? `Thing ${position}`),
});
