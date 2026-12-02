import { parseTarget, runWrangler, targetFlags } from "../lib/wrangler.ts";

/**
 * Applies `migrations/d1/` to the D1 database bound as `DB` in the service: the local one unless
 * passed `--remote`.
 * Usage: service-kit migrate [--remote | --persist-to <folder>]
 */

const usage = "service-kit migrate [--remote | --persist-to <folder>]";

const fail = (message: string): number => {
  process.stderr.write(`migrate: ${message}\n`);
  return 1;
};

/** `service-kit migrate`: the exit code of `wrangler d1 migrations apply`, or 1 when it cannot run. */
export const run = (argv: readonly string[], root: string): number => {
  try {
    const { target, positionals } = parseTarget(argv);
    if (positionals.length > 0) {
      return fail(`unexpected argument "${positionals.join(" ")}". Usage: ${usage}`);
    }
    const ran = runWrangler(
      root,
      ["d1", "migrations", "apply", "DB", ...targetFlags(target)],
      false,
    );
    if (ran.error === undefined) {
      return ran.status ?? 1;
    }
    return fail(`could not start wrangler: ${ran.error.message}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};
