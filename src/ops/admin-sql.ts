import { z } from "zod";
import type { EffectRedrive } from "../core/events/effects.ts";
import type { StoredApiKey } from "../core/http/api-keys.ts";
import { type Timestamp, TimestampSchema } from "../core/schemas/brands.ts";

/**
 * The SQL `service-kit admin` sends to `wrangler d1 execute`. A command line carries no bound
 * parameters, so every value goes into the statement as a `literal`, which keeps a key name from
 * being read as SQL and from being changed on the way.
 */

/**
 * `text` as an SQL expression that is exactly that text: `CAST(X'<its UTF-8 bytes in hex>' AS TEXT)`.
 * A quoted literal would not do. `wrangler d1 execute` rewrites the statement as plain text before
 * it runs, removing the first `BEGIN TRANSACTION;` and the first `COMMIT;` wherever they are,
 * string literals included, so a key named `ops BEGIN TRANSACTION; bot` would be stored as
 * `ops  bot`. Hex digits hold nothing for a text rewrite to match, and the CAST makes SQLite store
 * TEXT, not a BLOB. SQLite's text functions stop at a NUL and a lone surrogate has no UTF-8 form,
 * so both throw rather than reach the database changed.
 */
export const literal = (text: string): string => {
  if (text.includes("\0")) {
    throw new RangeError("A NUL character cannot be stored as text.");
  }
  if (/\p{Surrogate}/u.test(text)) {
    throw new RangeError("A lone surrogate cannot be sent as UTF-8.");
  }
  return `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
};

const nullable = (text: string | null): string => (text === null ? "NULL" : literal(text));

export const insertKeySql = (key: StoredApiKey): string =>
  `INSERT INTO api_keys (id, name, secret_hash, created_at, revoked_at) VALUES (${literal(key.keyId)}, ${literal(key.name)}, ${literal(key.secretHash)}, ${literal(key.createdAt)}, ${nullable(key.revokedAt)})`;

/** Revokes the key if it is active, and answers its id only when a row changed. */
export const revokeKeySql = (keyId: string, revokedAt: string): string =>
  `UPDATE api_keys SET revoked_at = ${literal(revokedAt)} WHERE id = ${literal(keyId)} AND revoked_at IS NULL RETURNING id`;

/** Names the columns it reads, so a key's hash is never fetched. */
export const listKeysSql = "SELECT id, name, created_at, revoked_at FROM api_keys ORDER BY id";

/**
 * Sets the dead effects back to pending, with no attempts and due `now`, and answers the event id of
 * each row it changed. `effect` narrows it to the effects of that name and `since` to those created
 * at that time or later, as the store's `redrive` does.
 */
export const redriveEffectsSql = (filter: EffectRedrive, now: Timestamp): string => {
  const where = [
    "status = 'dead'",
    ...(filter.effect === undefined ? [] : [`effect = ${literal(filter.effect)}`]),
    ...(filter.since === undefined ? [] : [`created_at >= ${literal(filter.since)}`]),
  ].join(" AND ");
  return `UPDATE effects SET status = 'pending', attempts = 0, next_attempt_at = ${literal(now)} WHERE ${where} RETURNING event_id`;
};

const SinceSchema = z
  .union([z.iso.date(), z.iso.datetime()])
  .transform((text) => TimestampSchema.parse(new Date(text).toISOString()));

/**
 * The moment `--since` names, as the timestamp the `created_at` column holds: an ISO date is that
 * day from 00:00 UTC, and an ISO date and time is read in UTC. Throws a message fit for the operator
 * when it is neither, so a typo cannot widen a redrive to every dead effect.
 */
export const sinceOf = (text: string): Timestamp => {
  const parsed = SinceSchema.safeParse(text);
  if (!parsed.success) {
    throw new Error(
      "--since must be an ISO date such as 2026-11-27, or a UTC time such as 2026-11-27T12:00:00Z.",
    );
  }
  return parsed.data;
};

const Statement = z.object({ success: z.boolean(), results: z.array(z.unknown()) });

const ListedKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  created_at: z.string(),
  revoked_at: z.string().nullable(),
});

export type ListedKey = z.infer<typeof ListedKeySchema>;

/**
 * The rows of the one statement `wrangler d1 execute --json` ran, or why they could not be read.
 * Wrangler prints an array with one entry per statement.
 */
export const rowsOf = (
  stdout: string,
): { readonly rows: readonly unknown[] } | { readonly problem: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { problem: "wrangler did not print JSON." };
  }
  const statements = z.array(Statement).safeParse(parsed);
  const [only, ...others] = statements.success ? statements.data : [];
  if (only === undefined || others.length > 0) {
    return { problem: "wrangler printed a result this script does not know." };
  }
  return only.success
    ? { rows: only.results }
    : { problem: "wrangler reported a failed statement." };
};

/** The keys a `listKeysSql` result holds. */
export const keysOf = (rows: readonly unknown[]): ListedKey[] =>
  rows.map((row) => ListedKeySchema.parse(row));

/** `text` with each control character written out, so one key is one line whatever its name holds. */
export const oneLine = (text: string): string =>
  text.replaceAll(
    /\p{Cc}/gu,
    (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );

/** The line `keys list` prints for `key`: id, name, created, then revoked or active. */
export const keyLine = (key: ListedKey): string =>
  [
    key.id,
    oneLine(key.name),
    `created ${key.created_at}`,
    key.revoked_at === null ? "active" : `revoked ${key.revoked_at}`,
  ].join("  ");
