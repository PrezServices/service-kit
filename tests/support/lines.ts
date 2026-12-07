import type { Level, Sink } from "../../src/core/shared/log/log.ts";
import { parseLine } from "./log.ts";

/** The fields of a logged line, with the ones the tests read named so they are read by a dot. */
interface LoggedFields extends Readonly<Record<string, unknown>> {
  readonly msg?: unknown;
  readonly requestId?: unknown;
  readonly job?: unknown;
  readonly cron?: unknown;
  readonly error?: unknown;
  readonly closed?: unknown;
  readonly skipped?: unknown;
  readonly pruned?: unknown;
  readonly prunedThrough?: unknown;
  readonly source?: unknown;
}

/** A sink that keeps each line a run logs, for a test to read. */
export const collectLines = () => {
  const entries: { level: Level; fields: LoggedFields }[] = [];
  const sink: Sink = (level, line) => {
    entries.push({ level, fields: parseLine(line) });
  };
  return { entries, sink };
};
