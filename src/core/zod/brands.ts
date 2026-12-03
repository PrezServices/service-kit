import { z } from "zod";

/**
 * A ULID is 48 bits of time, so the first character is 0 to 7. The pattern refuses anything above
 * 7ZZZZZZZZZZZZZZZZZZZZZZZZZ, the largest ULID, which no clock mints and no list hands out.
 */
export const ulidPattern = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

export const UlidSchema = z.string().regex(ulidPattern).brand<"Ulid">();
export type Ulid = z.output<typeof UlidSchema>;

export const TimestampSchema = z.iso.datetime().brand<"Timestamp">();
export type Timestamp = z.output<typeof TimestampSchema>;
