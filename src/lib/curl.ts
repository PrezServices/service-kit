import { spawnSync } from "node:child_process";
import type { Ran } from "./wrangler.ts";

/**
 * curl's own binary. `CURL_BIN` names another program to run in its place, which is how a test
 * stands in for the Cloudflare API, as `WRANGLER_BIN` does for Wrangler.
 */
const curlBin = (): string => process.env["CURL_BIN"] ?? "curl";

/**
 * Runs `curl <args>` and returns what it printed. `input` is what curl reads on its standard input,
 * which is where the API token goes so that it is in no argument and no process list.
 */
export const runCurl = (args: readonly string[], input: string): Ran => {
  const run = spawnSync(curlBin(), [...args], { encoding: "utf8", input });
  return {
    status: run.status,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    error: run.error,
  };
};
