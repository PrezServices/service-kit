import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { afterEach, describe, expect, it } from "vitest";
import { readWorkerConfig } from "../src/lib/worker-ids.ts";
import { cliMain, writeStubConfig } from "./support/cli.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

/**
 * The command as `make bindings-check` and `make bindings` run it: a real process, a real
 * `wrangler.jsonc` and `subscriptions.json`, a registry file, and a real HTTP server that stands in
 * for each registered service's `/contract`. The server lives in this process, so the script is run
 * asynchronously.
 */

const created = "example.item.created";
const changed = "example.item.changed";

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Fixture {
  /** The service's folder, holding `wrangler.jsonc` and `subscriptions.json`. */
  readonly folder: string;
  readonly registry: string;
  /** The requests the fake service got. */
  readonly requests: IncomingMessage[];
  /** What the fake service says it reads. */
  reads: { publisher: string; type: string; version: number }[];
  readonly close: () => Promise<void>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map(async (fixture) => {
      await fixture.close();
      rmSync(fixture.folder, { recursive: true, force: true });
    }),
  );
});

const entry = {
  subscriber: "calendar",
  types: [created],
  transport: "queue",
  binding: "TO_CALENDAR",
};
const toCalendar = { binding: "TO_CALENDAR", queue: "example-service-to-calendar" };

interface Files {
  readonly producers?: readonly { binding: string; queue: string }[];
  readonly entries?: readonly (typeof entry)[];
}

/** A registered service, `calendar`, behind a local server, and a publisher folder with `files`. */
const fixture = async ({ producers = [], entries = [] }: Files = {}): Promise<Fixture> => {
  const folder = mkdtempSync(join(tmpdir(), "bindings-test-"));
  writeStubConfig(folder);
  writeFileSync(
    join(folder, "wrangler.jsonc"),
    producers.length === 0
      ? fixtureConfig
      : applyEdits(fixtureConfig, modify(fixtureConfig, ["queues"], { producers }, {})),
  );
  writeFileSync(
    join(folder, "subscriptions.json"),
    JSON.stringify({ subscriptions: entries, reads: [] }),
  );
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ service: "calendar", version: "1.0.0", events: [], reads: rig.reads }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server did not listen on a port.");
  }
  const { port } = address;
  const registry = join(folder, "services.json");
  writeFileSync(
    registry,
    JSON.stringify({
      services: [{ name: "calendar", urls: { production: `http://127.0.0.1:${String(port)}` } }],
    }),
  );
  const rig: Fixture = {
    folder,
    registry,
    requests,
    reads: [{ publisher: "example-service", type: created, version: 1 }],
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
  fixtures.push(rig);
  return rig;
};

const withKey: Record<string, string> = { CONTRACT_READ_KEY: "process-test-key" };

const run = (
  { folder, registry }: Fixture,
  args: readonly string[],
  env: Record<string, string> = withKey,
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliMain, "bindings", ...args, "--root", folder], {
      cwd: folder,
      // No other variable, so nothing a developer has set can reach a test.
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        REGISTRY_FILE: registry,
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

describe("service-kit bindings as a process", () => {
  it("passes, over real HTTP with the bearer key, when the bindings match the live reads", async () => {
    const rig = await fixture({ producers: [toCalendar], entries: [entry] });
    expect(await run(rig, ["check"])).toEqual({
      status: 0,
      stdout: "bindings: ok, calendar read this service and each has its producer binding\n",
      stderr: "",
    });
    expect(rig.requests).toHaveLength(1);
    expect(rig.requests[0]?.url).toBe("/contract");
    expect(rig.requests[0]?.headers.authorization).toBe("Bearer process-test-key");
  });

  it("fails naming the subscriber that reads this service and has no producer binding", async () => {
    const rig = await fixture({ entries: [entry] });
    const ran = await run(rig, ["check"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "bindings: calendar reads example.item.created from this service, but there is no producer binding for calendar. Add the binding and redeploy.\n",
    );
  });

  it("fails naming the subscriber whose binding is extra once it stops reading", async () => {
    const rig = await fixture({ producers: [toCalendar], entries: [entry] });
    rig.reads = [];
    const ran = await run(rig, ["check"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "bindings: Producer binding for calendar is extra; calendar no longer reads this service. Remove the binding and redeploy.\n",
    );
  });

  it("fails naming the service when its server is gone", async () => {
    const rig = await fixture({ producers: [toCalendar], entries: [entry] });
    await rig.close();
    const ran = await run(rig, ["check"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toMatch(
      /^bindings: Cannot read the contract of calendar at http:\/\/127\.0\.0\.1:\d+\/contract: /u,
    );
  });

  it("skips, and reads nothing, without CONTRACT_READ_KEY", async () => {
    const rig = await fixture({ entries: [entry] });
    expect(await run(rig, ["check"], {})).toEqual({
      status: 0,
      stdout: "bindings: skipped, CONTRACT_READ_KEY is not set, so no contract was read\n",
      stderr: "",
    });
    expect(rig.requests).toHaveLength(0);
  });

  it("fails without CONTRACT_READ_KEY when --require is given", async () => {
    const rig = await fixture({ entries: [entry] });
    const ran = await run(rig, ["check", "--require"], {});
    expect(ran.status).toBe(1);
    expect(ran.stderr).toBe(
      "bindings: FAIL, CONTRACT_READ_KEY is not set, so no contract can be read\n",
    );
  });

  it("generate writes the binding and the entry, and check then passes", async () => {
    const rig = await fixture();
    rig.reads = [
      { publisher: "example-service", type: created, version: 1 },
      { publisher: "example-service", type: changed, version: 1 },
    ];
    const generated = await run(rig, ["generate"]);
    expect(generated).toEqual({
      status: 0,
      stdout: [
        "bindings: added producer binding TO_CALENDAR to example-service-to-calendar\n",
        "bindings: added subscription calendar (example.item.created, example.item.changed)\n",
        "bindings: written. Redeploy this service, then each new subscriber backfills from GET /events.\n",
      ].join(""),
      stderr: "",
    });
    expect(
      readWorkerConfig(readFileSync(join(rig.folder, "wrangler.jsonc"), "utf8")).producers,
    ).toEqual([toCalendar]);
    expect(JSON.parse(readFileSync(join(rig.folder, "subscriptions.json"), "utf8"))).toEqual({
      subscriptions: [{ ...entry, types: [created, changed] }],
      reads: [],
    });
    expect(await run(rig, ["check"])).toMatchObject({ status: 0, stderr: "" });
    expect(await run(rig, ["generate"])).toMatchObject({
      status: 0,
      stdout: "bindings: nothing to write, the files already match\n",
    });
  });

  it("generate takes out the binding and the entry of a subscriber that stopped reading, and check then passes", async () => {
    const rig = await fixture({ producers: [toCalendar], entries: [entry] });
    rig.reads = [];
    expect(await run(rig, ["check"])).toMatchObject({ status: 1 });
    expect(await run(rig, ["generate"])).toEqual({
      status: 0,
      stdout: [
        "bindings: removed producer binding TO_CALENDAR of calendar\n",
        "bindings: removed subscription calendar\n",
        "bindings: written. Redeploy this service. What a subscriber that left is still owed stays pending and is logged on each relay run.\n",
      ].join(""),
      stderr: "",
    });
    expect(
      readWorkerConfig(readFileSync(join(rig.folder, "wrangler.jsonc"), "utf8")).producers,
    ).toEqual([]);
    expect(JSON.parse(readFileSync(join(rig.folder, "subscriptions.json"), "utf8"))).toEqual({
      subscriptions: [],
      reads: [],
    });
    expect(await run(rig, ["check"])).toMatchObject({ status: 0, stderr: "" });
    expect(await run(rig, ["generate"])).toMatchObject({
      status: 0,
      stdout: "bindings: nothing to write, the files already match\n",
    });
  });

  it("generate writes nothing and exits 1 when a contract cannot be read, so a failure never removes a binding", async () => {
    const rig = await fixture({ producers: [toCalendar], entries: [entry] });
    const wrangler = readFileSync(join(rig.folder, "wrangler.jsonc"), "utf8");
    const subscriptions = readFileSync(join(rig.folder, "subscriptions.json"), "utf8");
    await rig.close();
    const ran = await run(rig, ["generate"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toMatch(/^bindings: Cannot read the contract of calendar at /u);
    expect(readFileSync(join(rig.folder, "wrangler.jsonc"), "utf8")).toBe(wrangler);
    expect(readFileSync(join(rig.folder, "subscriptions.json"), "utf8")).toBe(subscriptions);
  });

  it("exits 2 with the usage for a flag it does not know", async () => {
    const rig = await fixture();
    const ran = await run(rig, ["check", "--force"]);
    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain("Usage: service-kit bindings check|generate");
  });
});
