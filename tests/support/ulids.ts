import { type Ulid, UlidSchema } from "../../src/core/schemas/brands.ts";

/**
 * A ULID made of `prefix` and `position`, written out in 26 characters. A test names an id by a
 * number, and ids of one prefix sort in the order of their numbers.
 */
export const paddedUlid = (prefix: string, position: number): Ulid =>
  UlidSchema.parse(`${prefix}${position.toString().padStart(26 - prefix.length, "0")}`);
