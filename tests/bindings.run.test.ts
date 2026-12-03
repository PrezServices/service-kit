import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readWorkerConfig } from "../src/lib/worker-ids.ts";
import { run as runBindings } from "../src/ops/bindings.ts";
import { captured } from "./support/capture.ts";
import { writeStubConfig } from "./support/cli.ts";
import { fixtureConfig } from "./support/fixture-config.ts";

/**
 * The command as the CLI calls it, in this process: `run(argv, root)` with a root that is not the working
 * folder, the registry in a file, and a real HTTP server for the one service that reads this one.
 */

const created = "example.item.created";
const changed = "example.item.changed";
const readKey = "bindings-run-key";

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

/** A publisher folder with no binding and no entry, and a registry file that lists `calendar`, which reads it. */
const rig = async (): Promise<string> => {
  const root = mkdtempSync(join(tmpdir(), "bindings-run-"));
  folders.push(root);
  writeStubConfig(root);
  writeFileSync(join(root, "wrangler.jsonc"), fixtureConfig);
  writeFileSync(join(root, "subscriptions.json"), JSON.stringify({ subscriptions: [], reads: [] }));
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        service: "calendar",
        version: "1.0.0",
        events: [],
        reads: [
          { publisher: "example-service", type: created, version: 1 },
          { publisher: "example-service", type: changed, version: 1 },
        ],
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server did not listen on a port.");
  }
  const registry = join(root, "services.json");
  writeFileSync(
    registry,
    JSON.stringify({
      services: [
        { name: "calendar", urls: { production: `http://127.0.0.1:${String(address.port)}` } },
      ],
    }),
  );
  vi.stubEnv("REGISTRY_FILE", registry);
  vi.stubEnv("CONTRACT_READ_KEY", readKey);
  return root;
};

describe("the bindings run, as the CLI calls it", () => {
  it("writes the binding and the entry of the subscriber under the root, for the events the kit config publishes", async () => {
    const root = await rig();
    const ran = await captured(() => runBindings(["generate"], root));
    expect(ran).toEqual({
      code: 0,
      stdout: [
        "bindings: added producer binding TO_CALENDAR to example-service-to-calendar\n",
        `bindings: added subscription calendar (${created}, ${changed})\n`,
        "bindings: written. Redeploy this service, then each new subscriber backfills from GET /events.\n",
      ].join(""),
      stderr: "",
    });
    expect(readWorkerConfig(readFileSync(join(root, "wrangler.jsonc"), "utf8")).producers).toEqual([
      { binding: "TO_CALENDAR", queue: "example-service-to-calendar" },
    ]);
    expect(JSON.parse(readFileSync(join(root, "subscriptions.json"), "utf8"))).toEqual({
      subscriptions: [
        {
          subscriber: "calendar",
          types: [created, changed],
          transport: "queue",
          binding: "TO_CALENDAR",
        },
      ],
      reads: [],
    });
  });

  it("passes a check over what it wrote, which reads the files under the root", async () => {
    const root = await rig();
    await captured(() => runBindings(["generate"], root));
    const ran = await captured(() => runBindings(["check"], root));
    expect(ran).toEqual({
      code: 0,
      stdout: "bindings: ok, calendar read this service and each has its producer binding\n",
      stderr: "",
    });
  });

  it("fails a check over a publisher that has no binding for the subscriber, saying so on stderr", async () => {
    const root = await rig();
    const ran = await captured(() => runBindings(["check"], root));
    expect(ran).toEqual({
      code: 1,
      stdout: "",
      stderr: [
        `bindings: calendar reads ${created}, ${changed} from this service, but there is no producer binding for calendar. Add the binding and redeploy.\n`,
        `bindings: calendar reads ${created}, ${changed} from this service, but subscriptions.json has no entry for calendar. Run make bindings.\n`,
        "bindings: FAIL (2 problems)\n",
      ].join(""),
    });
  });
});
