import { type Ulid, UlidSchema } from "../../src/core/schemas/brands.ts";

const padded = (prefix: string, position: number): Ulid =>
  UlidSchema.parse(`${prefix}${position.toString().padStart(26 - prefix.length, "0")}`);

/** The id of event number `position`. */
export const eventIdOf = (position: number): Ulid => padded("01JE", position);

/** The id of the subject event number `position` is about. */
export const subjectIdOf = (position: number): Ulid => padded("01JZ", position);

/** The id of the `count`th handling of an event, which is the attempt that claims it. */
export const attemptIdOf = (count: number): Ulid => padded("01JA", count);
