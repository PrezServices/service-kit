import { z } from "zod";

/** The position the feed has reached: the highest `pos` it numbered, kept or pruned, and 0 when it numbered none. */
export const FeedHeadSchema = z.int().min(0);

/** The row a read of the head returns: one row, with the head in its `pos`. */
export const FeedHeadRowSchema = z.object({ pos: FeedHeadSchema });
