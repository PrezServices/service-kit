import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The `service-kit` command, run from source: Node strips the types of `.ts` files outside `node_modules`. */
export const cliMain = join(import.meta.dirname, "..", "..", "src", "cli", "main.ts");

/**
 * The text of a `kit.config.ts` that holds nothing but the three parts a config must have, for a
 * command that reads none of them. A command loads this file and checks only its shape.
 */
export const stubKitConfig = `export const kitConfig = {
  api: {},
  events: {},
  smoke: {},
};
`;

/** Writes the stub `kit.config.ts` into `folder`, which makes it a service root for the command. */
export const writeStubConfig = (folder: string): void => {
  writeFileSync(join(folder, "kit.config.ts"), stubKitConfig);
};

/** A new temp folder that is a service root: it holds a stub `kit.config.ts`. */
export const serviceFolder = (prefix: string): string => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  writeStubConfig(folder);
  return folder;
};

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface RunOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly input?: string;
}

/** Runs `service-kit <command> ...args` as a process in `cwd` and returns what it did. */
export const serviceKit = (
  command: string,
  args: readonly string[],
  { cwd, env, input }: RunOptions,
): Ran => {
  const done = spawnSync(process.execPath, [cliMain, command, ...args], {
    cwd,
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
    ...(input === undefined ? {} : { input }),
  });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
};
