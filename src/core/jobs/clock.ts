import { type Timestamp, TimestampSchema } from "../schemas/brands.ts";

export interface Clock {
  now(): Timestamp;
}

export const systemClock: Clock = {
  now: () => TimestampSchema.parse(new Date().toISOString()),
};

/** The moment `seconds` after `moment`. */
export const secondsAfter = (moment: Timestamp, seconds: number): Timestamp =>
  TimestampSchema.parse(new Date(Date.parse(moment) + seconds * 1000).toISOString());

/** The moment `seconds` before `moment`. */
export const secondsBefore = (moment: Timestamp, seconds: number): Timestamp =>
  secondsAfter(moment, -seconds);
