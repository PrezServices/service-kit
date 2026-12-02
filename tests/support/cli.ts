import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The `service-kit` command, run from source: Node strips the types of `.ts` files outside `node_modules`. */
export const cliMain = join(import.meta.dirname, "..", "..", "src", "cli", "main.ts");

/** The made-up registry the tests' services name in their `kit.config.ts`. */
export const registryRepository = "acme/registry";
export const registryOwner = "acme";

interface StubConfigOptions {
  /** The event types the stub publishes, which `bindings` reads as the keys of `events.schemas`. */
  readonly types?: readonly string[];
  readonly repository?: string;
  readonly owner?: string;
}

/**
 * The text of a `kit.config.ts` that holds the registry and the published types and nothing else, for
 * a command that reads only those. A command loads this file and checks only its shape.
 */
export const stubKitConfig = ({
  types = ["example.item.created", "example.item.changed"],
  repository = registryRepository,
  owner = registryOwner,
}: StubConfigOptions = {}): string =>
  `export const kitConfig = {
  api: {},
  events: { schemas: { ${types.map((type) => `${JSON.stringify(type)}: {}`).join(", ")} } },
  smoke: {},
  registry: { repository: ${JSON.stringify(repository)}, owner: ${JSON.stringify(owner)} },
};
`;

/** Writes the stub `kit.config.ts` into `folder`, which makes it a service root for the command. */
export const writeStubConfig = (folder: string, options: StubConfigOptions = {}): void => {
  writeFileSync(join(folder, "kit.config.ts"), stubKitConfig(options));
};

/** A new temp folder that is a service root: it holds a stub `kit.config.ts`. */
export const serviceFolder = (prefix: string, options: StubConfigOptions = {}): string => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  writeStubConfig(folder, options);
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
