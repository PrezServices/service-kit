import type { FeedEvent } from "../../src/core/events/backfill.ts";
import type { StoredEvent } from "../../src/core/events/outbox.ts";

/** A copy of a stored event as a backfill reads it off a feed response, which no one else holds. */
export const feedEventOf = (event: StoredEvent): FeedEvent => ({ ...event });
