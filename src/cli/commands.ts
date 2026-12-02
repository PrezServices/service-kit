/** One command of `service-kit`: its name, what `--help` says about it, and the module that runs it. */
export interface Command {
  readonly name: string;
  readonly summary: string;
  /**
   * Loads the module only when the command runs, so `--help` reads none of them. The module's `run`
   * takes the command line after the command's name and the service root, and returns the exit code.
   */
  readonly load: () => Promise<{
    readonly run: (argv: readonly string[], root: string) => Promise<number> | number;
  }>;
}

/** Every command `service-kit` has, in the order `--help` lists them. */
export const commands: readonly Command[] = [
  {
    name: "secrets-check",
    summary:
      "Fail when the secrets the Worker reads, secrets.json, wrangler.jsonc and the README disagree",
    load: () => import("../gates/secrets-check.ts"),
  },
];
