import { z } from "zod";
import type { FeedEvent } from "../events/backfill.ts";
import { fail, ok, type Result } from "../shared/result.ts";
import { FeedHeadSchema } from "./feed-head.ts";

/**
 * A page of `GET /events` as a subscriber reads it. It checks only what the backfill needs, the
 * `pos` of each event, and hands the event on whole: `handle` reads the envelope, so an event of a
 * shape the subscriber does not know is ignored there and never stops the run. A loose object keeps
 * the fields the subscriber has no use for, and the rest of the page, `nextAfter`, is not read,
 * because the last event's `pos` says the same.
 */
const FeedPageSchema = z.object({
  events: z.array(z.looseObject({ pos: z.int().min(1) })),
});

/**
 * The events of a page, or what is wrong with it. Each problem names a field and the rule it
 * broke and never the value it held.
 */
export const readFeedPage = (body: unknown): Result<readonly FeedEvent[], readonly string[]> => {
  const parsed = FeedPageSchema.safeParse(body);
  return parsed.success
    ? ok(parsed.data.events)
    : fail(
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.code}`),
      );
};

const PrunedFeedSchema = z.object({ prunedThrough: FeedHeadSchema });

/**
 * How far the feed was pruned, from the body of a 410, or what is wrong with the body. Each problem
 * names a field and the rule it broke and never the value it held.
 */
export const readPrunedFeed = (body: unknown): Result<number, readonly string[]> => {
  const parsed = PrunedFeedSchema.safeParse(body);
  return parsed.success
    ? ok(parsed.data.prunedThrough)
    : fail(
        parsed.error.issues.map((issue) => `${String(issue.path[0] ?? "(body)")}: ${issue.code}`),
      );
};
