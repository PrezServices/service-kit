import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Route } from "../src/core/schemas/route.ts";
import { run } from "../src/gates/smoke.ts";
import { startBuiltWorker } from "../src/lib/built-worker.ts";
import { type KitConfig, loadKitConfig } from "../src/lib/kit-config.ts";
import { captured } from "./support/capture.ts";
import { exampleApi, keylessContract, routes } from "./support/example-api.ts";

vi.mock("../src/lib/built-worker.ts", () => ({ startBuiltWorker: vi.fn() }));
vi.mock("../src/lib/kit-config.ts", () => ({ loadKitConfig: vi.fn() }));

const key = "dev-contract-read-key";

/** The refusal of the example service's contract route, which sets `ownKey`. */
const refusal = { error: { code: "unauthorized", message: "A contract read key is required." } };

const bundle = { events: [], api: { openapi: "3.1.0" }, subscriptions: [], reads: [] };

const servedContract = { service: "example-service", version: "v1", ...bundle };

const configOf = (contract: Route): KitConfig => ({
  api: { ...exampleApi, routes: { health: routes.health, contract } },
  events: {
    title: "example-service events",
    schemas: {},
    versions: {},
    older: {},
    publishedFolder: "contract/published",
  },
  smoke: {
    secrets: { EXAMPLE_WEBHOOK_SECRET: "local-example-webhook-secret" },
    scenario: () => Promise.resolve([]),
  },
});

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** What a stand-in for the built worker answers to `GET /contract`, given what the caller sent. */
type ContractAnswer = (entry: string, authorization: string | undefined) => Answer;

/** The contract of a worker that holds the key: a public caller needs it, an internal caller does not. */
const keyedWorker: ContractAnswer = (entry, authorization) =>
  entry === "internal" || authorization === `Bearer ${key}`
    ? { status: 200, body: servedContract }
    : { status: 401, body: refusal };

/** What a worker that holds no key answers: everyone reads the contract. */
const opened = (): Answer => ({ status: 200, body: servedContract });

/** The contract of a worker that holds no key. */
const openWorker: ContractAnswer = opened;

const servers: Server[] = [];
const folders: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

beforeEach(() => {
  // `wrangler d1 migrations apply` is the one command the gate runs besides the worker.
  vi.stubEnv("WRANGLER_BIN", "/usr/bin/true");
});

/**
 * Stands in for the built worker: answers `/public/health` and `/<entry>/contract`, and records the
 * `authorization` header of each call to `/public/contract`, in order. The gate starts it through
 * `startBuiltWorker`, which hands it the secrets the gate wrote.
 */
const standIn = async (contract: ContractAnswer) => {
  const sent: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    const [, entry = "", path = ""] = (request.url ?? "").split("/");
    const authorization = request.headers.authorization;
    let answer: Answer = { status: 404, body: { error: "no such route" } };
    if (path === "health") {
      answer = { status: 200, body: { status: "ok", version: "v1" } };
    } else if (path === "contract") {
      if (entry === "public") {
        sent.push(authorization);
      }
      answer = contract(entry, authorization);
    }
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(JSON.stringify(answer.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The stand-in worker has no port.");
  }
  vi.mocked(startBuiltWorker).mockResolvedValue({
    url: `http://127.0.0.1:${address.port}`,
    stop: () => Promise.resolve(),
  });
  return {
    sent,
    secretsGiven: (): unknown => vi.mocked(startBuiltWorker).mock.calls[0]?.[1]?.secrets,
  };
};

/** A service folder with the contract bundle the gate compares `GET /contract` with, and `files`. */
const serviceWith = async (files: Readonly<Record<string, string>> = {}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "smoke-test-"));
  folders.push(root);
  await mkdir(join(root, "contract", "generated"), { recursive: true });
  await writeFile(join(root, "contract", "generated", "contract.json"), JSON.stringify(bundle));
  await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(root, name), text)));
  return root;
};

const smokeOf = (contract: Route, root: string) => {
  vi.mocked(loadKitConfig).mockResolvedValue(configOf(contract));
  return captured(() => run([], root));
};

const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

describe("the smoke of a service whose contract route sets ownKey", () => {
  const devVars = `EXAMPLE_WEBHOOK_SECRET=local\nCONTRACT_READ_KEY=${key}\n`;

  it("hands the key of .dev.vars.example to the worker and reads the contract with it, without it and with a wrong one", async () => {
    const worker = await standIn(keyedWorker);
    const root = await serviceWith({ ".dev.vars.example": devVars });
    const ran = await smokeOf(routes.contract, root);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(lines(ran.stdout)).toEqual([
      "PASS GET /health (health) as a public caller answered 200, expected 200",
      '     health body {"status":"ok","version":"v1"}',
      "PASS GET /contract (contract) as a public caller answered 401, expected 401",
      "PASS GET /contract (contract) as a public caller with the contract read key answered 200, expected 200",
      "PASS GET /contract (contract) as a public caller with a wrong key answered 401, expected 401",
      "PASS GET /contract (contract) as an internal caller with no key answered 200, expected 200",
      "smoke: 5 checks passed against the built worker",
    ]);
    expect(worker.sent).toEqual([undefined, `Bearer ${key}`, `Bearer ${key}-no`]);
    expect(worker.secretsGiven()).toEqual({
      EXAMPLE_WEBHOOK_SECRET: "local-example-webhook-secret",
      CONTRACT_READ_KEY: key,
    });
  });

  it("fails when the worker lets a public caller read the contract with no key", async () => {
    await standIn(openWorker);
    const root = await serviceWith({ ".dev.vars.example": devVars });
    const ran = await smokeOf(routes.contract, root);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("GET /contract (contract) as a public caller answered 200");
    expect(ran.stderr).toContain("GET /contract (contract) as a public caller with a wrong key");
  });

  it("fails when the worker refuses a public caller with a message other than the route's", async () => {
    await standIn((entry, authorization) =>
      entry === "public" && authorization !== `Bearer ${key}`
        ? { status: 401, body: { error: { code: "unauthorized", message: "No." } } }
        : { status: 200, body: servedContract },
    );
    const root = await serviceWith({ ".dev.vars.example": devVars });
    const ran = await smokeOf(routes.contract, root);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("answered a body the contract refuses");
  });

  it("refuses a .dev.vars.example that has no CONTRACT_READ_KEY line, before it starts a worker", async () => {
    await standIn(keyedWorker);
    const root = await serviceWith({ ".dev.vars.example": "EXAMPLE_WEBHOOK_SECRET=local\n" });
    await expect(smokeOf(routes.contract, root)).rejects.toThrow(
      ".dev.vars.example has no CONTRACT_READ_KEY line.",
    );
    expect(startBuiltWorker).not.toHaveBeenCalled();
  });
});

describe("the smoke of a service whose contract route sets no ownKey", () => {
  it("reads the contract with no key, passes no CONTRACT_READ_KEY to the worker, and reads no .dev.vars.example", async () => {
    const worker = await standIn(openWorker);
    const root = await serviceWith();
    const ran = await smokeOf(keylessContract, root);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(lines(ran.stdout)).toEqual([
      "PASS GET /health (health) as a public caller answered 200, expected 200",
      '     health body {"status":"ok","version":"v1"}',
      "PASS GET /contract (contract) as a public caller answered 200, expected 200",
      "PASS GET /contract (contract) as a public caller with no key answered 200, expected 200",
      "PASS GET /contract (contract) as an internal caller with no key answered 200, expected 200",
      "smoke: 4 checks passed against the built worker",
    ]);
    expect(worker.sent).toEqual([undefined, undefined]);
    expect(worker.secretsGiven()).toEqual({
      EXAMPLE_WEBHOOK_SECRET: "local-example-webhook-secret",
    });
  });

  it("does not need CONTRACT_READ_KEY in a .dev.vars.example that has other lines", async () => {
    await standIn(openWorker);
    const root = await serviceWith({ ".dev.vars.example": "EXAMPLE_WEBHOOK_SECRET=local\n" });
    const ran = await smokeOf(keylessContract, root);
    expect(ran.code).toBe(0);
  });

  it("fails when the worker refuses a public caller who sends no key", async () => {
    await standIn(keyedWorker);
    const root = await serviceWith();
    const ran = await smokeOf(keylessContract, root);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain("GET /contract (contract) as a public caller answered 401: ");
    expect(ran.stdout).toContain(
      "FAIL GET /contract (contract) as a public caller answered 401, expected 200",
    );
  });

  it("fails when the worker answers 200 with a body that is not the contract of the service", async () => {
    await standIn((entry) =>
      entry === "public" ? { status: 200, body: { service: "example-service" } } : opened(),
    );
    const root = await serviceWith();
    const ran = await smokeOf(keylessContract, root);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(
      "GET /contract (contract) as a public caller with no key answered a body the contract refuses",
    );
  });
});

/** A keyless contract route that shows a public caller less than the contract: its name, version and reads. */
const narrowContract = {
  ...keylessContract,
  responses: {
    200: z
      .object({ service: z.string(), version: z.string(), reads: z.array(z.unknown()) })
      .strict(),
  },
} as const satisfies Route;

const narrowBody = { service: "example-service", version: "v1", reads: [] };

describe("the smoke of a keyless contract route that declares a narrow public body", () => {
  it("reads the public body with the route's 200 schema, and the internal one as the whole contract", async () => {
    await standIn((entry) => (entry === "public" ? { status: 200, body: narrowBody } : opened()));
    const root = await serviceWith();
    const ran = await smokeOf(narrowContract, root);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(lines(ran.stdout)).toContain(
      "PASS GET /contract (contract) as a public caller with no key answered 200, expected 200",
    );
  });

  it("fails a public body the route's 200 schema refuses", async () => {
    await standIn((entry) =>
      entry === "public" ? { status: 200, body: { ...narrowBody, events: [] } } : opened(),
    );
    const root = await serviceWith();
    const ran = await smokeOf(narrowContract, root);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(
      "GET /contract (contract) as a public caller with no key answered a body the contract refuses",
    );
  });

  it("still fails an internal answer that is not the whole contract", async () => {
    await standIn(() => ({ status: 200, body: narrowBody }));
    const root = await serviceWith();
    const ran = await smokeOf(narrowContract, root);
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(
      "GET /contract (contract) as an internal caller with no key answered a body the contract refuses",
    );
    expect(ran.stderr).not.toContain("as a public caller with no key answered a body");
  });
});
