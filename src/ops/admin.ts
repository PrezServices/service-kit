import { z } from "zod";
import type { EffectRedrive } from "../core/events/effects.ts";
import { mintApiKey } from "../core/http/api-keys.ts";
import { systemClock } from "../core/jobs/clock.ts";
import { createIds, systemRandomBytes } from "../core/shared/ids.ts";
import { usages } from "../lib/usage.ts";
import { parseTarget, type Ran, runWrangler, type Target, targetFlags } from "../lib/wrangler.ts";
import {
  insertKeySql,
  keyLine,
  keysOf,
  listKeysSql,
  oneLine,
  redriveEffectsSql,
  revokeKeySql,
  rowsOf,
  sinceOf,
} from "./admin-sql.ts";

/**
 * The operator's tool for the API keys a service's operator routes accept, and for the effects the
 * relay gave up on. It runs SQL through `wrangler d1 execute DB` in the service: against the local
 * database unless passed `--remote`.
 *
 *   service-kit admin keys create <name>   makes a key and prints it once
 *   service-kit admin keys revoke <keyId>  stops a key working
 *   service-kit admin keys list            one line per key, never its secret
 *   service-kit admin redrive-effects      sets dead effects back to pending, so the relay sends
 *                                          them again with the same key; `--effect <name>` limits
 *                                          it to one effect and `--since <date>` to the effects
 *                                          created at that time or later
 *
 * Exit codes: 0 done, 1 it could not be done, 2 the command line was wrong.
 */

const usage = usages.admin.trimEnd();

/** What stops a command: the message to print and the exit code to end with. */
class Stop extends Error {
  public readonly exitCode: number;

  public constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

const WranglerError = z.object({ error: z.object({ text: z.string().min(1) }) });

/** Why Wrangler failed: the error it printed as JSON, or the tail of what it wrote. */
const reasonFor = (run: Ran): string => {
  try {
    const printed = WranglerError.safeParse(JSON.parse(run.stdout));
    if (printed.success) {
      return printed.data.error.text;
    }
  } catch {
    // Not JSON: fall through to the plain output.
  }
  const lines = `${run.stderr}\n${run.stdout}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.slice(-3).join(" ") || `exit status ${String(run.status)}`;
};

/** Runs one statement and returns the rows it answered. Throws a `Stop` when it did not run. */
const execute = (root: string, target: Target, statement: string): readonly unknown[] => {
  const run = runWrangler(
    root,
    ["d1", "execute", "DB", ...targetFlags(target), "--yes", "--json", "--command", statement],
    true,
  );
  if (run.error !== undefined) {
    throw new Stop(`could not start wrangler: ${run.error.message}`, 1);
  }
  if (run.status !== 0) {
    throw new Stop(`wrangler could not run the statement: ${reasonFor(run)}`, 1);
  }
  const result = rowsOf(run.stdout);
  if ("problem" in result) {
    throw new Stop(result.problem, 1);
  }
  return result.rows;
};

const createKey = async (root: string, target: Target, name: string): Promise<string> => {
  const { key, stored } = await mintApiKey(
    {
      ids: createIds(systemClock, systemRandomBytes),
      clock: systemClock,
      randomBytes: systemRandomBytes,
    },
    name,
  );
  // The key is printed only once its row is stored: a key nobody can check is worse than none.
  execute(root, target, insertKeySql(stored));
  return [
    `Created key ${stored.keyId} (${oneLine(name)}).`,
    `Key: ${key}`,
    "Copy it now. It is not shown again.",
  ].join("\n");
};

const revokeKey = (root: string, target: Target, keyId: string): string => {
  const rows = execute(root, target, revokeKeySql(keyId, systemClock.now()));
  if (rows.length === 0) {
    throw new Stop("No active key has that id.", 1);
  }
  return `Revoked ${keyId}.`;
};

const listKeys = (root: string, target: Target): string =>
  keysOf(execute(root, target, listKeysSql))
    .map((key) => keyLine(key))
    .join("\n");

const redriveEffects = (root: string, target: Target, filter: EffectRedrive): string => {
  const rows = execute(root, target, redriveEffectsSql(filter, systemClock.now()));
  return `Set ${rows.length} dead effects back to pending.`;
};

interface Command {
  readonly target: Target;
  readonly words: readonly string[];
  /** What `--effect` and `--since` named. Only `redrive-effects` takes them. */
  readonly filter: EffectRedrive;
}

const parseCommand = (args: readonly string[]): Command => {
  try {
    const { target, positionals, options } = parseTarget(args, ["effect", "since"]);
    const { effect, since } = options;
    if (effect === "") {
      throw new Error("--effect needs the name of an effect.");
    }
    return {
      target,
      words: positionals,
      filter: {
        ...(effect === undefined ? {} : { effect }),
        ...(since === undefined ? {} : { since: sinceOf(since) }),
      },
    };
  } catch (error) {
    throw new Stop(`${error instanceof Error ? error.message : String(error)}\n${usage}`, 2);
  }
};

const badUsage = (): Stop => new Stop(usage, 2);

const dispatch = (root: string, args: readonly string[]): string | Promise<string> => {
  const { target, words, filter } = parseCommand(args);
  const [group, action, value, ...extra] = words;
  if (group === "redrive-effects" && action === undefined) {
    return redriveEffects(root, target, filter);
  }
  if (group !== "keys" || extra.length > 0 || Object.keys(filter).length > 0) {
    throw badUsage();
  }
  if (action === "list" && value === undefined) {
    return listKeys(root, target);
  }
  if (action === "create" && value !== undefined) {
    if (value.trim() === "") {
      throw new Stop(`A key needs a name.\n${usage}`, 2);
    }
    return createKey(root, target, value);
  }
  if (action === "revoke" && value !== undefined) {
    return revokeKey(root, target, value);
  }
  throw badUsage();
};

/** `service-kit admin`: the exit code the tool's header lists, for the service at `root`. */
export const run = async (argv: readonly string[], root: string): Promise<number> => {
  try {
    const output = await dispatch(root, argv);
    if (output !== "") {
      process.stdout.write(`${output}\n`);
    }
    return 0;
  } catch (error) {
    if (error instanceof Stop) {
      process.stderr.write(`${error.message}\n`);
      return error.exitCode;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};
