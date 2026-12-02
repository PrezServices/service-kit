import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { cliMain, writeStubConfig } from "./support/cli.ts";

/**
 * `service-kit rotate-contract-key` as a real process, with the real `runOnThisMachine`. `wrangler` and
 * `gh` are stand-ins that record what they were given, in their arguments and on standard input, and
 * nothing else: no key is written to a Worker or to a repository, and no service is real. Each
 * registered service is a local HTTP server that takes the key the stand-in `wrangler` was given for
 * it, which is how the run proves the Worker "has" the key.
 */
const CallSchema = z.object({
  tool: z.string(),
  args: z.array(z.string()),
  input: z.string(),
});

type Call = z.infer<typeof CallSchema>;

interface Rig {
  readonly base: string;
  readonly registry: string;
  readonly log: string;
  readonly bin: string;
  readonly servers: Server[];
}

const rigs: Rig[] = [];

afterEach(async () => {
  await Promise.all(
    rigs.splice(0).map(async (made) => {
      await Promise.all(
        made.servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => {
                resolve();
              });
              server.closeAllConnections();
            }),
        ),
      );
      rmSync(made.base, { recursive: true, force: true });
    }),
  );
});

/** What the stand-ins do: record the call, then fail when `<TOOL>_FAIL` says so, naming the key as a leaky tool would. */
const recorder = `import { appendFileSync } from "node:fs";
const [tool, ...args] = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  input += chunk;
}
appendFileSync(process.env.ROTATE_LOG, JSON.stringify({ tool, args, input }) + "\\n");
if (process.env[tool.toUpperCase() + "_FAIL"] === "1") {
  process.stderr.write(tool + ": HTTP 401 for the key " + input + "\\n");
  process.exit(1);
}
`;

const callsOf = (log: string): readonly Call[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => CallSchema.parse(JSON.parse(line)))
    : [];

/** The key a service's Worker was given by the stand-in `wrangler`, the last one if it was given several. */
const keyOf = (log: string, name: string): string | undefined =>
  callsOf(log).findLast((call) => call.tool === "wrangler" && call.args.at(-1) === name)?.input;

const listen = (server: Server): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("The server did not listen on a port."));
        return;
      }
      resolve(address.port);
    });
  });

const rig = async (names: readonly string[]): Promise<Rig> => {
  const base = mkdtempSync(join(tmpdir(), "rotate-process-"));
  writeStubConfig(base);
  const bin = join(base, "bin");
  const log = join(base, "calls.log");
  mkdirSync(bin);
  const recording = join(base, "recorder.mjs");
  writeFileSync(recording, recorder);
  for (const tool of ["wrangler", "gh"]) {
    const path = join(bin, tool);
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${recording}" ${tool} "$@"\n`);
    chmodSync(path, 0o755);
  }
  const started = await Promise.all(
    names.map(async (name) => {
      const server = createServer((request, response) => {
        const key = keyOf(log, name);
        const fine = key !== undefined && request.headers.authorization === `Bearer ${key}`;
        response.statusCode = fine ? 200 : 401;
        response.end("{}");
      });
      const port = await listen(server);
      return { server, name, urls: { production: `http://127.0.0.1:${String(port)}` } };
    }),
  );
  const registry = join(base, "services.json");
  writeFileSync(
    registry,
    JSON.stringify({ services: started.map(({ name, urls }) => ({ name, urls })) }),
  );
  const made: Rig = { base, registry, log, bin, servers: started.map(({ server }) => server) };
  rigs.push(made);
  return made;
};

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
