import { type Command, commands } from "./commands.ts";
import { configFile, findServiceRoot } from "./root.ts";

/** Where a run writes: the process's streams, or a test's buffers. */
export interface Io {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/** The text `--help` prints: one line per command, in table order. */
export const helpText = (table: readonly Command[]): string => {
  const width = Math.max(...table.map((command) => command.name.length));
  const lines = table.map((command) => `  ${command.name.padEnd(width)}  ${command.summary}`);
  return [
    "Usage: service-kit <command> [options]",
    "",
    "Commands:",
    ...lines,
    "",
    `A command runs in the service whose ${configFile} is nearest, at or above the current folder.`,
    "Run service-kit <command> --help for the options of one command.",
    "",
  ].join("\n");
};

const asksForHelp = (argv: readonly string[]): boolean =>
  argv.includes("--help") || argv.includes("-h");

/**
 * Runs `service-kit` with `argv` from the folder `cwd` and returns its exit code: 0 for help, the
 * command's own for a command, and 2 for a command line that names no command or runs outside a service.
 * Help for one command comes from its row of the table, before the command is loaded and wherever it
 * is asked for, so asking for it never runs the command or needs a service.
 */
export const dispatch = async (
  argv: readonly string[],
  cwd: string,
  io: Io,
  table: readonly Command[] = commands,
): Promise<number> => {
  const [name, ...rest] = argv;
  if (name === undefined) {
    io.err(helpText(table));
    return 2;
  }
  if (name === "--help" || name === "-h" || name === "help") {
    io.out(helpText(table));
    return 0;
  }
  const command = table.find((candidate) => candidate.name === name);
  if (command === undefined) {
    io.err(`service-kit: unknown command "${name}".\n\n${helpText(table)}`);
    return 2;
  }
  if (asksForHelp(rest)) {
    io.out(command.usage);
    return 0;
  }
  const root = findServiceRoot(cwd);
  if (root === undefined) {
    io.err(
      `service-kit: no ${configFile} in ${cwd} or any folder above it. Run service-kit from inside a service.\n`,
    );
    return 2;
  }
  const { run } = await command.load();
  return run(rest, root);
};
