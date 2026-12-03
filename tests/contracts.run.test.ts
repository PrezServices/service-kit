import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run as runContracts } from "../src/gates/contracts.ts";
import { captured } from "./support/capture.ts";
import { registryRepository, writeStubConfig } from "./support/cli.ts";
import { createContractStub } from "./support/contract-stub.ts";
import {
  contractOf,
  contractText,
  ledgerRead,
  published,
  self,
  subscriptionsFor,
  wranglerFor,
} from "./support/contracts-run.ts";

/**
 * The command as the CLI calls it, in this process: `run(argv, root)` with a root that is not the working
 * folder, the registry in a file, and a real HTTP server for the service it reads.
 */

const readKey = "run-test-key";
const posted = "ledger.entry.posted";
const servedByLedger = [{ type: posted, versions: [1, 2] }];

const folders: string[] = [];
const servers: Server[] = [];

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
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** Starts the stub of `ledger`, which serves the types above, and answers with its URL. */
const startLedger = async (base: string): Promise<string> => {
  const readsFile = join(base, "ledger-reads.json");
  const eventsFile = join(base, "ledger-events.json");
  writeFileSync(readsFile, "[]");
  writeFileSync(eventsFile, JSON.stringify(contractOf(servedByLedger, []).events));
  const server = createContractStub({ service: "ledger", readsFile, eventsFile, key: readKey });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server did not listen on a port.");
  }
  return `http://127.0.0.1:${String(address.port)}`;
};

interface Rig {
  /** This service's folder, which is not the working folder. */
  readonly root: string;
  /** The folder that holds it, the checkouts of other services and the registry. */
  readonly base: string;
}

/** A service that reads `ledger`, and a registry file that lists `ledger` and, when asked, the service itself. */
const rig = async ({ listsSelf = true }: { readonly listsSelf?: boolean } = {}): Promise<Rig> => {
  const base = mkdtempSync(join(tmpdir(), "contracts-run-"));
  folders.push(base);
  const root = join(base, self);
  mkdirSync(join(root, "contract", "generated"), { recursive: true });
  writeStubConfig(root);
  writeFileSync(join(root, "wrangler.jsonc"), wranglerFor([]));
  writeFileSync(join(root, "subscriptions.json"), subscriptionsFor([]));
  writeFileSync(
    join(root, "contract", "generated", "contract.json"),
    contractText(published, [ledgerRead]),
  );
  const ledger = await startLedger(base);
  const registry = join(base, "services.json");
  writeFileSync(
    registry,
    JSON.stringify({
      services: [
        ...(listsSelf ? [{ name: self, urls: { production: "http://127.0.0.1:9" } }] : []),
        { name: "ledger", urls: { production: ledger } },
      ],
    }),
  );
  vi.stubEnv("REGISTRY_FILE", registry);
  vi.stubEnv("CONTRACT_READ_KEY", readKey);
  return { root, base };
};

describe("the contracts run, as the CLI calls it", () => {
  it("reads the registry and the contract of ledger, and passes when ledger serves what this service reads", async () => {
    const { root } = await rig();
    const ran = await captured(() => runContracts(["live"], root));
    expect(ran).toEqual({
      code: 0,
      stdout: `contracts: ledger serves ${posted} v2\ncontracts: ok (1 passed, 0 skipped)\n`,
      stderr: "",
    });
  });

  it("names the registry repository of the kit config of the root, when the registry does not list the service", async () => {
    const { root } = await rig({ listsSelf: false });
    const ran = await captured(() => runContracts(["live"], root));
    expect(ran).toEqual({
      code: 1,
      stdout: "",
      stderr: `${self} is not in services.json in ${registryRepository}. Add it there first.\ncontracts: FAIL (1 problem)\n`,
    });
  });

  it("reads the checkout of ledger next to the root when it has no key, and says it skipped the publisher gate", async () => {
    const { root, base } = await rig();
    vi.stubEnv("CONTRACT_READ_KEY", "");
    mkdirSync(join(base, "ledger", "contract", "generated"), { recursive: true });
    writeFileSync(
      join(base, "ledger", "contract", "generated", "contract.json"),
      contractText(servedByLedger),
    );
    const ran = await captured(() => runContracts(["check"], root));
    expect(ran).toEqual({
      code: 0,
      stdout: `contracts: ledger serves ${posted} v2\ncontracts: SKIP publisher gate: no CONTRACT_READ_KEY.\ncontracts: ok (1 passed, 1 skipped)\n`,
      stderr: "",
    });
  });
});
