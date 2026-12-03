import type { D1Constraint } from "./database.ts";

/**
 * The header a caller sends to read what an earlier answer wrote, and that every answer carries back.
 * A request that ran no query carries back the bookmark the caller sent, if it sent a valid one.
 */
export const bookmarkHeader = "X-D1-Bookmark";

const firstPrimary: D1Constraint = "first-primary";
const firstUnconstrained: D1Constraint = "first-unconstrained";

/**
 * How a request's D1 session starts, by method. A read may start on the nearest replica, so it is
 * fast and may be a little behind. Every other method starts on the primary, so a write is never
 * ahead of what it reads. A method that is not listed counts as a write.
 */
const constraints: ReadonlyMap<string, D1Constraint> = new Map([
  ["GET", firstUnconstrained],
  ["HEAD", firstUnconstrained],
]);

/**
 * What a bookmark of D1 looks like: three groups of 8 lower case hex digits and one of 32, joined by
 * dashes, 59 characters in all, as in `00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683`.
 * Nothing else passes, so the shape bounds the length too, and no constraint name can pass for a
 * bookmark.
 */
const bookmarkShape = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/u;

/**
 * The bookmark that `header` holds, or `undefined` for a header that is absent or is not in the form
 * of a bookmark, so a caller cannot make D1 start a session from anything else, such as the name of a
 * constraint. An invalid bookmark is ignored and never refused.
 */
export const parseBookmark = (header: string | null): string | undefined =>
  header !== null && bookmarkShape.test(header) ? header : undefined;

/**
 * Where the reads of a route may be answered. `any` is the default: the method table above decides,
 * so a read may be a little behind. `primary` is a route whose answer must hold every change the
 * service has stored, because a reader goes on from the end of what it reads and takes that end for
 * the head. That is the feed and the snapshot a rebuild replays from: a replay that a replica
 * behind the copy answered would stop short, and the change it lacks would never reach the copy.
 * The `readsPrimary` of a route in `contract/api.ts` says which it is.
 */
export type ReadFrom = "any" | "primary";

/**
 * What the session of a request starts from. A route that reads the primary starts on it, whatever
 * the caller sent, because a bookmark names a point to read from and not the latest one. Any other
 * starts from the bookmark when the caller sent a valid one, so the request sees what that
 * bookmark's answer wrote, and otherwise from the constraint its method gets.
 */
export const sessionStart = (
  method: string,
  bookmark: string | undefined,
  readFrom: ReadFrom,
): string =>
  readFrom === "primary" ? firstPrimary : (bookmark ?? constraints.get(method) ?? firstPrimary);
