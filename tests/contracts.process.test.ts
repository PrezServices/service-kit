import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cliMain, writeStubConfig } from "./support/cli.ts";
import { createContractStub } from "./support/contract-stub.ts";
import {
  contractOf,
  contractText,
  created,
  type Event,
  ledgerRead,
  type ReadOf,
  self,
  subscriptionsFor,
  wranglerFor,
} from "./support/contracts-run.ts";

/**
 * The command as `service-kit contracts check` and `service-kit contracts live` run it: a real process, the real
 * files of a service, a registry file, and a real HTTP server for each registered service that
 * answers `GET /contract` to the dev key of `.dev.vars.example`, as the contract stub of the journeys
 * does. The servers live in this process, so the script is run asynchronously.
 */
/** The dev key a developer copies from `.dev.vars.example`, the one the journeys give the Worker. */
const devKey = /^CONTRACT_READ_KEY=(.+)$/mu.exec(
  readFileSync(join(import.meta.dirname, "fixtures", "service", ".dev.vars.example"), "utf8"),
)?.[1];
if (devKey === undefined) {
  throw new Error(".dev.vars.example has no CONTRACT_READ_KEY.");
}

/** A registered service, answering on a local port with the contract of its files. */
interface Peer {
  readonly name: string;
  readonly url: string;
  readonly server: Server;
  /** The requests it was asked, as a path and the Authorization header. */
  readonly asked: { path: string; authorization: string | undefined }[];
}

/** What the registry lists for a service. */
interface Registered {
  readonly name: string;
  readonly urls: Readonly<Record<string, string>>;
}

interface Rig {
  /** The folder holding this service, the checkouts of others, and the registry. */
  readonly base: string;
  /** This service's folder. */
  readonly root: string;
  /** The registry file `REGISTRY_FILE` names. */
  readonly registry: string;
  readonly peers: Peer[];
  /** This service's own stub, which the registry lists for it. It is there to show it is never asked. */
  readonly own: Peer | undefined;
}

const rigs: Rig[] = [];

afterEach(async () => {
  await Promise.all(
    rigs.splice(0).map(async (made) => {
      const stubs = [...made.peers, ...(made.own === undefined ? [] : [made.own])];
      await Promise.all(stubs.map((stub) => stop(stub)));
      rmSync(made.base, { recursive: true, force: true });
    }),
  );
});

const stop = (peer: Peer): Promise<void> =>
  new Promise((resolve) => {
    if (!peer.server.listening) {
      resolve();
      return;
    }
    peer.server.close(() => {
      resolve();
    });
    peer.server.closeAllConnections();
  });

interface PeerSetup {
  readonly name: string;
  readonly events?: readonly Event[];
  readonly reads?: readonly ReadOf[];
  /** Whether the registry lists it. */
  readonly registered?: boolean;
  /** The stages the registry gives it a URL for. */
  readonly stages?: readonly ("production" | "dev")[];
}

interface Setup {
  /** What this service publishes. */
  readonly events?: readonly Event[];
  /** What this service reads. */
  readonly reads?: readonly ReadOf[];
  /** The subscribers this service has a binding and an entry for. */
  readonly subscribers?: readonly string[];
  readonly peers?: readonly PeerSetup[];
  /** The `contract.json` of a checkout of another service next to this one, by name. */
  readonly checkouts?: Readonly<Record<string, readonly Event[]>>;
  /** Whether the registry lists this service, as it does for a service that was registered first. */
  readonly selfRegistered?: boolean;
}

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

/** Starts the stub of one service, and says what the registry lists for it, if it lists it. */
const startPeer = async (
  base: string,
  { name, events = [], reads = [], registered = true, stages = ["production"] }: PeerSetup,
): Promise<{ peer: Peer; listed: Registered | undefined }> => {
  const readsFile = join(base, "stubs", `${name}-reads.json`);
  const eventsFile = join(base, "stubs", `${name}-events.json`);
  writeFileSync(readsFile, JSON.stringify(reads));
  writeFileSync(eventsFile, JSON.stringify(contractOf(events, []).events));
  const server = createContractStub({ service: name, readsFile, eventsFile, key: devKey });
  const asked: Peer["asked"] = [];
  server.prependListener("request", (request) => {
    asked.push({ path: request.url ?? "", authorization: request.headers.authorization });
  });
  const url = `http://127.0.0.1:${String(await listen(server))}`;
  return {
    peer: { name, url, server, asked },
    listed: registered
      ? {
          name,
          urls: Object.fromEntries(
            stages.map((stage) => [stage, stage === "production" ? url : `${url}/dev`]),
          ),
        }
      : undefined,
  };
};

const rig = async ({
  events = [
    { type: created, versions: [1] },
    { type: "example.item.changed", versions: [1] },
  ],
  reads = [],
  subscribers = [],
  peers = [],
  checkouts = {},
  selfRegistered = true,
}: Setup = {}): Promise<Rig> => {
  const base = mkdtempSync(join(tmpdir(), "contracts-process-"));
  const root = join(base, self);
  mkdirSync(join(root, "contract", "generated"), { recursive: true });
  writeStubConfig(root);
  mkdirSync(join(base, "stubs"), { recursive: true });
  writeFileSync(join(root, "wrangler.jsonc"), wranglerFor(subscribers));
  writeFileSync(join(root, "subscriptions.json"), subscriptionsFor(subscribers));
  writeFileSync(join(root, "contract", "generated", "contract.json"), contractText(events, reads));
  for (const [name, published] of Object.entries(checkouts)) {
    mkdirSync(join(base, name, "contract", "generated"), { recursive: true });
    writeFileSync(
      join(base, name, "contract", "generated", "contract.json"),
      contractText(published),
    );
  }
  const started = await Promise.all(peers.map((setup) => startPeer(base, setup)));
  const own = selfRegistered ? await startPeer(base, { name: self }) : undefined;
  const registry = join(base, "services.json");
  writeFileSync(
    registry,
    JSON.stringify({
      services: [...(own === undefined ? [] : [own]), ...started].flatMap(({ listed }) =>
        listed === undefined ? [] : [listed],
      ),
    }),
  );
  const made: Rig = {
    base,
    root,
    registry,
    peers: started.map(({ peer }) => peer),
    own: own?.peer,
  };
  rigs.push(made);
  return made;
};

interface Ran {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The environment of a run that has the dev key and the registry file, as a developer's does. */
const withKey = (made: Rig): Record<string, string> => ({
  CONTRACT_READ_KEY: devKey,
  REGISTRY_FILE: made.registry,
});

const run = (
  made: Rig,
  args: readonly string[],
  env: Readonly<Record<string, string>> = withKey(made),
  path: readonly string[] = [],
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliMain, "contracts", ...args, "--root", made.root], {
      cwd: made.root,
      // No other variable, so nothing a developer has set can reach a test.
      env: { PATH: [...path, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), ...env },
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

const posted = "ledger.entry.posted";
const ledger: PeerSetup = { name: "ledger", events: [{ type: posted, versions: [1, 2] }] };
const readsLedger: readonly ReadOf[] = [ledgerRead];
const calendar = (reads: readonly ReadOf[]): PeerSetup => ({ name: "calendar", reads });
const readsCreated: ReadOf = { publisher: self, type: created, version: 1 };

/** The environment of a run that has the registry file and no contract key, as a developer's can. */
const withoutKey = (made: Rig): Record<string, string> => ({ REGISTRY_FILE: made.registry });

/** A `gh` on the PATH that fails, and says in its error what it was signed in with, as a tool that leaks would. */
const leakyGh = (made: Rig): string => {
  const dir = join(made.base, "bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "gh");
  writeFileSync(path, '#!/bin/sh\nprintf "gh: HTTP 401 for token %s\\n" "$GH_TOKEN" >&2\nexit 1\n');
  chmodSync(path, 0o755);
  return dir;
};

describe("service-kit contracts live, as a process, over real HTTP", () => {
  it("passes the subscriber gate when the publisher serves the version this service reads", async () => {
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    expect(await run(made, ["live"])).toEqual({
      status: 0,
      stdout: `contracts: ledger serves ${posted} v2\ncontracts: ok (1 passed, 0 skipped)\n`,
      stderr: "",
    });
    expect(made.peers[0]?.asked).toEqual([
      { path: "/contract", authorization: `Bearer ${devKey}` },
    ]);
  });

  it("fails the subscriber gate, naming the publisher, for a version it does not serve yet", async () => {
    const made = await rig({ reads: [{ ...ledgerRead, version: 3 }], peers: [ledger] });
    expect(await run(made, ["live"])).toEqual({
      status: 1,
      stdout: "",
      stderr: `ledger does not serve ${posted} v3 yet; it serves v1, v2. Deploy ledger first.\ncontracts: FAIL (1 problem)\n`,
    });
  });

  it("fails the subscriber gate for a type the publisher does not publish", async () => {
    const made = await rig({
      reads: [{ publisher: "ledger", type: "ledger.entry.voided", version: 1 }],
      peers: [ledger],
    });
    expect(await run(made, ["live"])).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "ledger does not publish ledger.entry.voided. Deploy ledger first.\ncontracts: FAIL (1 problem)\n",
    });
  });

  it("passes the publisher gate when each subscriber that reads this service has its binding and entry", async () => {
    const made = await rig({
      subscribers: ["calendar"],
      peers: [calendar([readsCreated])],
    });
    expect(await run(made, ["live"])).toEqual({
      status: 0,
      stdout: `contracts: calendar reads ${created} v1, still served; binding present\ncontracts: ok (1 passed, 0 skipped)\n`,
      stderr: "",
    });
  });

  it("fails the publisher gate for a version that is removed while a subscriber still reads it", async () => {
    const made = await rig({
      events: [{ type: created, versions: [2] }],
      subscribers: ["calendar"],
      peers: [calendar([readsCreated])],
    });
    const ran = await run(made, ["live"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      `${created} v1 is still read by calendar. Keep it until calendar reads a newer version.\n`,
    );
  });

  it("fails the publisher gate for a type that is removed while a subscriber still reads it", async () => {
    const made = await rig({
      events: [{ type: "example.item.changed", versions: [1] }],
      subscribers: ["calendar"],
      peers: [calendar([readsCreated])],
    });
    const ran = await run(made, ["live"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      `${created} is still read by calendar. Keep it until calendar stops reading it.\n`,
    );
  });

  it("fails the publisher gate for a subscriber that reads this service and has no producer binding", async () => {
    const made = await rig({ peers: [calendar([readsCreated])] });
    const ran = await run(made, ["live"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      `calendar reads ${created} from this service, but there is no producer binding for calendar. Add the binding and redeploy.\n`,
    );
    expect(ran.stderr.endsWith("contracts: FAIL (2 problems)\n")).toBe(true);
  });

  it("fails the publisher gate for a binding of a subscriber that no longer reads this service", async () => {
    const made = await rig({ subscribers: ["calendar"], peers: [calendar([])] });
    const ran = await run(made, ["live"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain(
      "Producer binding for calendar is extra; calendar no longer reads this service. Remove the binding and redeploy.\n",
    );
  });

  it("fails naming the service when it cannot be reached", async () => {
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    const peer = made.peers[0];
    if (peer === undefined) {
      throw new Error("No peer.");
    }
    await stop(peer);
    const ran = await run(made, ["live"]);
    expect(ran.status).toBe(1);
    expect(ran.stderr).toMatch(
      /^Cannot read the contract of ledger at http:\/\/127\.0\.0\.1:\d+\/contract: connect ECONNREFUSED 127\.0\.0\.1:\d+\.\ncontracts: FAIL \(1 problem\)\n$/u,
    );
  });

  it("fails, saying to add this service to services.json, when the registry does not list it", async () => {
    const made = await rig({
      selfRegistered: false,
      reads: readsLedger,
      subscribers: ["calendar"],
      peers: [ledger, calendar([readsCreated])],
    });
    expect(await run(made, ["live"])).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "example-service is not in services.json in acme/registry. Add it there first.\ncontracts: FAIL (1 problem)\n",
    });
    expect(made.peers.map(({ asked }) => asked)).toEqual([[], []]);
  });

  it("passes for a service that reads its own events, from its own contract file, and never asks itself", async () => {
    const made = await rig({ reads: [readsCreated, ledgerRead], peers: [ledger] });
    expect(await run(made, ["live"])).toEqual({
      status: 0,
      stdout: `contracts: ${self} serves ${created} v1\ncontracts: ledger serves ${posted} v2\ncontracts: ok (2 passed, 0 skipped)\n`,
      stderr: "",
    });
    expect(made.own?.asked).toEqual([]);
  });

  it("fails for a service that reads a version of its own events it does not serve", async () => {
    const made = await rig({ reads: [{ ...readsCreated, version: 2 }], peers: [ledger] });
    expect(await run(made, ["live"])).toEqual({
      status: 1,
      stdout: "",
      stderr: `${self} does not serve ${created} v2 yet; it serves v1. Deploy ${self} first.\ncontracts: FAIL (1 problem)\n`,
    });
    expect(made.own?.asked).toEqual([]);
  });

  it("fails naming a publisher that is not in the registry", async () => {
    const made = await rig({ reads: readsLedger, peers: [{ ...ledger, registered: false }] });
    expect(await run(made, ["live"])).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "ledger is not in services.json in acme/registry. Add it there first.\ncontracts: FAIL (1 problem)\n",
    });
  });

  it("skips a publisher that has no URL for the stage, and reads nothing from it", async () => {
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    expect(await run(made, ["live", "--stage", "dev"])).toEqual({
      status: 0,
      stdout:
        "contracts: SKIP ledger: no dev URL in services.json.\ncontracts: ok (0 passed, 1 skipped)\n",
      stderr: "",
    });
    expect(made.peers[0]?.asked).toEqual([]);
  });

  it("marks each failure and ends with what to do when it runs after a deploy", async () => {
    const made = await rig({ reads: [{ ...ledgerRead, version: 3 }], peers: [ledger] });
    expect(await run(made, ["live", "--after-deploy"])).toEqual({
      status: 1,
      stdout: "",
      stderr: [
        `After deploy: ledger does not serve ${posted} v3 yet; it serves v1, v2. Deploy ledger first.`,
        "contracts: FAIL (1 problem)",
        "Redeploy the previous version or deploy ledger.",
        "",
      ].join("\n"),
    });
  });

  it("fails naming REGISTRY_TOKEN, and starts no request, in CI without it", async () => {
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    const ran = await run(made, ["live"], { CONTRACT_READ_KEY: devKey, GITHUB_ACTIONS: "true" });
    expect(ran).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "REGISTRY_TOKEN is not set, so services.json in acme/registry cannot be read. Add it as a repository secret: a fine-grained token with Contents read on acme/registry only.\ncontracts: FAIL (1 problem)\n",
    });
    expect(made.peers[0]?.asked).toEqual([]);
  });

  it("fails naming CONTRACT_READ_KEY when it is not set", async () => {
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    const ran = await run(made, ["live"], { REGISTRY_FILE: made.registry });
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain("CONTRACT_READ_KEY is not set, so no contract can be read.");
    expect(made.peers[0]?.asked).toEqual([]);
  });

  it("exits 2 with the usage for an option it does not know", async () => {
    const made = await rig();
    const ran = await run(made, ["live", "--force"]);
    expect(ran.status).toBe(2);
    expect(ran.stderr).toContain("Usage: service-kit contracts check|live");
  });
});

describe("service-kit contracts check, as a process, with the checkout of a publisher", () => {
  it("gives the live verdict from ../<publisher> when there is no key, and says it did not run the publisher gate", async () => {
    const made = await rig({
      reads: [{ ...ledgerRead, version: 3 }],
      checkouts: { ledger: [{ type: posted, versions: [1, 2] }] },
    });
    const ran = await run(made, ["check"], withoutKey(made));
    expect(ran).toEqual({
      status: 1,
      stdout: "contracts: SKIP publisher gate: no CONTRACT_READ_KEY.\n",
      stderr: `ledger does not serve ${posted} v3 yet; it serves v1, v2. Deploy ledger first.\ncontracts: FAIL (1 problem)\n`,
    });
  });

  it("passes from ../<publisher> when the checkout serves the version", async () => {
    const made = await rig({
      reads: readsLedger,
      checkouts: { ledger: [{ type: posted, versions: [1, 2] }] },
    });
    expect(await run(made, ["check"], withoutKey(made))).toEqual({
      status: 0,
      stdout: `contracts: ledger serves ${posted} v2\ncontracts: SKIP publisher gate: no CONTRACT_READ_KEY.\ncontracts: ok (1 passed, 1 skipped)\n`,
      stderr: "",
    });
  });

  it("gives the same verdict live and from the checkout", async () => {
    const reads = [{ ...ledgerRead, version: 3 }];
    const checkout = await rig({
      reads,
      checkouts: { ledger: [{ type: posted, versions: [1, 2] }] },
    });
    const live = await rig({ reads, peers: [ledger] });
    const fromCheckout = await run(checkout, ["check"], withoutKey(checkout));
    const fromLive = await run(live, ["check"]);
    expect(fromCheckout.status).toBe(fromLive.status);
    expect(fromCheckout.stderr).toBe(fromLive.stderr);
  });

  it("fails, saying to add this service to services.json, when it has the key and the registry does not list it", async () => {
    const made = await rig({ selfRegistered: false, reads: readsLedger, peers: [ledger] });
    expect(await run(made, ["check"])).toEqual({
      status: 1,
      stdout: "",
      stderr:
        "example-service is not in services.json in acme/registry. Add it there first.\ncontracts: FAIL (1 problem)\n",
    });
    expect(made.peers[0]?.asked).toEqual([]);
  });

  it("passes with no key and no registry for a service the registry does not list, which make verify needs", async () => {
    const made = await rig({
      selfRegistered: false,
      reads: readsLedger,
      checkouts: { ledger: [{ type: posted, versions: [1, 2] }] },
    });
    expect(await run(made, ["check"], {})).toEqual({
      status: 0,
      stdout: `contracts: ledger serves ${posted} v2\ncontracts: SKIP publisher gate: no CONTRACT_READ_KEY.\ncontracts: ok (1 passed, 1 skipped)\n`,
      stderr: "",
    });
  });

  it("goes by its own contract file for a read of its own events, with the key or without", async () => {
    const made = await rig({ reads: [readsCreated] });
    const own = `contracts: ${self} serves ${created} v1\n`;
    expect(await run(made, ["check"], withoutKey(made))).toEqual({
      status: 0,
      stdout: `${own}contracts: SKIP publisher gate: no CONTRACT_READ_KEY.\ncontracts: ok (1 passed, 1 skipped)\n`,
      stderr: "",
    });
    expect(await run(made, ["check"])).toEqual({
      status: 0,
      stdout: `${own}contracts: ok (1 passed, 0 skipped)\n`,
      stderr: "",
    });
    expect(made.own?.asked).toEqual([]);
  });

  it("skips a publisher with neither a live contract nor a checkout", async () => {
    const made = await rig({ reads: readsLedger });
    expect(await run(made, ["check"], withoutKey(made))).toEqual({
      status: 0,
      stdout:
        "contracts: SKIP ledger: no live contract and no checkout at ../ledger.\ncontracts: SKIP publisher gate: no CONTRACT_READ_KEY.\ncontracts: ok (0 passed, 2 skipped)\n",
      stderr: "",
    });
  });

  it("reads the registered services live when it has the key, and runs the publisher gate", async () => {
    const made = await rig({ subscribers: ["calendar"], peers: [calendar([readsCreated])] });
    expect(await run(made, ["check"])).toEqual({
      status: 0,
      stdout: `contracts: calendar reads ${created} v1, still served; binding present\ncontracts: ok (1 passed, 0 skipped)\n`,
      stderr: "",
    });
    expect(made.peers[0]?.asked).toEqual([
      { path: "/contract", authorization: `Bearer ${devKey}` },
    ]);
  });
});

describe("service-kit contracts and the secrets it holds", () => {
  it("never prints the contract key or the registry token, with the debug output of Node and gh switched on", async () => {
    const registryToken = "reg-token-9f3a7c1e5b2d";
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    const ran = await run(
      made,
      ["live"],
      {
        CONTRACT_READ_KEY: devKey,
        REGISTRY_TOKEN: registryToken,
        NODE_DEBUG: "undici,fetch,http,net,tls",
        GH_DEBUG: "api",
      },
      [leakyGh(made)],
    );
    expect(ran.status).toBe(1);
    expect(ran.stderr).toContain("Cannot read services.json: ");
    expect(ran.stderr).toContain("gh: HTTP 401 for token [redacted]");
    for (const secret of [devKey, registryToken]) {
      expect(ran.stdout).not.toContain(secret);
      expect(ran.stderr).not.toContain(secret);
    }
  });

  it("never prints the contract key in the debug output of Node for a request that went out with it", async () => {
    const made = await rig({ reads: readsLedger, peers: [ledger] });
    const ran = await run(made, ["live"], {
      ...withKey(made),
      NODE_DEBUG: "undici,fetch,http,net,tls",
    });
    expect(ran.status).toBe(0);
    expect(made.peers[0]?.asked).toEqual([
      { path: "/contract", authorization: `Bearer ${devKey}` },
    ]);
    // The debug output is there, so the switch was on, and the key is not in it.
    expect(ran.stderr).toMatch(/NET \d+:/u);
    expect(ran.stdout + ran.stderr).not.toContain(devKey);
  });
});
