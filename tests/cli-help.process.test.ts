import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commands } from "../src/cli/commands.ts";
import { cliMain } from "./support/cli.ts";

/**
 * `service-kit <command> --help` as a process, in a folder that holds no `kit.config.ts` and no
 * installed peers: every command of the table must print its usage and end on its own with 0,
 * without running, without a service around it and without loading what it needs to run.
 */
const outside = realpathSync(mkdtempSync(join(tmpdir(), "service-kit-help-")));

afterAll(() => {
  rmSync(outside, { recursive: true, force: true });
});

const cases = commands.flatMap((command) =>
  ["--help", "-h"].map((flag) => [command.name, flag] as const),
);

describe("service-kit <command> --help, outside a service", () => {
  it.each(cases)("%s %s prints the usage of the command and exits 0 on its own", (name, flag) => {
    const done = spawnSync(process.execPath, [cliMain, name, flag], {
      cwd: outside,
      encoding: "utf8",
      // A command that started a server would never end, and the timeout would say so.
      timeout: 20_000,
      killSignal: "SIGKILL",
    });
    expect(done.error).toBeUndefined();
    expect(done.signal).toBeNull();
    expect(done.stderr).toBe("");
    expect(done.stdout).toContain(`service-kit ${name}`);
    expect(done.status).toBe(0);
  });
});
