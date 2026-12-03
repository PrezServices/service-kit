import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run as runRotate } from "../src/ops/rotate-contract-key.ts";
import { captured } from "./support/capture.ts";
import { callsOf, closeRigs, type Rig, rig } from "./support/rotate-rig.ts";

/**
 * The command as the CLI calls it, in this process: `run(argv, root)` with a root that is not the working
 * folder, the stand-ins of `support/rotate-rig.ts` for `wrangler` and `gh`, and a registry file.
 */
afterEach(closeRigs);

const secret = "CONTRACT_READ_KEY";
const names = ["example-service", "ledger"] as const;

/** The environment of a run that has the stand-ins on the PATH, the registry file and the Cloudflare variables. */
const environ = (made: Rig): void => {
  vi.stubEnv("PATH", [made.bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter));
  vi.stubEnv("WRANGLER_BIN", join(made.bin, "wrangler"));
  vi.stubEnv("REGISTRY_FILE", made.registry);
  vi.stubEnv("ROTATE_LOG", made.log);
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "not-a-real-cloudflare-token");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "not-a-real-account");
};

describe("the rotate-contract-key run, as the CLI calls it", () => {
  it("writes one new key to each Worker, then each repository named by the kit config of the root, on standard input", async () => {
    const made = await rig(names);
    environ(made);
    const ran = await captured(() => runRotate([], made.base));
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
    expect(ran.code).toBe(0);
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
    expect(ran.stdout + ran.stderr).not.toContain(key);
  });

  it("makes a new key for each run", async () => {
    const made = await rig(names);
    environ(made);
    await captured(() => runRotate([], made.base));
    await captured(() => runRotate([], made.base));
    expect(new Set(callsOf(made.log).map(({ input }) => input)).size).toBe(2);
  });

  it("names each secret it would write, with the owner of the kit config, and writes nothing, on a dry run", async () => {
    const made = await rig(names);
    environ(made);
    const ran = await captured(() => runRotate(["--dry-run"], made.base));
    expect(ran).toEqual({
      code: 0,
      stdout: [
        `rotate-contract-key: would write the Worker secret ${secret} of example-service`,
        `rotate-contract-key: would write the repository secret ${secret} of acme/example-service`,
        `rotate-contract-key: would write the Worker secret ${secret} of ledger`,
        `rotate-contract-key: would write the repository secret ${secret} of acme/ledger`,
        "rotate-contract-key: dry run, 2 services, no key made and nothing written",
        "",
      ].join("\n"),
      stderr: "",
    });
    expect(callsOf(made.log)).toEqual([]);
  });
});
