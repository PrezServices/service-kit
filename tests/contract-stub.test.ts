import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContractBodySchema } from "../src/core/zod/contract.ts";
import { liveContract } from "../src/ops/bindings.ts";
import { createContractStub } from "./support/contract-stub.ts";

const servers: Server[] = [];
const folders: string[] = [];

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

const start = async (
  reads: unknown,
  events?: unknown,
): Promise<{
  url: string;
  writeReads: (next: unknown) => void;
  writeEvents: (next: unknown) => void;
}> => {
  const folder = mkdtempSync(join(tmpdir(), "contract-stub-"));
  folders.push(folder);
  const readsFile = join(folder, "reads.json");
  const eventsFile = join(folder, "events.json");
  writeFileSync(readsFile, JSON.stringify(reads));
  if (events !== undefined) {
    writeFileSync(eventsFile, JSON.stringify(events));
  }
  const server = createContractStub({
    service: "fixture-subscriber",
    readsFile,
    key: "the-key",
    ...(events === undefined ? {} : { eventsFile }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The stub did not listen on a port.");
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    writeReads: (next) => {
      writeFileSync(readsFile, JSON.stringify(next));
    },
    writeEvents: (next) => {
      writeFileSync(eventsFile, JSON.stringify(next));
    },
  };
};

const read = { publisher: "example-service", type: "example.item.created", version: 1 };

describe("the contract stub of the delivery journeys", () => {
  it("answers the bearer key with the service name and the reads of its file, in the shape of /contract", async () => {
    const { url } = await start([read]);
    const answer = await liveContract(`${url}/contract`, "the-key");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({
      service: "fixture-subscriber",
      version: "stub",
      events: [],
      api: {},
      subscriptions: [],
      reads: [read],
    });
  });

  it("answers a body the route of a service would answer, which the shared schema accepts", async () => {
    const { url } = await start([read]);
    const answer = await liveContract(`${url}/contract`, "the-key");
    const parsed = ContractBodySchema.safeParse(JSON.parse(answer.body));
    expect(parsed.success).toBe(true);
    expect(parsed.data?.reads).toEqual([read]);
  });

  it("answers what the file holds now, so a subscriber can leave without a restart", async () => {
    const { url, writeReads } = await start([read]);
    writeReads([]);
    const answer = await liveContract(`${url}/contract`, "the-key");
    expect(JSON.parse(answer.body)).toMatchObject({ reads: [] });
  });

  it("answers the events of its events file, in the shape the schema takes, and what the file holds now", async () => {
    const posted = [
      { type: "ledger.entry.posted", versions: [{ version: 1, schema: { type: "object" } }] },
    ];
    const { url, writeEvents } = await start([], posted);
    const first = await liveContract(`${url}/contract`, "the-key");
    expect(ContractBodySchema.safeParse(JSON.parse(first.body)).data?.events).toEqual(posted);
    writeEvents([]);
    const second = await liveContract(`${url}/contract`, "the-key");
    expect(JSON.parse(second.body)).toMatchObject({ events: [] });
  });

  it("publishes nothing when it has no events file", async () => {
    const { url } = await start([read]);
    expect(JSON.parse((await liveContract(`${url}/contract`, "the-key")).body)).toMatchObject({
      events: [],
    });
  });

  it("refuses a request with another key or none", async () => {
    const { url } = await start([read]);
    expect((await liveContract(`${url}/contract`, "another-key")).status).toBe(404);
    expect((await fetch(`${url}/contract`)).status).toBe(404);
  });

  it("answers 404 for any other path", async () => {
    const { url } = await start([read]);
    expect((await liveContract(`${url}/other`, "the-key")).status).toBe(404);
  });
});
