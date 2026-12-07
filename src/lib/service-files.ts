import { join } from "node:path";
import type { Subscription } from "../core/events/delivery.ts";
import { parseSubscriptions } from "../core/schemas/subscriptions.ts";
import { ConfigFileError, readWorkerConfig, type WorkerConfig } from "./worker-ids.ts";

/** The two files a service's subscribers are written in: what it sends to, and who it sends to. */
interface ServiceFiles {
  readonly config: WorkerConfig;
  readonly subscriptions: readonly Subscription[];
}

/** What the two files hold, or one sentence for each thing that stops them being read. */
export type Loaded =
  | { readonly ok: true; readonly files: ServiceFiles }
  | { readonly ok: false; readonly problems: readonly string[] };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Reads `wrangler.jsonc` and `subscriptions.json` in `root` through `read`, which throws for a file
 * it cannot read. The command that looks at a service's queues starts here.
 */
export const readServiceFiles = (root: string, read: (path: string) => string): Loaded => {
  let config: WorkerConfig;
  try {
    config = readWorkerConfig(read(join(root, "wrangler.jsonc")));
  } catch (error) {
    return {
      ok: false,
      problems: [
        error instanceof ConfigFileError
          ? error.message
          : `wrangler.jsonc could not be read: ${messageOf(error)}`,
      ],
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(read(join(root, "subscriptions.json"))) as unknown;
  } catch (error) {
    return { ok: false, problems: [`subscriptions.json could not be read: ${messageOf(error)}`] };
  }
  const parsed = parseSubscriptions(json, config.name);
  return parsed.ok
    ? { ok: true, files: { config, subscriptions: parsed.value.subscriptions } }
    : { ok: false, problems: parsed.error };
};
