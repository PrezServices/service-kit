import type { FeedEvent } from "../../src/core/backfill.ts";
import type { StoredEvent } from "../../src/core/outbox.ts";

/** A copy of a stored event as a backfill reads it off a feed response, which no one else holds. */
export const feedEventOf = (event: StoredEvent): FeedEvent => ({ ...event });
