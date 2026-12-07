import { z } from "zod";
import type { Snapshot, SnapshotEntry } from "../events/snapshot.ts";
import { fail, ok, type Result } from "../shared/result.ts";
import { UlidSchema } from "./brands.ts";
import { FeedHeadSchema } from "./feed-head.ts";

const HeadSchema = z.looseObject({ asOfPos: FeedHeadSchema });

/** An entry is read for its subject and its `seq` and handed on whole: the projection reads its columns. */
const EntrySchema = z.looseObject({ id: UlidSchema, seq: z.int().min(1) });

const problems = (error: z.ZodError, prefix: string): readonly string[] =>
  error.issues.map(
    (issue) =>
      `${[prefix, ...issue.path].filter((part) => part !== "").join(".") || "(body)"}: ${issue.code}`,
  );

/**
 * A snapshot as a subscriber reads it: the body of a snapshot route, which holds `asOfPos` and the
 * subjects under `key`. It checks only what the rebuild needs, and each problem names a field and
 * the rule it broke and never the value it held.
 */
export const readSnapshot = (body: unknown, key: string): Result<Snapshot, readonly string[]> => {
  const head = HeadSchema.safeParse(body);
  if (!head.success) {
    return fail(problems(head.error, ""));
  }
  const entries = z.array(EntrySchema).safeParse(head.data[key]);
  return entries.success
    ? ok({ asOfPos: head.data.asOfPos, entries: entries.data satisfies readonly SnapshotEntry[] })
    : fail(problems(entries.error, key));
};
