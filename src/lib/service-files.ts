import { join } from "node:path";
import type { Subscription } from "../core/delivery.ts";
import { parseSubscriptions } from "../core/zod/subscriptions.ts";
import { ConfigFileError, readWorkerConfig, type WorkerConfig } from "./worker-ids.ts";

/** The two files a service's subscribers are written in: what it sends to, and who it sends to. */
export interface ServiceFiles {
  readonly config: WorkerConfig;
  readonly subscriptions: readonly Subscription[];
  /** Both files as they are on disk, for a script that writes them. */
  readonly text: { readonly wrangler: string; readonly subscriptions: string };
}

/** What the two files hold, or one sentence for each thing that stops them being read. */
export type Loaded =
  | { readonly ok: true; readonly files: ServiceFiles }
  | { readonly ok: false; readonly problems: readonly string[] };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Reads `wrangler.jsonc` and `subscriptions.json` in `root` through `read`, which throws for a file
 * it cannot read. The scripts that look at a service's queues and bindings start here.
 */
export const readServiceFiles = (root: string, read: (path: string) => string): Loaded => {
  let config: WorkerConfig;
  let wrangler: string;
  try {
    wrangler = read(join(root, "wrangler.jsonc"));
    config = readWorkerConfig(wrangler);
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
  let subscriptions: string;
  try {
    subscriptions = read(join(root, "subscriptions.json"));
    json = JSON.parse(subscriptions) as unknown;
  } catch (error) {
    return { ok: false, problems: [`subscriptions.json could not be read: ${messageOf(error)}`] };
  }
  const parsed = parseSubscriptions(json, config.name);
  return parsed.ok
    ? {
        ok: true,
        files: {
          config,
          subscriptions: parsed.value.subscriptions,
          text: { wrangler, subscriptions },
        },
      }
    : { ok: false, problems: parsed.error };
};
