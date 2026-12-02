import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type ConfigFile, missingCredentials, runSteps } from "../lib/bootstrap-steps.ts";
import { generatedSecrets, parseManifest } from "../lib/secrets-manifest.ts";
import { wranglerIn } from "../lib/wrangler.ts";
import { wranglerPort } from "../lib/wrangler-port.ts";

/**
 * Creates what a service needs in its Cloudflare account before its first deploy: the D1 database
 * and its read replication, the rate-limit namespace ids, the queues it consumes, and the generated secrets. Run it again and
 * it changes nothing.
 * Usage: service-kit bootstrap
 * Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.
 */

const usage = `Usage: service-kit bootstrap

Creates the D1 database near Chile (location hint wnam), turns read replication on for it, writes
its id and the rate-limit namespace ids into wrangler.jsonc, creates each queue the Worker consumes and the dead letter queue it names (a message stays in
each for two days, which needs Workers Paid), and sets the generated secrets of secrets.json on the
Worker. Each step is done only if it is missing, so a second run changes nothing. A service that
only publishes consumes no queue, and creates none. Needs CLOUDFLARE_API_TOKEN and
CLOUDFLARE_ACCOUNT_ID.
`;

/** `wrangler.jsonc` on disk. A write goes to a new file first, so a crash cannot leave half of it. */
const wranglerFile = (path: string): ConfigFile => ({
  read: () => readFileSync(path, "utf8"),
  write: (text) => {
    const next = `${path}.bootstrap`;
    writeFileSync(next, text);
    renameSync(next, path);
  },
});

/** The secrets bootstrap sets, read from `secrets.json`, and what is wrong with the file if anything. */
const readGenerated = (
  root: string,
): {
  readonly names: readonly string[];
  readonly problems: readonly string[];
} => {
  let text: string;
  try {
    text = readFileSync(join(root, "secrets.json"), "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { names: [], problems: [`secrets.json could not be read: ${reason}`] };
  }
  const manifest = parseManifest(text);
  return {
    names: generatedSecrets(manifest.rows ?? []).map((row) => row.name),
    problems: manifest.problems,
  };
};

const stop = (message: string): number => {
  process.stderr.write(`${message}\n`);
  return 1;
};

/** `service-kit bootstrap`: 0 when done, 1 when a step stops it, 2 for a wrong command line. */
export const run = (argv: readonly string[], root: string): number => {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { help: { type: "boolean", short: "h" } },
      strict: true,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const missing = missingCredentials(process.env);
  if (missing.length > 0) {
    return stop(`Bootstrap needs ${missing.join(" and ")} in the environment.`);
  }
  const generated = readGenerated(root);
  if (generated.problems.length > 0) {
    return stop(
      [...generated.problems, "Bootstrap needs a valid secrets.json. Run make secrets-check."].join(
        "\n",
      ),
    );
  }
  const stopped = runSteps({
    wrangler: wranglerPort(wranglerIn(root)),
    file: wranglerFile(join(root, "wrangler.jsonc")),
    generated: generated.names,
    generate: () => randomBytes(32).toString("base64url"),
    say: (line) => {
      process.stdout.write(`${line}\n`);
    },
  });
  if (stopped !== undefined) {
    return stop(stopped);
  }
  process.stdout.write("Bootstrap done. Commit wrangler.jsonc.\n");
  return 0;
};
