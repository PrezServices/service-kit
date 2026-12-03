import { z } from "zod";

/** What `GET /health` answers, and what the built-worker smoke holds the answer to. */
export const Health = z.object({ status: z.literal("ok"), version: z.string() });
