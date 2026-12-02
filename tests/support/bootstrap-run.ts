import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { cliMain, writeStubConfig } from "./cli.ts";
import { fixtureConfig } from "./fixture-config.ts";

const project = join(import.meta.dirname, "..", "..");
const fixtureService = join(import.meta.dirname, "..", "fixtures", "service");
const stub = join(import.meta.dirname, "bootstrap-stub.ts");
const Calls = z.array(z.string());
const token = "test-token-not-a-secret";
const accountId = "test-account";
const Account = z.object({
  databases: z.array(
    z.object({
      uuid: z.string(),
      name: z.string(),
      location: z.string(),
      replication: z.enum(["auto", "disabled"]),
    }),
  ),
  workers: z.record(z.string(), z.record(z.string(), z.string())),
  queues: z.array(z.object({ name: z.string(), retentionSeconds: z.number() })),
});

interface StubOptions {
  readonly deny?:
    | "d1 list"
    | "d1 create"
    | "replication get"
    | "replication put"
    | "secret list"
    | "secret put"
    | "queues info"
    | "queues create";
  /** The account is on Workers Free: `queues create` refuses a retention of more than a day. */
  readonly freePlan?: boolean;
  /** `queues create` makes the queue and then fails, as a crash after the API answered would. */
  readonly createThenFail?: string;
  /** Refuse every command, as the API does for a token it does not accept. */
  readonly invalidToken?: boolean;
  readonly failPut?: string;
  readonly putThenFail?: string;
  /** A GET of the database answers with no read replication mode, as for one that has never had it set. */
  readonly noReplicationMode?: boolean;
  /** Leave these variables out of the environment. */
  readonly without?: readonly string[];
  /** Run this `service-kit` command, with these arguments, instead of `bootstrap`. */
  readonly command?: readonly string[];
}

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * A service folder of its own with the fixture service's `wrangler.jsonc` and `secrets.json` and a stub
 * `kit.config.ts`, and a Cloudflare account that Wrangler is replaced by a stub
 * for. `edit` changes the copied files before the first run.
 */
export interface BootstrapRig {
  readonly folder: string;
  /** Runs `service-kit bootstrap`, or the `command` it is given, against the stubbed account. */
  run(options?: StubOptions): Ran;
  /** Every `wrangler` call so far, as the arguments it got. */
  calls(): string[][];
  /** The account the stub keeps: its databases, its queues, and the secrets, with values, of each Worker. */
  account(): z.infer<typeof Account>;
  /** `wrangler.jsonc` as it is now. */
  wrangler(): string;
  dispose(): void;
}

export const bootstrapRig = (
  edit: Readonly<Record<string, (text: string) => string>> = {},
): BootstrapRig => {
  const folder = mkdtempSync(join(tmpdir(), "bootstrap-test-"));
  const account = join(folder, "account.json");
  const log = join(folder, "calls.log");
  const shim = join(folder, "wrangler");
  const curl = join(folder, "curl");
  const config = join(folder, "stub.json");
  writeFileSync(account, JSON.stringify({ databases: [], workers: {}, queues: [] }));
  writeFileSync(log, "");
  writeStubConfig(folder);
  const files: Readonly<Record<string, string>> = {
    "wrangler.jsonc": fixtureConfig,
    "secrets.json": readFileSync(join(fixtureService, "secrets.json"), "utf8"),
  };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(folder, name), edit[name]?.(text) ?? text);
  }
  symlinkSync(join(project, "node_modules"), join(folder, "node_modules"));
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${stub}" "${config}" "$@"\n`);
  chmodSync(shim, 0o755);
  writeFileSync(curl, `#!/bin/sh\nexec "${process.execPath}" "${stub}" "${config}" --api "$@"\n`);
  chmodSync(curl, 0o755);

  return {
    folder,
    run: (options = {}) => {
      const { without = [], command, ...stubbed } = options;
      writeFileSync(config, JSON.stringify({ account, log, token, accountId, ...stubbed }));
      const env: Record<string, string> = {
        // No other variable, so nothing a developer has set can reach a test.
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        WRANGLER_BIN: shim,
        CURL_BIN: curl,
        CLOUDFLARE_API_TOKEN: token,
        CLOUDFLARE_ACCOUNT_ID: accountId,
      };
      for (const name of without) {
        delete env[name];
      }
      const run = spawnSync(process.execPath, [cliMain, ...(command ?? ["bootstrap"])], {
        encoding: "utf8",
        cwd: folder,
        env,
      });
      return { status: run.status, stdout: run.stdout, stderr: run.stderr };
    },
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => Calls.parse(JSON.parse(line))),
    account: () => Account.parse(JSON.parse(readFileSync(account, "utf8"))),
    wrangler: () => readFileSync(join(folder, "wrangler.jsonc"), "utf8"),
    dispose: () => {
      rmSync(folder, { recursive: true, force: true });
    },
  };
};
