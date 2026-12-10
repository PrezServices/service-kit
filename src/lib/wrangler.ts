import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";

/** The database a command runs against: the local one Wrangler keeps under `.wrangler`, or the remote one. */
export interface Target {
  readonly remote: boolean;
  /** Where the local database lives. Wrangler's own folder unless given. Never set with `remote`. */
  readonly persistTo: string | undefined;
}

export interface Parsed {
  readonly target: Target;
  readonly positionals: readonly string[];
  /** The value of each extra option the command asked for and the line gave. */
  readonly options: Readonly<Record<string, string>>;
}

/**
 * Reads `--remote` and `--persist-to <folder>` out of `args`, and the options named in `extra`, each
 * of which takes a value. A script runs against the local database unless it is passed `--remote`,
 * so a command typed without thinking cannot reach the remote one. Any other option is an error.
 */
export const parseTarget = (args: readonly string[], extra: readonly string[] = []): Parsed => {
  const options: ParseArgsOptionsConfig = {
    remote: { type: "boolean" },
    "persist-to": { type: "string" },
    ...Object.fromEntries(extra.map((name) => [name, { type: "string" }])),
  };
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options });
  const remote = values["remote"] === true;
  const persistTo = textOf(values["persist-to"]);
  if (remote && persistTo !== undefined) {
    throw new Error("--persist-to names a local database folder, so it cannot go with --remote.");
  }
  return {
    target: { remote, persistTo: persistTo === undefined ? undefined : resolve(persistTo) },
    positionals,
    options: Object.fromEntries(
      extra.flatMap((name) => {
        const value = textOf(values[name]);
        return value === undefined ? [] : [[name, value]];
      }),
    ),
  };
};

/** `value` when it is text. An option declared as a string is text or missing, never anything else. */
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** The flags that point `wrangler d1` at `target`. */
export const targetFlags = (target: Target): string[] => [
  target.remote ? "--remote" : "--local",
  ...(target.persistTo === undefined ? [] : ["--persist-to", target.persistTo]),
];

export interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when Wrangler could not be started at all. */
  readonly error: Error | undefined;
}

/**
 * Wrangler's own binary, the one the service at `root` installs, run in the service's folder where
 * `wrangler.jsonc` is. `WRANGLER_BIN` names another program to run in its place, which is how a
 * test stands in for Wrangler.
 */
const wranglerBin = (root: string): string =>
  process.env["WRANGLER_BIN"] ?? join(root, "node_modules", ".bin", "wrangler");

/**
 * Runs `wrangler <args>` in the service at `root`. With `capture` its output is returned, otherwise it goes to the terminal.
 * `input` is what a captured run feeds to Wrangler's standard input, for a value that must not be
 * an argument or sit in a file. Without it Wrangler's standard input is empty, so it cannot wait
 * for a prompt.
 */
export const runWrangler = (
  root: string,
  args: readonly string[],
  capture: boolean,
  input?: string,
): Ran => {
  const run = spawnSync(wranglerBin(root), [...args], {
    cwd: root,
    encoding: "utf8",
    stdio: capture ? [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] : "inherit",
    input,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  return {
    status: run.status,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    error: run.error,
  };
};

/** What a command runs Wrangler with: the arguments, whether to capture its output, and its input. */
export type Runner = (args: readonly string[], capture: boolean, input?: string) => Ran;

/** `runWrangler` fixed to the service at `root`. */
export const wranglerIn =
  (root: string): Runner =>
  (args, capture, input) =>
    runWrangler(root, args, capture, input);
