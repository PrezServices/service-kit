import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultPace,
  httpProbe,
  type Io,
  judgeHealth,
  main,
  type Pace,
  type Probe,
  paceFrom,
  type Reply,
  readDeployed,
  run as runSmokeDeployment,
  smoke,
  urlOf,
  waitForHealth,
} from "../src/ops/smoke-deployment.ts";
import { captured } from "./support/capture.ts";
import { cliMain, serviceFolder } from "./support/cli.ts";

/** One line of what `wrangler deploy` appends to the file named by WRANGLER_OUTPUT_FILE_PATH. */
const entry = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify(fields);
const session = entry({ version: 1, type: "wrangler-session", wrangler_version: "4.168.0" });
const deploy = (versionId: string, targets: readonly string[]): string =>
  entry({
    version: 1,
    type: "deploy",
    worker_name: "example-service",
    version_id: versionId,
    targets,
  });
const output = (...lines: readonly string[]): string => `${lines.join("\n")}\n`;

/**
 * The deploy entry wrangler 4.168.0 writes when it deploys a service, in the shape it writes it, with
 * made-up IDs and host. The workers.dev target is a full URL, and the cron trigger is a target too.
 */
const realDeploy =
  '{"type":"deploy","version":1,"worker_name":"example-service","worker_tag":"0123456789abcdef0123456789abcdef","version_id":"00000000-0000-4000-8000-000000000001","targets":["https://example-service.acme.workers.dev","schedule: 0 6 * * *"],"worker_name_overridden":false,"bundle_size":{"raw_bytes":431165,"gzip_bytes":99145},"timestamp":"2026-11-28T13:55:49.850Z"}';
const realVersion = "00000000-0000-4000-8000-000000000001";
const realUrl = "https://example-service.acme.workers.dev";

describe("readDeployed", () => {
  it("reads the version id and the targets of the deploy entry, among the entries around it", () => {
    expect(
      readDeployed(
        output(
          session,
          deploy("v-1", ["example-service.acme.workers.dev"]),
          entry({ type: "other" }),
        ),
      ),
    ).toEqual({ ok: true, versionId: "v-1", targets: ["example-service.acme.workers.dev"] });
  });

  it("reads the last deploy when the file holds more than one", () => {
    expect(
      readDeployed(output(deploy("v-1", ["a.workers.dev"]), deploy("v-2", ["b.workers.dev"]))),
    ).toEqual({
      ok: true,
      versionId: "v-2",
      targets: ["b.workers.dev"],
    });
  });

  it("skips blank lines, and entries that are not objects", () => {
    expect(readDeployed(`\n${session}\n  \nnull\n3\n"deploy"\n${deploy("v-1", [])}\n\n`)).toEqual({
      ok: true,
      versionId: "v-1",
      targets: [],
    });
  });

  it.each([
    { says: "an empty file", text: "" },
    { says: "only blank lines", text: "\n \n" },
    { says: "no deploy entry", text: output(session, entry({ type: "version-upload" })) },
    { says: "an entry that only mentions deploy", text: output(entry({ type: "deployed" })) },
  ])("says the file has no deploy entry for $says", ({ text }) => {
    expect(readDeployed(text)).toEqual({
      ok: false,
      problem:
        "The wrangler output has no deploy entry. Did wrangler deploy run with WRANGLER_OUTPUT_FILE_PATH set?",
    });
  });

  it("names the line that is not JSON", () => {
    expect(readDeployed(output(session, "{ not json", deploy("v-1", [])))).toEqual({
      ok: false,
      problem: "Line 2 of the wrangler output is not JSON.",
    });
  });

  it.each([
    { says: "no version_id", fields: { type: "deploy", targets: [] } },
    { says: "an empty version_id", fields: { type: "deploy", version_id: "", targets: [] } },
    {
      says: "a version_id that is not text",
      fields: { type: "deploy", version_id: 7, targets: [] },
    },
    { says: "no targets", fields: { type: "deploy", version_id: "v-1" } },
    {
      says: "targets that are not a list",
      fields: { type: "deploy", version_id: "v-1", targets: "a" },
    },
    {
      says: "a target that is not text",
      fields: { type: "deploy", version_id: "v-1", targets: [1] },
    },
  ])("says the deploy entry is incomplete for $says", ({ fields }) => {
    expect(readDeployed(output(entry(fields)))).toEqual({
      ok: false,
      problem: "The deploy entry in the wrangler output has no version_id or no targets list.",
    });
  });
});

/**
 * What wrangler 4.168.0 writes as a deploy target (`deploy-helpers/src/triggers` in
 * node_modules/wrangler/wrangler-dist/cli.js):
 * - workers.dev: the host (`subdomainDeploy`), which `triggersDeploy` turns into `https://<host>`
 *   because it ends in `workers.dev`;
 * - a route: the pattern as written, with ` (zone id: ...)` or ` (zone name: ...)` after an object
 *   route (`renderRoute`), or `...and N more routes` after nine of more than ten;
 * - a custom domain: the pattern with ` (custom domain)`, a zone note and `[production: enabled]`
 *   flags after it (`renderRoute`);
 * - a cron trigger: `schedule: <cron>`.
 */
describe("urlOf", () => {
  it.each([
    {
      says: "the workers.dev URL wrangler 4.168.0 wrote, ahead of the cron trigger",
      targets: [realUrl, "schedule: 0 6 * * *"],
      url: realUrl,
    },
    {
      says: "the workers.dev URL when the cron trigger is listed first",
      targets: ["schedule: 0 6 * * *", realUrl],
      url: realUrl,
    },
    {
      says: "a bare workers.dev host, over https",
      targets: ["svc.acme.workers.dev"],
      url: "https://svc.acme.workers.dev",
    },
    {
      says: "the workers.dev URL over a custom domain that is a bare host",
      targets: ["api.acme.com", "https://svc.acme.workers.dev"],
      url: "https://svc.acme.workers.dev",
    },
    {
      says: "the bare workers.dev host over a URL that is not workers.dev",
      targets: ["https://api.acme.com", "svc.acme.workers.dev"],
      url: "https://svc.acme.workers.dev",
    },
    {
      says: "the first URL when none is workers.dev",
      targets: ["https://one.acme.com", "https://two.acme.com"],
      url: "https://one.acme.com",
    },
    {
      says: "the first bare host when none is workers.dev",
      targets: ["one.acme.com", "two.acme.com"],
      url: "https://one.acme.com",
    },
    { says: "a one-character host", targets: ["a"], url: "https://a" },
    {
      says: "a host with a dash inside",
      targets: ["my-api.acme.com"],
      url: "https://my-api.acme.com",
    },
    {
      says: "a bare host after a route pattern and a cron trigger",
      targets: ["acme.com/*", "schedule: 0 6 * * *", "api.acme.com"],
      url: "https://api.acme.com",
    },
    {
      says: "the origin of a URL that has a path",
      targets: ["https://svc.acme.workers.dev/health"],
      url: "https://svc.acme.workers.dev",
    },
    {
      says: "the origin of a workers.dev URL with a port, port included",
      targets: ["https://svc.acme.workers.dev:8443"],
      url: "https://svc.acme.workers.dev:8443",
    },
    { says: "nothing for no targets", targets: [], url: undefined },
    {
      says: "nothing for the cron trigger alone, which reads as a URL with the scheme schedule",
      targets: ["schedule: 0 6 * * *"],
      url: undefined,
    },
    {
      says: "nothing for the other triggers wrangler lists",
      targets: ["workflow: orders", "event triggers: 2", "Producer for jobs", "Consumer for jobs"],
      url: undefined,
    },
    { says: "nothing for a route pattern", targets: ["acme.com/*"], url: undefined },
    {
      says: "nothing for a route pattern with its zone",
      targets: ["acme.com/* (zone name: acme.com)", "acme.org/* (zone id: 1a2b)"],
      url: undefined,
    },
    {
      says: "nothing for the routes wrangler elides",
      targets: ["...and 3 more routes"],
      url: undefined,
    },
    {
      says: "nothing for a custom domain, which wrangler writes with a note after the host",
      targets: [
        "api.acme.com (custom domain)",
        "api.acme.org (custom domain - zone name: acme.org) [production: enabled, previews: disabled]",
      ],
      url: undefined,
    },
    {
      says: "nothing for an address with another scheme",
      targets: ["http://api.acme.com", "ftp://api.acme.com"],
      url: undefined,
    },
    { says: "nothing for a scheme with no host", targets: ["https://"], url: undefined },
    {
      says: "nothing for a bare host that reads as an impossible IPv4 address",
      targets: ["999.1.1.1"],
      url: undefined,
    },
    {
      says: "nothing for a host that starts with a dash",
      targets: ["-api.acme.com"],
      url: undefined,
    },
    {
      says: "nothing for a host that ends with a dash",
      targets: ["api.acme.com-"],
      url: undefined,
    },
    { says: "nothing for text with a space", targets: ["api acme.com"], url: undefined },
    { says: "nothing for an empty target", targets: [""], url: undefined },
  ])("gives $says", ({ targets, url }) => {
    expect(urlOf(targets)).toBe(url);
  });
});

const ok = (version: string, extra: Readonly<Record<string, unknown>> = {}): Reply => ({
  status: 200,
  body: JSON.stringify({ status: "ok", version, ...extra }),
});

describe("judgeHealth", () => {
  it("is satisfied by status ok and the version the deploy made, ignoring other fields", () => {
    expect(judgeHealth(ok("v-1"), "v-1")).toBeUndefined();
    expect(judgeHealth(ok("v-1", { uptime: 3 }), "v-1")).toBeUndefined();
  });

  it.each([
    {
      says: "nothing answering",
      reply: { status: 0, body: "fetch failed" },
      problem: "nothing answered: fetch failed",
    },
    { says: "a 503", reply: { status: 503, body: "busy" }, problem: "answered 503, not 200" },
    { says: "a 404", reply: { status: 404, body: "" }, problem: "answered 404, not 200" },
    { says: "a 201", reply: { status: 201, body: "{}" }, problem: "answered 201, not 200" },
    {
      says: "a body that is not JSON",
      reply: { status: 200, body: "<html>" },
      problem: "answered 200 with a body that is not JSON",
    },
    {
      says: "a status that is not ok",
      reply: { status: 200, body: JSON.stringify({ status: "degraded", version: "v-1" }) },
      problem: 'answered 200 with a body that is not { "status": "ok", "version": <id> }',
    },
    {
      says: "no version",
      reply: { status: 200, body: JSON.stringify({ status: "ok" }) },
      problem: 'answered 200 with a body that is not { "status": "ok", "version": <id> }',
    },
    {
      says: "an older version",
      reply: ok("v-0"),
      problem: "reports version v-0, and the deploy made v-1",
    },
  ])("is not satisfied by $says", ({ reply, problem }) => {
    expect(judgeHealth(reply, "v-1")).toBe(problem);
  });
});

/** A probe that answers each call with the next of `replies`, and the last one after that. */
const scripted = (
  replies: readonly Reply[],
): { probe: Probe; urls: string[]; sleeps: number[]; said: string[] } => {
  const urls: string[] = [];
  const sleeps: number[] = [];
  const said: string[] = [];
  return {
    urls,
    sleeps,
    said,
    probe: {
      get: (url) => {
        urls.push(url);
        const reply = replies[Math.min(urls.length, replies.length) - 1];
        return Promise.resolve(reply ?? { status: 0, body: "no reply scripted" });
      },
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      say: (line) => {
        said.push(line);
      },
    },
  };
};

const pace: Pace = { attempts: 4, pauseMs: 250 };

describe("waitForHealth", () => {
  it("calls <url>/health once, without waiting, when the new version already answers", async () => {
    const run = scripted([ok("v-1")]);
    await expect(
      waitForHealth(run.probe, "https://svc.workers.dev", "v-1", pace),
    ).resolves.toBeUndefined();
    expect(run.urls).toEqual(["https://svc.workers.dev/health"]);
    expect(run.sleeps).toEqual([]);
  });

  it("tries again after the pause while the old version still answers, and stops at the new one", async () => {
    const run = scripted([ok("v-0"), { status: 503, body: "" }, ok("v-1")]);
    await expect(waitForHealth(run.probe, "https://x", "v-1", pace)).resolves.toBeUndefined();
    expect(run.urls).toHaveLength(3);
    expect(run.sleeps).toEqual([250, 250]);
  });

  it("gives up after the attempts it is allowed, and says why the last one failed", async () => {
    const run = scripted([ok("v-0")]);
    await expect(waitForHealth(run.probe, "https://x", "v-1", pace)).resolves.toBe(
      "reports version v-0, and the deploy made v-1",
    );
    expect(run.urls).toHaveLength(4);
    expect(run.sleeps).toEqual([250, 250, 250]);
  });

  it("does not wait after its only attempt", async () => {
    const run = scripted([{ status: 500, body: "" }]);
    await expect(
      waitForHealth(run.probe, "https://x", "v-1", { attempts: 1, pauseMs: 250 }),
    ).resolves.toBe("answered 500, not 200");
    expect(run.sleeps).toEqual([]);
  });

  it("says each attempt, with the status and the first 200 characters of the body", async () => {
    const run = scripted([{ status: 502, body: "b".repeat(300) }, ok("v-1")]);
    await waitForHealth(run.probe, "https://x", "v-1", pace);
    expect(run.said).toEqual([
      `attempt 1 of 4: GET https://x/health -> 502 ${"b".repeat(200)}`,
      `attempt 2 of 4: GET https://x/health -> 200 ${ok("v-1").body}`,
    ]);
  });

  it("waits 30 times at most, 3 seconds apart, when it is not told otherwise", async () => {
    expect(defaultPace).toEqual({ attempts: 30, pauseMs: 3000 });
    const run = scripted([{ status: 0, body: "refused" }]);
    await waitForHealth(run.probe, "https://x", "v-1");
    expect(run.urls).toHaveLength(30);
    expect(new Set(run.sleeps)).toEqual(new Set([3000]));
    expect(run.sleeps).toHaveLength(29);
  });
});

describe("paceFrom", () => {
  it("is the default pace for options that were not given", () => {
    expect(paceFrom()).toEqual({ attempts: 30, pauseMs: 3000 });
  });

  it("takes each option that was given", () => {
    expect(paceFrom("5")).toEqual({ attempts: 5, pauseMs: 3000 });
    expect(paceFrom(undefined, "20")).toEqual({ attempts: 30, pauseMs: 20 });
    expect(paceFrom("1", "0")).toEqual({ attempts: 1, pauseMs: 0 });
  });

  it.each([
    {
      call: () => paceFrom("0"),
      message: '--attempts must be a whole number of at least 1, not "0".',
    },
    {
      call: () => paceFrom("-2"),
      message: '--attempts must be a whole number of at least 1, not "-2".',
    },
    {
      call: () => paceFrom("1.5"),
      message: '--attempts must be a whole number of at least 1, not "1.5".',
    },
    {
      call: () => paceFrom("many"),
      message: '--attempts must be a whole number of at least 1, not "many".',
    },
    {
      call: () => paceFrom(undefined, "-1"),
      message: '--pause-ms must be a whole number of at least 0, not "-1".',
    },
    {
      call: () => paceFrom(undefined, "0.5"),
      message: '--pause-ms must be a whole number of at least 0, not "0.5".',
    },
    {
      call: () => paceFrom(undefined, "soon"),
      message: '--pause-ms must be a whole number of at least 0, not "soon".',
    },
  ])("refuses $message", ({ call, message }) => {
    expect(call).toThrow(message);
  });
});

describe("smoke", () => {
  it("calls the workers.dev URL that wrangler 4.168.0 wrote for the first real deploy", async () => {
    const run = scripted([ok(realVersion)]);
    await expect(smoke(run.probe, output(session, realDeploy), undefined, pace)).resolves.toEqual({
      ok: true,
      line: `${realUrl} runs version ${realVersion}`,
    });
    expect(run.urls).toEqual([`${realUrl}/health`]);
  });

  it("calls the workers.dev host of the deploy and says which version runs there", async () => {
    const run = scripted([ok("v-1")]);
    const text = output(session, deploy("v-1", ["api.acme.com", "svc.acme.workers.dev"]));
    await expect(smoke(run.probe, text, undefined, pace)).resolves.toEqual({
      ok: true,
      line: "https://svc.acme.workers.dev runs version v-1",
    });
    expect(run.urls).toEqual(["https://svc.acme.workers.dev/health"]);
  });

  it("calls the address it is given instead of the deploy's host", async () => {
    const run = scripted([ok("v-1")]);
    const text = output(deploy("v-1", ["svc.acme.workers.dev"]));
    await expect(smoke(run.probe, text, "http://127.0.0.1:9", pace)).resolves.toEqual({
      ok: true,
      line: "http://127.0.0.1:9 runs version v-1",
    });
    expect(run.urls).toEqual(["http://127.0.0.1:9/health"]);
  });

  it("fails, naming the version it expected, when the Worker keeps reporting another", async () => {
    const run = scripted([ok("v-0")]);
    await expect(
      smoke(run.probe, output(deploy("v-1", ["svc.acme.workers.dev"])), undefined, pace),
    ).resolves.toEqual({
      ok: false,
      problem:
        "https://svc.acme.workers.dev/health is not version v-1 after 4 attempts: reports version v-0, and the deploy made v-1.",
    });
  });

  it("fails without calling anything when the deploy printed no host", async () => {
    const run = scripted([ok("v-1")]);
    await expect(
      smoke(run.probe, output(deploy("v-1", ["acme.com/*"])), undefined, pace),
    ).resolves.toEqual({
      ok: false,
      problem: "The deploy printed no host to call (targets: acme.com/*). Pass --url.",
    });
    await expect(smoke(run.probe, output(deploy("v-1", [])), undefined, pace)).resolves.toEqual({
      ok: false,
      problem: "The deploy printed no host to call (targets: none). Pass --url.",
    });
    await expect(
      smoke(run.probe, output(deploy("v-1", ["acme.com/*", "acme.org/*"])), undefined, pace),
    ).resolves.toEqual({
      ok: false,
      problem: "The deploy printed no host to call (targets: acme.com/*, acme.org/*). Pass --url.",
    });
    await expect(
      smoke(run.probe, output(deploy("v-1", ["schedule: 0 6 * * *"])), undefined, pace),
    ).resolves.toEqual({
      ok: false,
      problem: "The deploy printed no host to call (targets: schedule: 0 6 * * *). Pass --url.",
    });
    await expect(
      smoke(run.probe, output(deploy("v-1", ["api.acme.com (custom domain)"])), undefined, pace),
    ).resolves.toEqual({
      ok: false,
      problem:
        "The deploy printed no host to call (targets: api.acme.com (custom domain)). Pass --url.",
    });
    expect(run.urls).toEqual([]);
  });

  it("fails without calling anything when the output has no deploy", async () => {
    const run = scripted([ok("v-1")]);
    const result = await smoke(run.probe, output(session), undefined, pace);
    expect(result.ok).toBe(false);
    expect(run.urls).toEqual([]);
  });
});

/** What a spawned `service-kit smoke-deployment` did. */
interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const folders: string[] = [];
/** The folder the command runs from: a service root, so the command finds one. */
const home = serviceFolder("smoke-deployment-home-");
folders.push(home);
const servers: Server[] = [];

afterAll(() => {
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true });
  }
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
          server.closeAllConnections();
        }),
    ),
  );
});

/** A server on a free local port that answers `/health` with the next of `replies` and counts the calls. */
const serve = async (
  replies: readonly Reply[],
): Promise<{ readonly url: string; readonly calls: () => number }> => {
  let calls = 0;
  const server = createServer((request, response) => {
    const reply = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    if (request.url !== "/health" || reply === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the test server has no port");
  }
  const { port } = address;
  return { url: `http://127.0.0.1:${String(port)}`, calls: () => calls };
};

/** A file holding what a deploy of `versionId` writes, in a folder of its own. */
const written = (versionId: string): string => {
  const folder = mkdtempSync(join(tmpdir(), "smoke-deployment-test-"));
  folders.push(folder);
  const file = join(folder, "wrangler-output.ndjson");
  writeFileSync(file, output(session, deploy(versionId, ["svc.acme.workers.dev"])));
  return file;
};

const runScript = (
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    // No other variable, so nothing a developer or a CI job has set can reach a test.
    const child = spawn(process.execPath, [cliMain, "smoke-deployment", ...args], {
      cwd: home,
      env: { PATH: dirname(process.execPath), ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });

const quick = ["--attempts", "3", "--pause-ms", "10"];

describe("service-kit smoke-deployment", () => {
  it("exits 0 and says the version that runs when /health reports the version the deploy made", async () => {
    const worker = await serve([ok("v-1")]);
    const ran = await runScript(["--output", written("v-1"), "--url", worker.url, ...quick]);
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain(`${worker.url} runs version v-1\n`);
    expect(ran.stderr).toBe("");
    expect(worker.calls()).toBe(1);
  });

  it("reads the output file named by WRANGLER_OUTPUT_FILE_PATH when it is not given --output", async () => {
    const worker = await serve([ok("v-1")]);
    const ran = await runScript(["--url", worker.url, ...quick], {
      WRANGLER_OUTPUT_FILE_PATH: written("v-1"),
    });
    expect(ran.status).toBe(0);
  });

  it("waits through an old version and a failing call, and passes once the new version answers", async () => {
    const worker = await serve([{ status: 503, body: "busy" }, ok("v-0"), ok("v-1")]);
    const ran = await runScript(["--output", written("v-1"), "--url", worker.url, ...quick]);
    expect(ran.status).toBe(0);
    expect(worker.calls()).toBe(3);
    expect(ran.stdout).toContain("attempt 1 of 3: GET");
    expect(ran.stdout).toContain("-> 503 busy");
  });

  it("exits 1, naming both versions, when /health keeps reporting the old one", async () => {
    const worker = await serve([ok("v-0")]);
    const ran = await runScript(["--output", written("v-1"), "--url", worker.url, ...quick]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toBe(
      `smoke-deployment: ${worker.url}/health is not version v-1 after 3 attempts: reports version v-0, and the deploy made v-1.\n`,
    );
    expect(worker.calls()).toBe(3);
  });

  it("exits 1 when nothing answers at the address", async () => {
    const worker = await serve([ok("v-1")]);
    const { url } = worker;
    await new Promise<void>((resolve) => {
      servers.at(-1)?.close(() => {
        resolve();
      });
    });
    const ran = await runScript([
      "--output",
      written("v-1"),
      "--url",
      url,
      "--attempts",
      "2",
      "--pause-ms",
      "5",
    ]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain("after 2 attempts: nothing answered: ");
  });

  it("exits 1 when the output file cannot be read", async () => {
    const ran = await runScript([
      "--output",
      join(tmpdir(), "no-such-wrangler-output.ndjson"),
      "--url",
      "http://127.0.0.1:9",
    ]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toMatch(
      /^smoke-deployment: .*no-such-wrangler-output\.ndjson could not be read: .*ENOENT/u,
    );
  });

  it("exits 1 when the output file has no deploy entry", async () => {
    const folder = mkdtempSync(join(tmpdir(), "smoke-deployment-test-"));
    folders.push(folder);
    const file = join(folder, "empty.ndjson");
    writeFileSync(file, "");
    const ran = await runScript(["--output", file, "--url", "http://127.0.0.1:9"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain("smoke-deployment: The wrangler output has no deploy entry.");
  });

  it("exits 2, telling the operator, when it is given no output file and the variable is not set", async () => {
    const ran = await runScript(["--url", "http://127.0.0.1:9"]);
    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain("Pass --output <file> or set WRANGLER_OUTPUT_FILE_PATH.");
    expect(ran.stderr).toContain("Usage: service-kit smoke-deployment");
  });

  it("exits 2 for an --attempts that is not a whole number of at least 1", async () => {
    const ran = await runScript(["--output", "x", "--attempts", "0"]);
    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain('--attempts must be a whole number of at least 1, not "0".');
  });

  it("prints its usage for --help and exits 0, and for an unknown option exits 2", async () => {
    const help = await runScript(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: service-kit smoke-deployment");
    const bad = await runScript(["--nope"]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("Usage: service-kit smoke-deployment");
  });
});

describe("httpProbe", () => {
  it("answers with the status and the body of what the address sends back", async () => {
    const worker = await serve([ok("v-1"), { status: 503, body: "busy" }]);
    await expect(httpProbe.get(`${worker.url}/health`)).resolves.toEqual(ok("v-1"));
    await expect(httpProbe.get(`${worker.url}/health`)).resolves.toEqual({
      status: 503,
      body: "busy",
    });
  });

  it("gives each call a time limit, so an address that never answers cannot hang the deploy", async () => {
    const fetched = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    await httpProbe.get("http://127.0.0.1:9/health");
    const signal: unknown = expect.any(AbortSignal);
    expect(fetched).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:9/health", { signal });
    fetched.mockRestore();
  });

  it("answers status 0 and the reason when nothing is listening", async () => {
    const worker = await serve([ok("v-1")]);
    const { url } = worker;
    await new Promise<void>((resolve) => {
      servers.at(-1)?.close(() => {
        resolve();
      });
    });
    const reply = await httpProbe.get(`${url}/health`);
    expect(reply.status).toBe(0);
    expect(reply.body).not.toBe("");
  });

  it("waits as long as it is told to", async () => {
    const before = performance.now();
    await httpProbe.sleep(60);
    expect(performance.now() - before).toBeGreaterThanOrEqual(50);
  });

  it("says a line on the standard output, with its newline", () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    httpProbe.say("attempt 1");
    expect(write).toHaveBeenCalledExactlyOnceWith("attempt 1\n");
    write.mockRestore();
  });
});

/** The command's surroundings in memory: files by path, and what it wrote. */
const surroundings = (
  files: Readonly<Record<string, string>>,
  replies: readonly Reply[],
): {
  readonly io: Io;
  readonly out: string[];
  readonly err: string[];
  readonly run: ReturnType<typeof scripted>;
} => {
  const out: string[] = [];
  const err: string[] = [];
  const run = scripted(replies);
  return {
    out,
    err,
    run,
    io: {
      read: (path) => {
        const text = files[path];
        if (text === undefined) {
          throw new Error(`ENOENT: no such file, open '${path}'`);
        }
        return text;
      },
      stdout: (text) => {
        out.push(text);
      },
      stderr: (text) => {
        err.push(text);
      },
      probe: run.probe,
    },
  };
};

const deployed = { "out.ndjson": output(session, deploy("v-1", ["svc.acme.workers.dev"])) };

describe("main", () => {
  it("returns 0 and says the version that runs when /health reports the version the deploy made", async () => {
    const world = surroundings(deployed, [ok("v-1")]);
    await expect(main(["--output", "out.ndjson"], {}, world.io)).resolves.toBe(0);
    expect(world.out).toEqual(["https://svc.acme.workers.dev runs version v-1\n"]);
    expect(world.err).toEqual([]);
    expect(world.run.urls).toEqual(["https://svc.acme.workers.dev/health"]);
  });

  it("calls the URL in the output wrangler 4.168.0 wrote for the first real deploy, scheme once", async () => {
    const world = surroundings({ "out.ndjson": output(session, realDeploy) }, [ok(realVersion)]);
    await expect(main(["--output", "out.ndjson"], {}, world.io)).resolves.toBe(0);
    expect(world.run.urls).toEqual([`${realUrl}/health`]);
    expect(world.out).toEqual([`${realUrl} runs version ${realVersion}\n`]);
    expect(world.err).toEqual([]);
  });

  it("reads the output file named by WRANGLER_OUTPUT_FILE_PATH when it is not given --output", async () => {
    const world = surroundings(deployed, [ok("v-1")]);
    await expect(main([], { WRANGLER_OUTPUT_FILE_PATH: "out.ndjson" }, world.io)).resolves.toBe(0);
  });

  it("prefers --output over WRANGLER_OUTPUT_FILE_PATH", async () => {
    const world = surroundings(
      { ...deployed, "other.ndjson": output(deploy("v-9", ["svc.acme.workers.dev"])) },
      [ok("v-1")],
    );
    await expect(
      main(["--output", "out.ndjson"], { WRANGLER_OUTPUT_FILE_PATH: "other.ndjson" }, world.io),
    ).resolves.toBe(0);
  });

  it("calls the address --url gives, as often and as slowly as --attempts and --pause-ms say", async () => {
    const world = surroundings(deployed, [ok("v-0")]);
    const args = ["--output", "out.ndjson", "--url", "http://127.0.0.1:9"];
    await expect(main([...args, "--attempts", "3", "--pause-ms", "7"], {}, world.io)).resolves.toBe(
      1,
    );
    expect(world.run.urls).toEqual([
      "http://127.0.0.1:9/health",
      "http://127.0.0.1:9/health",
      "http://127.0.0.1:9/health",
    ]);
    expect(world.run.sleeps).toEqual([7, 7]);
    expect(world.err).toEqual([
      "smoke-deployment: http://127.0.0.1:9/health is not version v-1 after 3 attempts: reports version v-0, and the deploy made v-1.\n",
    ]);
    expect(world.out).toEqual([]);
  });

  it("returns 1, naming the file, when the output file cannot be read", async () => {
    const world = surroundings({}, [ok("v-1")]);
    await expect(main(["--output", "gone.ndjson"], {}, world.io)).resolves.toBe(1);
    expect(world.err).toEqual([
      "smoke-deployment: gone.ndjson could not be read: ENOENT: no such file, open 'gone.ndjson'\n",
    ]);
    expect(world.run.urls).toEqual([]);
  });

  it("says a reason that is not an Error as text", async () => {
    const world = surroundings({}, [ok("v-1")]);
    // Code that is not ours can throw anything; the command must still say why.
    const reason: unknown = "a plain string";
    const io: Io = {
      ...world.io,
      read: () => {
        throw reason;
      },
    };
    await expect(main(["--output", "x.ndjson"], {}, io)).resolves.toBe(1);
    expect(world.err).toEqual(["smoke-deployment: x.ndjson could not be read: a plain string\n"]);
  });

  it("returns 1 when the output file has no deploy entry", async () => {
    const world = surroundings({ "out.ndjson": output(session) }, [ok("v-1")]);
    await expect(main(["--output", "out.ndjson"], {}, world.io)).resolves.toBe(1);
    expect(world.err).toEqual([
      "smoke-deployment: The wrangler output has no deploy entry. Did wrangler deploy run with WRANGLER_OUTPUT_FILE_PATH set?\n",
    ]);
  });

  it.each([["--help"], ["-h"]])(
    "prints the usage on the standard output for %s and returns 0",
    async (flag) => {
      const world = surroundings(deployed, []);
      await expect(main([flag], {}, world.io)).resolves.toBe(0);
      expect(world.out).toHaveLength(1);
      expect(world.out[0]).toContain("Usage: service-kit smoke-deployment");
      expect(world.out[0]).toContain("It tries 30 times, 3000 ms apart");
      expect(world.err).toEqual([]);
    },
  );

  it.each([
    {
      says: "an option it does not know",
      args: ["--nope"],
      env: {},
      message: "Unknown option '--nope'",
    },
    {
      says: "no output file",
      args: ["--url", "http://127.0.0.1:9"],
      env: {},
      message: "Pass --output <file> or set WRANGLER_OUTPUT_FILE_PATH.",
    },
    {
      says: "an empty WRANGLER_OUTPUT_FILE_PATH",
      args: [],
      env: { WRANGLER_OUTPUT_FILE_PATH: "" },
      message: "Pass --output <file> or set WRANGLER_OUTPUT_FILE_PATH.",
    },
    {
      says: "--attempts 0",
      args: ["--output", "out.ndjson", "--attempts", "0"],
      env: {},
      message: '--attempts must be a whole number of at least 1, not "0".',
    },
    {
      says: "--pause-ms -1",
      args: ["--output", "out.ndjson", "--pause-ms=-1"],
      env: {},
      message: '--pause-ms must be a whole number of at least 0, not "-1".',
    },
  ])(
    "returns 2, with the reason and the usage on the standard error, for $says",
    async ({ args, env, message }) => {
      const world = surroundings(deployed, [ok("v-1")]);
      await expect(main(args, env, world.io)).resolves.toBe(2);
      expect(world.out).toEqual([]);
      expect(world.err).toHaveLength(1);
      expect(world.err[0]).toContain(message);
      expect(world.err[0]).toContain("\n\nUsage: service-kit smoke-deployment");
      expect(world.run.urls).toEqual([]);
    },
  );

  it("accepts --pause-ms 0, which is no wait at all", async () => {
    const world = surroundings(deployed, [ok("v-0"), ok("v-1")]);
    await expect(
      main(["--output", "out.ndjson", "--pause-ms", "0", "--attempts", "2"], {}, world.io),
    ).resolves.toBe(0);
    expect(world.run.sleeps).toEqual([0]);
  });
});

describe("the smoke-deployment run, as the CLI calls it", () => {
  it("calls the address, and says on stdout the version that runs there", async () => {
    const worker = await serve([ok("v-1")]);
    const ran = await captured(() =>
      runSmokeDeployment(["--output", written("v-1"), "--url", worker.url, ...quick]),
    );
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain(`${worker.url} runs version v-1\n`);
    expect(ran.stderr).toBe("");
    expect(worker.calls()).toBe(1);
  });

  it("reads the output file the environment of the process names", async () => {
    const worker = await serve([ok("v-1")]);
    vi.stubEnv("WRANGLER_OUTPUT_FILE_PATH", written("v-1"));
    const ran = await captured(() => runSmokeDeployment(["--url", worker.url, ...quick]));
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain(`${worker.url} runs version v-1\n`);
  });

  it("says on stderr, naming the file, that it cannot be read, and returns 1", async () => {
    const ran = await captured(() =>
      runSmokeDeployment(["--output", join(tmpdir(), "no-such-wrangler-output.ndjson")]),
    );
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toMatch(
      /^smoke-deployment: .*no-such-wrangler-output\.ndjson could not be read: .*ENOENT/u,
    );
  });

  it("names the version it expected on stderr when the Worker keeps reporting another", async () => {
    const worker = await serve([ok("v-0")]);
    const ran = await captured(() =>
      runSmokeDeployment(["--output", written("v-1"), "--url", worker.url, ...quick]),
    );
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("v-1");
    expect(ran.stderr).toContain("v-0");
  });

  it("prints its usage for --help", async () => {
    const ran = await captured(() => runSmokeDeployment(["--help"]));
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain("Usage: service-kit smoke-deployment");
    expect(ran.stderr).toBe("");
  });
});
