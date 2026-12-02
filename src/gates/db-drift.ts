import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

/**
 * Fails when the Drizzle schemas and `migrations/d1/` disagree, and when the Postgres mirrors
 * (`schema.pg.ts`) and `migrations/pg/` disagree. It runs `drizzle-kit generate` once for each
 * folder on a temp copy of the project, so nothing in the checkout is written, and passes only when
 * drizzle-kit says there is nothing to migrate. `service-kit schema-parity` is the other half: it
 * fails when a mirror is not the mirror of its `schema.ts`.
 *
 * Two outcomes would pass a check of the exit code and of the files written alone, and both are
 * failures here:
 * - drizzle-kit 0.31 prints "Interactive prompts require a TTY terminal" and exits 0, writing
 *   nothing, when a change is ambiguous (a column that may be renamed or dropped and added). Stdin
 *   is closed for this run, so that is what a rename ends in.
 * - A message this script does not know. Only the one sentence that means "no change" passes.
 *
 * Usage: service-kit db-drift [--root <project folder>]. The folder holds drizzle.config.ts,
 * drizzle.pg.config.ts, src/, migrations/d1/ and migrations/pg/. It is the service's own folder
 * unless given. drizzle-kit is the one installed in the nearest `node_modules` at or above the
 * service, where it is a peer dependency of the kit.
 */

const unchanged = "No schema changes, nothing to migrate";
const askedAQuestion = "Interactive prompts require a TTY";
const runLimitMs = 120_000;

const files = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? files(path).map((name) => join(entry.name, name)) : [entry.name];
  });

/** One folder of migrations, the config that generates it, and the command that writes the next one. */
interface Target {
  readonly config: string;
  readonly folder: string;
  readonly generate: string;
  /** What a pass says, so a reader of the log knows which folder was checked. */
  readonly matches: string;
}

const targets: readonly Target[] = [
  {
    config: "drizzle.config.ts",
    folder: "migrations/d1",
    generate: "pnpm run db:generate --name <what_it_does>",
    matches: "migrations/d1/ matches the schemas",
  },
  {
    config: "drizzle.pg.config.ts",
    folder: "migrations/pg",
    generate: "pnpm run db:generate:pg --name <what_it_does>",
    matches: "migrations/pg/ matches the Postgres mirrors",
  },
];

/** The `node_modules` folder nearest to `from`, at or above it, that holds the `drizzle-kit` command. */
const installedDrizzleKit = (
  from: string,
): { readonly modules: string; readonly command: string } | undefined => {
  const modules = join(from, "node_modules");
  const command = join(modules, ".bin", "drizzle-kit");
  if (existsSync(command)) {
    return { modules, command };
  }
  const parent = dirname(from);
  return parent === from ? undefined : installedDrizzleKit(parent);
};

const copyOf = (root: string, name: string, to: string): void => {
  if (existsSync(join(root, name))) {
    cpSync(join(root, name), join(to, name), { recursive: true });
  }
};

/** Why the schemas and the migrations of `target` disagree, or undefined when they do not. */
const disagreement = (
  root: string,
  drizzleKit: NonNullable<ReturnType<typeof installedDrizzleKit>>,
  { config, folder, generate }: Target,
): string | undefined => {
  if (!(existsSync(join(root, config)) && existsSync(join(root, folder)))) {
    return `${existsSync(join(root, config)) ? folder : config} is missing, so there is nothing to compare the schemas with.`;
  }
  const temp = mkdtempSync(join(tmpdir(), "db-drift-"));
  try {
    for (const name of [config, "package.json", "tsconfig.json", "src", folder]) {
      copyOf(root, name, temp);
    }
    symlinkSync(drizzleKit.modules, join(temp, "node_modules"));
    const before = new Set(files(join(temp, folder)));
    const run = spawnSync(
      drizzleKit.command,
      ["generate", "--config", config, "--name", "drift_check"],
      {
        cwd: temp,
        encoding: "utf8",
        // Closed stdin: a question drizzle-kit would ask gets no answer and no terminal.
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
        timeout: runLimitMs,
        killSignal: "SIGKILL",
      },
    );
    const output = `${run.stdout}${run.stderr}`;
    const created = files(join(temp, folder)).filter((name) => !before.has(name));
    if (run.error !== undefined) {
      return `drizzle-kit did not finish: ${run.error.message}\n${output}`;
    }
    if (created.length > 0) {
      const written = created
        .filter((name) => name.endsWith(".sql"))
        .map((name) => `${name}:\n${readFileSync(join(temp, folder, name), "utf8")}`)
        .join("\n");
      return (
        `the schemas change the database and ${folder}/ has no migration for it. Run ` +
        `\`${generate}\`, read the SQL it writes, and commit the ` +
        `files. drizzle-kit would write ${created.join(", ")}:\n${written}`
      );
    }
    if (output.includes(askedAQuestion)) {
      return (
        `drizzle-kit has to ask a question, usually whether a column or table was renamed or ` +
        `dropped and added, and a gate has no terminal to answer it. Run ` +
        `\`${generate}\` in a terminal, answer it, and commit ` +
        `the files it writes.\n${output}`
      );
    }
    if (run.status !== 0) {
      return `drizzle-kit exited ${run.status}.\n${output}`;
    }
    return output.includes(unchanged)
      ? undefined
      : `drizzle-kit said something this gate does not know, so it cannot tell:\n${output}`;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

/** `service-kit db-drift`: 0 when both folders match their schemas, 1 when one does not. */
export const run = (argv: readonly string[], serviceRoot: string): number => {
  const { values } = parseArgs({ args: [...argv], options: { root: { type: "string" } } });
  const root = resolve(serviceRoot, values.root ?? ".");
  const drizzleKit = installedDrizzleKit(serviceRoot);
  if (drizzleKit === undefined) {
    process.stderr.write(
      "db-drift: drizzle-kit is not installed at or above the service. It is a peer dependency of @prez.services/service-kit.\n",
    );
    return 1;
  }
  let code = 0;
  for (const target of targets) {
    const problem = disagreement(root, drizzleKit, target);
    if (problem === undefined) {
      process.stdout.write(`db-drift: ${target.matches}\n`);
    } else {
      process.stderr.write(`db-drift: ${target.folder}/: ${problem}\n`);
      code = 1;
    }
  }
  return code;
};
