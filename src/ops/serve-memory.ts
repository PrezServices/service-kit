import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { createServerModuleRunner, createServer as createViteServer } from "vite";
import { parseApiKey } from "../core/api-keys.ts";
import type { MemoryApiKeys } from "../core/memory/api-keys.ts";
import type { ManualClock } from "../core/memory/clock.ts";
import { type Principal, publicPrincipal } from "../core/principal.ts";

/** What this script uses of the runtime that `src/runtime/memory/compose.ts` of the service makes. */
interface MemoryRuntime {
  readonly fetch: (request: Request, principal: Principal) => Promise<Response>;
  readonly clock: ManualClock;
  readonly apiKeys: MemoryApiKeys;
}

interface ComposeModule {
  readonly createMemoryRuntime: (options: {
    readonly start: string;
    readonly version: string;
  }) => MemoryRuntime;
}

interface PgliteModule {
  readonly createPgliteRuntime: (options: {
    readonly start: string;
    readonly version: string;
  }) => Promise<MemoryRuntime>;
}

const toRequest = async (incoming: IncomingMessage): Promise<Request> => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const single of Array.isArray(value) ? value : [value]) {
      if (single !== undefined) {
        headers.append(name, single);
      }
    }
  }
  const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
  return new Request(`http://${incoming.headers.host ?? "127.0.0.1"}${incoming.url ?? "/"}`, {
    method: incoming.method ?? "GET",
    headers,
    ...(hasBody ? { body: await buffer(incoming) } : {}),
  });
};

/**
 * Serves the app over the memory adapters on a real socket, for driving it with curl.
 * The app finds its handlers with `import.meta.glob`, so Vite loads it. The server tracks the wall
 * clock and seeds two API keys, one live and one revoked, because no route issues or revokes a key.
 * It prints one JSON line, `{url, key, revokedKey}`, once it answers.
 * Usage: service-kit serve-memory. Set PORT to pick a port and SERVE_VERSION to name the run. It runs
 * until it gets SIGTERM, and then ends with 0.
 */
export const run = async (_argv: readonly string[], root: string): Promise<number> => {
  const vite = await createViteServer({
    root,
    configFile: false,
    appType: "custom",
    logLevel: "error",
    server: { middlewareMode: true, ws: false },
  });
  const runner = createServerModuleRunner(vite.environments["ssr"]);
  const { createMemoryRuntime } = await runner.import<ComposeModule>(
    "/src/runtime/memory/compose.ts",
  );

  const options = {
    start: new Date().toISOString(),
    version: process.env["SERVE_VERSION"] ?? "memory",
  };
  // STORE=pglite keeps the items in an in-process Postgres in place of memory.
  const runtime =
    process.env["STORE"] === "pglite"
      ? await (
          await runner.import<PgliteModule>("/src/runtime/pglite/compose.ts")
        ).createPgliteRuntime(options)
      : createMemoryRuntime(options);
  let syncedAt = Date.now();

  const answer = async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
    const now = Date.now();
    runtime.clock.advance(now - syncedAt);
    syncedAt = now;
    const request = await toRequest(incoming);
    const response = await runtime.fetch(request, publicPrincipal(request.headers));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  };

  const server = createServer((incoming, outgoing) => {
    answer(incoming, outgoing).catch((error: unknown) => {
      outgoing.writeHead(500);
      outgoing.end(String(error));
    });
  });

  const key = await runtime.apiKeys.issue("verify client");
  const revokedKey = await runtime.apiKeys.issue("revoked client");
  const revokedId = parseApiKey(revokedKey)?.keyId;
  if (revokedId === undefined) {
    throw new Error("The issued key could not be read back.");
  }
  runtime.apiKeys.revoke(revokedId);
  await new Promise<void>((resolve) => {
    server.listen(Number(process.env["PORT"] ?? 0), "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server has no port.");
  }
  process.stdout.write(
    `${JSON.stringify({ url: `http://127.0.0.1:${address.port}`, key, revokedKey })}\n`,
  );

  return new Promise<number>((done) => {
    process.once("SIGTERM", () => {
      server.closeAllConnections();
      server.close();
      vite.close().catch(() => undefined);
      done(0);
    });
  });
};
