import type { FeedReader } from "../../events/backfill.ts";
import type { ReadVersion } from "../../http/handle.ts";
import { readFeedPage, readPrunedFeed } from "../../schemas/feed-page.ts";

/**
 * The part of a service binding (`services` in `wrangler.jsonc`, with `"entrypoint": "Internal"`)
 * the reader uses. That entry needs no API key, so the reader sends none.
 */
export interface FeedBinding {
  fetch(request: Request): Promise<Response>;
}

const unreadable = (what: string, problems: readonly string[]): Error =>
  new Error(`${what}: ${problems.join(", ")}.`);

/**
 * Reads `GET /events` of the publisher behind `binding`, asking only for `reads`, each as
 * `<type>@<version>`: the feed refuses a type or a version it does not serve, so a subscriber that
 * reads one its publisher lacks fails here, and says which. A 410 is not a failure: it is the answer
 * `pruned`, with how far the feed was pruned. The errors it throws name a status or a field and
 * never a value of the answer, because a log line may hold them.
 */
export const createFeedReader = (
  binding: FeedBinding,
  reads: readonly ReadVersion[],
): FeedReader => ({
  read: async (after) => {
    const url = new URL("https://feed.internal/events");
    url.searchParams.set("after", String(after));
    if (reads.length > 0) {
      url.searchParams.set("types", reads.map((read) => `${read.type}@${read.version}`).join(","));
    }
    const response = await binding.fetch(new Request(url));
    if (!response.ok && response.status !== 410) {
      throw new Error(`The feed answered ${response.status}.`);
    }
    const body: unknown = await response.json().catch(() => {
      throw new Error("The feed did not answer JSON.");
    });
    if (response.status === 410) {
      const pruned = readPrunedFeed(body);
      if (!pruned.ok) {
        throw unreadable(
          "The feed answered 410 with a body the subscriber cannot read",
          pruned.error,
        );
      }
      return { kind: "pruned", prunedThrough: pruned.value };
    }
    const page = readFeedPage(body);
    if (!page.ok) {
      throw unreadable("The feed's page is not one the subscriber can read", page.error);
    }
    return { kind: "events", events: page.value };
  },
});
