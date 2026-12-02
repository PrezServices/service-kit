import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ConfigFileError, configProblems } from "../lib/worker-ids.ts";

const usage = `Usage: service-kit refuse-unbootstrapped [--root <dir>]

Fails when wrangler.jsonc still holds the template's database id or rate-limit namespace id, or
holds ones that belong to another Worker. The deploy workflow runs it before it builds or publishes
anything. --root is the service's folder, the current one by default.
`;

/**
 * What stops a deploy of the `wrangler.jsonc` in `text`, one sentence each. None when it may go.
 * `check` is what finds the problems, and only a test passes another.
 */
export const refusals = (
  text: string,
  check: (text: string) => string[] = configProblems,
): string[] => {
  try {
    return check(text);
  } catch (error) {
    if (error instanceof ConfigFileError) {
      return [error.message];
    }
    throw error;
  }
};

/** What the command touches outside itself, so a test can stand in for it. */
export interface Io {
  /** The folder the command runs in. */
  readonly cwd: string;
  /** The text of the file at `path`, or an error that says why it cannot be read. */
  readonly read: (path: string) => string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const problemsOf = (root: string, io: Io): string[] => {
  try {
    return refusals(io.read(join(root, "wrangler.jsonc")));
  } catch (error) {
    return [
      `wrangler.jsonc could not be read: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
};

/** Runs the command with `argv` (the arguments after the script's name) and returns its exit code. */
export const main = (argv: readonly string[], io: Io): number => {
  let root = io.cwd;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { root: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
    });
    if (values.help === true) {
      io.stdout(usage);
      return 0;
    }
    root = resolve(values.root ?? root);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const problems = problemsOf(root, io);
  for (const problem of problems) {
    io.stderr(`refuse-unbootstrapped: ${problem}\n`);
  }
  if (problems.length > 0) {
    io.stderr(
      `refuse-unbootstrapped: FAIL (${String(problems.length)} refused). Run make bootstrap, then commit wrangler.jsonc.\n`,
    );
    return 1;
  }
  io.stdout("refuse-unbootstrapped: ok\n");
  return 0;
};

/** `service-kit refuse-unbootstrapped`: the `wrangler.jsonc` of the service at `root`. */
export const run = (argv: readonly string[], root: string): number =>
  main(argv, {
    cwd: root,
    read: (path) => readFileSync(path, "utf8"),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
