import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { cliMain, writeStubConfig } from "./cli.ts";

const migrations = join(import.meta.dirname, "..", "fixtures", "service", "migrations", "d1");
const Calls = z.array(z.string());
const stub = join(import.meta.dirname, "wrangler-stub.ts");

interface StubOptions {
  readonly failOn?: string;
  readonly answer?: "text" | "failed" | "two";
  /** Point `service-kit admin` at a Wrangler that is not there. */
  readonly missing?: true;
}

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A database the stubbed Wrangler runs statements on, and a way to run `service-kit admin` against it. */
export interface AdminRig {
  readonly database: string;
  /** Runs `service-kit admin <args>` with Wrangler replaced by the stub. */
  run(args: readonly string[], options?: StubOptions): Ran;
  /** Every `wrangler` call so far, as the arguments it got. */
  calls(): string[][];
  /** Runs `sql` on the database directly and returns its rows. */
  query(sql: string): Record<string, unknown>[];
  /** Deletes the rig's folder. */
  dispose(): void;
}

/** The kit tables of the fixture service, as its generated migrations make them, in the order wrangler applies them. */
const migrationSql = (): string[] =>
  readdirSync(migrations)
    .filter((name) => name.endsWith(".sql"))
    .toSorted()
    .map((name) => readFileSync(join(migrations, name), "utf8"));

export const adminRig = (): AdminRig => {
  const folder = mkdtempSync(join(tmpdir(), "admin-test-"));
  const database = join(folder, "d1.sqlite");
  const log = join(folder, "calls.log");
  const shim = join(folder, "wrangler");
  writeFileSync(log, "");
  writeStubConfig(folder);
  const setup = new DatabaseSync(database);
  for (const text of migrationSql()) {
    setup.exec(text);
  }
  setup.close();

  const configure = ({ failOn, answer }: StubOptions): string => {
    const config = join(folder, "stub.json");
    writeFileSync(config, JSON.stringify({ database, log, failOn, answer }));
    return config;
  };

  return {
    database,
    run: (args, options = {}) => {
      writeFileSync(
        shim,
        `#!/bin/sh\nexec "${process.execPath}" "${stub}" "${configure(options)}" "$@"\n`,
      );
      chmodSync(shim, 0o755);
      const run = spawnSync(process.execPath, [cliMain, "admin", ...args], {
        encoding: "utf8",
        cwd: folder,
        // No other variable, so nothing a developer has set can reach a test.
        env: {
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          WRANGLER_BIN: options.missing === true ? join(folder, "no-such-wrangler") : shim,
        },
      });
      return { status: run.status, stdout: run.stdout, stderr: run.stderr };
    },
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => Calls.parse(JSON.parse(line))),
    query: (sql) => {
      const open = new DatabaseSync(database);
      const rows = open.prepare(sql).all();
      open.close();
      return rows.map((row) => Object.fromEntries(Object.entries(row)));
    },
    dispose: () => {
      rmSync(folder, { recursive: true, force: true });
    },
  };
};
