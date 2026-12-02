import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import {
  placeholderDatabaseId,
  placeholderNamespaceId,
  readWorkerConfig,
  requireDatabase,
} from "../../src/lib/worker-ids.ts";

/** The Worker name the fixture service has, and the one the bootstrap tests say. */
const fixtureName = "example-service";

const set = (text: string, path: readonly (string | number)[], value: string): string =>
  applyEdits(text, modify(text, [...path], value, {}));

/**
 * `text` as the template ships it: the Worker named `example-service`, the D1 database named the
 * same with the database_id placeholder, and each rate limiter holding the namespace_id placeholder.
 * Those are the only values `make bootstrap` and a rename change, so every other byte is `text`'s.
 */
export const unbootstrapped = (text: string): string => {
  const config = readWorkerConfig(text);
  const database = requireDatabase(config);
  const at = ["d1_databases", database.index] as const;
  const named = set(set(text, ["name"], fixtureName), [...at, "database_name"], fixtureName);
  return config.limiters.reduce(
    (current, limiter) =>
      set(current, ["ratelimits", limiter.index, "namespace_id"], placeholderNamespaceId),
    set(named, [...at, "database_id"], placeholderDatabaseId),
  );
};

/**
 * The repo's own `wrangler.jsonc` with the values that bootstrap and a rename change put back to the
 * template's. A test that needs a service nobody has bootstrapped reads this, not the file itself:
 * the template commits its bootstrapped file for its own deploy, and a service renames its Worker,
 * and both leave the committed file holding other values. Every other field is the committed
 * file's, so this cannot drift from it.
 */
export const fixtureConfig = unbootstrapped(
  readFileSync(join(import.meta.dirname, "..", "fixtures", "service", "wrangler.jsonc"), "utf8"),
);
