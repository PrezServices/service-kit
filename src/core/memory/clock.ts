import type { Clock } from "../clock.ts";
import { type Timestamp, TimestampSchema } from "../zod/brands.ts";

export interface ManualClock extends Clock {
  advance(milliseconds: number): void;
}

export const createManualClock = (start: Timestamp): ManualClock => {
  let milliseconds = Date.parse(start);
  return {
    now: () => TimestampSchema.parse(new Date(milliseconds).toISOString()),
    advance: (step) => {
      milliseconds += step;
    },
  };
};
