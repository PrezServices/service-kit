import { z } from "zod";

const LineSchema = z.record(z.string(), z.unknown());

/** One log line as an object. A line that is not one JSON object fails the test. */
export const parseLine = (line: string): Record<string, unknown> =>
  LineSchema.parse(JSON.parse(line));
