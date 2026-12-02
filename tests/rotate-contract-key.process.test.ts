import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cliMain } from "./support/cli.ts";
import { callsOf, closeRigs, keyOf, type Rig, rig } from "./support/rotate-rig.ts";

/**
 * `service-kit rotate-contract-key` as a real process, with the real `runOnThisMachine`, and the
 * stand-ins of `support/rotate-rig.ts` for `wrangler` and `gh`.
 */
afterEach(closeRigs);

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (
  made: Rig,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliMain, "rotate-contract-key", ...args], {
      cwd: made.base,
      env: {
        // No other variable, so nothing a developer has set can reach a test.
        PATH: [made.bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
        WRANGLER_BIN: join(made.bin, "wrangler"),
        REGISTRY_FILE: made.registry,
        ROTATE_LOG: made.log,
        CLOUDFLARE_API_TOKEN: "not-a-real-cloudflare-token",
        CLOUDFLARE_ACCOUNT_ID: "not-a-real-account",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });

const secret = "CONTRACT_READ_KEY";
const names = ["example-service", "ledger"] as const;

describe("service-kit rotate-contract-key as a process, with stand-ins for wrangler and gh", () => {
  it("writes one new key to each Worker, then each repository, on standard input, and asks each service for its contract with it", async () => {
    const made = await rig(names);
    const ran = await run(made);
    expect(ran.status).toBe(0);
    expect(ran.stderr).toBe("");
    expect(ran.stdout).toBe(
      [
        `rotate-contract-key: wrote the Worker secret ${secret} of example-service`,
        `rotate-contract-key: wrote the Worker secret ${secret} of ledger`,
        `rotate-contract-key: wrote the repository secret ${secret} of acme/example-service`,
        `rotate-contract-key: wrote the repository secret ${secret} of acme/ledger`,
        "rotate-contract-key: example-service answers its contract with the new key",
        "rotate-contract-key: ledger answers its contract with the new key",
        "rotate-contract-key: ok, 2 services have the new key",
        "",
      ].join("\n"),
    );
    const calls = callsOf(made.log);
    expect(calls.map(({ tool, args }) => ({ tool, args }))).toEqual([
      { tool: "wrangler", args: ["secret", "put", secret, "--name", "example-service"] },
      { tool: "wrangler", args: ["secret", "put", secret, "--name", "ledger"] },
      { tool: "gh", args: ["secret", "set", secret, "--repo", "acme/example-service"] },
      { tool: "gh", args: ["secret", "set", secret, "--repo", "acme/ledger"] },
    ]);
    const [key] = calls.map(({ input }) => input);
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(calls.map(({ input }) => input)).toEqual([key, key, key, key]);
    expect(JSON.stringify(calls.map(({ args }) => args))).not.toContain(key);
    expect(ran.stdout + ran.stderr).not.toContain(key);
  });

  it("makes a new key for each run", async () => {
    const made = await rig(names);
    await run(made);
    await run(made);
    const keys = new Set(callsOf(made.log).map(({ input }) => input));
    expect(keys.size).toBe(2);
  });

  it("hides the key from the error of a gh that says it, names each repository it could not write, and exits 1", async () => {
    const made = await rig(names);
    const ran = await run(made, [], { GH_FAIL: "1" });
    const key = keyOf(made.log, "ledger");
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(ran.status).toBe(1);
    expect(ran.stdout + ran.stderr).not.toContain(key ?? "no key");
    expect(ran.stderr).toContain(
      `rotate-contract-key: Cannot write the repository secret ${secret} of acme/example-service: `,
    );
    expect(ran.stderr).toContain(
      `rotate-contract-key: Cannot write the repository secret ${secret} of acme/ledger: `,
    );
    expect(ran.stderr).toContain("gh: HTTP 401 for the key [redacted]");
    expect(ran.stderr).toContain(
      "rotate-contract-key: FAIL (2 problems). Run it again: every run writes a new key to every target.\n",
    );
    expect(ran.stdout).toContain("rotate-contract-key: example-service answers its contract");
  });

  it("hides the key from the stderr of a wrangler that says it, and does not ask a Worker that did not take it", async () => {
    const made = await rig(names);
    const ran = await run(made, [], { WRANGLER_FAIL: "1" });
    const key = keyOf(made.log, "ledger");
    expect(ran.status).toBe(1);
    expect(ran.stdout + ran.stderr).not.toContain(key ?? "no key");
    expect(ran.stderr).toContain(
      `rotate-contract-key: Cannot write the Worker secret ${secret} of ledger: wrangler secret put exited 1: wrangler: HTTP 401 for the key [redacted].\n`,
    );
    expect(ran.stdout).not.toContain("answers its contract");
    expect(ran.stdout).toContain(
      `rotate-contract-key: wrote the repository secret ${secret} of acme/ledger\n`,
    );
  });

  it("says so, and writes no repository secret to a Worker it did not reach, when wrangler cannot be started", async () => {
    const made = await rig(names);
    const ran = await run(made, [], { WRANGLER_BIN: join(made.base, "no-such-wrangler") });
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      `Cannot write the Worker secret ${secret} of ledger: could not start wrangler: spawnSync ${join(made.base, "no-such-wrangler")} ENOENT.\n`,
    );
    expect(callsOf(made.log).map(({ tool }) => tool)).toEqual(["gh", "gh"]);
  });

  it("names each secret it would write, and calls nothing, with --dry-run", async () => {
    const made = await rig(names);
    const ran = await run(made, ["--dry-run"], {
      CLOUDFLARE_API_TOKEN: "",
      CLOUDFLARE_ACCOUNT_ID: "",
    });
    expect(ran).toEqual({
      status: 0,
      stderr: "",
      stdout: [
        `rotate-contract-key: would write the Worker secret ${secret} of example-service`,
        `rotate-contract-key: would write the repository secret ${secret} of acme/example-service`,
        `rotate-contract-key: would write the Worker secret ${secret} of ledger`,
        `rotate-contract-key: would write the repository secret ${secret} of acme/ledger`,
        "rotate-contract-key: dry run, 2 services, no key made and nothing written",
        "",
      ].join("\n"),
    });
    expect(callsOf(made.log)).toEqual([]);
  });

  it("fails naming the Cloudflare variables it lacks, and calls nothing", async () => {
    const made = await rig(names);
    const ran = await run(made, [], { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" });
    expect(ran).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "rotate-contract-key: FAIL, CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set to write a Worker secret\n",
    });
    expect(callsOf(made.log)).toEqual([]);
  });

  it("fails without calling anything when the registry cannot be read", async () => {
    const made = await rig(names);
    const ran = await run(made, [], { REGISTRY_FILE: join(made.base, "no-such-registry.json") });
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "rotate-contract-key: FAIL, the registered services are not known\n",
    );
    expect(callsOf(made.log)).toEqual([]);
  });

  it("exits 2 with the usage for an argument", async () => {
    const made = await rig(names);
    const ran = await run(made, ["ledger"]);
    expect(ran.status).toBe(2);
    expect(ran.stderr.startsWith("It takes no argument but --dry-run.\n\nUsage:")).toBe(true);
    expect(callsOf(made.log)).toEqual([]);
  });
});
