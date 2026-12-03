import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveContract, liveRegistry as liveRegistryOf } from "../src/ops/bindings.ts";
import { registryRepository } from "./support/cli.ts";

/** A local HTTP server, and what it was asked. */
interface Served {
  readonly url: string;
  readonly requests: IncomingMessage[];
  readonly close: () => Promise<void>;
}

const servers: Served[] = [];
const folders: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const serve = async (
  respond: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Served> => {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    respond(request, response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server did not listen on a port.");
  }
  const served: Served = {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
  servers.push(served);
  return served;
};

describe("liveContract", () => {
  it("sends the key as a bearer key and returns the status and the body", async () => {
    const server = await serve((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"reads":[]}');
    });
    expect(await liveContract(`${server.url}/contract`, "the-key")).toEqual({
      status: 200,
      body: '{"reads":[]}',
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.url).toBe("/contract");
    expect(server.requests[0]?.headers.authorization).toBe("Bearer the-key");
    expect(server.requests[0]?.headers.accept).toBe("application/json");
  });

  it("returns an error status as an answer, for the caller to name", async () => {
    const server = await serve((_request, response) => {
      response.writeHead(401);
      response.end("no");
    });
    expect(await liveContract(`${server.url}/contract`, "the-key")).toEqual({
      status: 401,
      body: "no",
    });
  });

  it("gives up with the time it waited when the service does not answer", async () => {
    const server = await serve(() => undefined);
    await expect(liveContract(`${server.url}/contract`, "the-key", 100)).rejects.toThrow(
      "timeout after 0.1 s",
    );
  });

  it("does not follow a redirect, so the key goes only where the registry says", async () => {
    const elsewhere = await serve((_request, response) => {
      response.writeHead(200);
      response.end("{}");
    });
    const server = await serve((_request, response) => {
      response.writeHead(302, { location: `${elsewhere.url}/contract` });
      response.end();
    });
    await expect(liveContract(`${server.url}/contract`, "the-key")).rejects.toThrow("fetch failed");
    expect(elsewhere.requests).toHaveLength(0);
  });

  it("rejects when nothing is listening", async () => {
    const server = await serve(() => undefined);
    const { url } = server;
    await server.close();
    const refused = liveContract(`${url}/contract`, "the-key");
    await expect(refused).rejects.toThrow("fetch failed");
    await expect(refused).rejects.not.toThrow("timeout");
  });
});

const folder = (): string => {
  const made = mkdtempSync(join(tmpdir(), "registry-"));
  folders.push(made);
  return made;
};

/** A `gh` on the PATH that writes its arguments to `args` and answers as `script` says. */
const fakeGh = (script: string): { dir: string; args: string } => {
  const dir = folder();
  const args = join(dir, "args");
  const path = join(dir, "gh");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\n${script}\n`);
  chmodSync(path, 0o755);
  vi.stubEnv("PATH", dir);
  return { dir, args };
};

/** The registry of the made-up repository the tests' services name in `kit.config.ts`. */
const liveRegistry = (env: Readonly<Record<string, string | undefined>>): string =>
  liveRegistryOf(env, registryRepository);

describe("liveRegistry", () => {
  it("reads the file REGISTRY_FILE names, and does not run gh", () => {
    const dir = folder();
    writeFileSync(join(dir, "services.json"), '{"services":[]}');
    vi.stubEnv("PATH", dir);
    expect(liveRegistry({ REGISTRY_FILE: join(dir, "services.json") })).toBe('{"services":[]}');
  });

  it("fails for a REGISTRY_FILE that does not exist, rather than fetching the real one", () => {
    expect(() => liveRegistry({ REGISTRY_FILE: join(folder(), "missing.json") })).toThrow("ENOENT");
  });

  it("asks gh for services.json of the meta-repo as raw text when REGISTRY_FILE is not set", () => {
    const { args } = fakeGh(`printf '{"services":[]}'`);
    expect(liveRegistry({})).toBe('{"services":[]}');
    expect(readFileSync(args, "utf8").split("\n")).toEqual([
      "api",
      "repos/acme/registry/contents/services.json",
      "-H",
      "Accept: application/vnd.github.raw",
      "",
    ]);
  });

  it("asks gh for the repository it is given, whatever its owner", () => {
    const { args } = fakeGh(`printf '{"services":[]}'`);
    expect(liveRegistryOf({}, "other-owner/other-registry")).toBe('{"services":[]}');
    expect(readFileSync(args, "utf8").split("\n")[1]).toBe(
      "repos/other-owner/other-registry/contents/services.json",
    );
  });

  it("asks gh when REGISTRY_FILE is empty", () => {
    fakeGh(`printf '{"services":[]}'`);
    expect(liveRegistry({ REGISTRY_FILE: "" })).toBe('{"services":[]}');
  });

  it("fails when gh does", () => {
    fakeGh(`echo "gh: not logged in" >&2\nexit 4`);
    expect(() => liveRegistry({})).toThrow("gh: not logged in");
  });
});

/** What the fake gh saw as GH_TOKEN, or `unset`. */
const sawToken = (dir: string): string => readFileSync(join(dir, "token"), "utf8");

describe("liveRegistry, and the registry token", () => {
  const recordToken = `printf '%s' "\${GH_TOKEN-unset}" > "\${0%/*}/token"\nprintf '{"services":[]}'`;

  it("gives gh the REGISTRY_TOKEN as its GH_TOKEN, over the login the machine has", () => {
    const { dir } = fakeGh(recordToken);
    vi.stubEnv("GH_TOKEN", "a-login-token");
    expect(liveRegistry({ REGISTRY_TOKEN: "the-registry-token" })).toBe('{"services":[]}');
    expect(sawToken(dir)).toBe("the-registry-token");
  });

  it("leaves GH_TOKEN as it is when REGISTRY_TOKEN is not set", () => {
    const { dir } = fakeGh(recordToken);
    vi.stubEnv("GH_TOKEN", "a-login-token");
    liveRegistry({});
    expect(sawToken(dir)).toBe("a-login-token");
  });

  it("leaves GH_TOKEN as it is when REGISTRY_TOKEN is empty, which a secret that is not set expands to", () => {
    const { dir } = fakeGh(recordToken);
    vi.stubEnv("GH_TOKEN", "a-login-token");
    liveRegistry({ REGISTRY_TOKEN: "" });
    expect(sawToken(dir)).toBe("a-login-token");
  });
});
