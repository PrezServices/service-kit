import type { SnapshotReader } from "../../events/snapshot.ts";
import { readSnapshot } from "../../schemas/snapshot.ts";
import type { FeedBinding } from "./feed-reader.ts";

/** Where a publisher serves a snapshot: the route, and the field of its body that lists the subjects. */
export interface SnapshotRoute {
  readonly path: string;
  readonly key: string;
}

/**
 * Reads the snapshot a publisher serves at `route` through `binding`, the service binding its feed
 * is read through. The errors it throws name a status or a field and never a value of the answer,
 * because a log line may hold them.
 */
export const createSnapshotReader = (
  binding: FeedBinding,
  { path, key }: SnapshotRoute,
): SnapshotReader => ({
  read: async () => {
    const response = await binding.fetch(new Request(new URL(path, "https://feed.internal")));
    if (!response.ok) {
      throw new Error(`The snapshot route answered ${response.status}.`);
    }
    const body: unknown = await response.json().catch(() => {
      throw new Error("The snapshot route did not answer JSON.");
    });
    const snapshot = readSnapshot(body, key);
    if (!snapshot.ok) {
      throw new Error(
        `The snapshot is not one the subscriber can read: ${snapshot.error.join(", ")}.`,
      );
    }
    return snapshot.value;
  },
});
