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
import { join } from "node:path";
import { z } from "zod";
import { writeStubConfig } from "./cli.ts";

/**
 * The stand-ins of `service-kit rotate-contract-key`: `wrangler` and `gh` as scripts that record what they
 * were given, in their arguments and on standard input, and nothing else, so no key is written to a
 * Worker or to a repository, and no service is real. Each registered service is a local HTTP server
 * that takes the key the stand-in `wrangler` was given for it, which is how a run proves the Worker
 * "has" the key.
 */
const CallSchema = z.object({
  tool: z.string(),
  args: z.array(z.string()),
  input: z.string(),
});

type Call = z.infer<typeof CallSchema>;

export interface Rig {
  readonly base: string;
  readonly registry: string;
  readonly log: string;
  readonly bin: string;
  readonly servers: Server[];
}

const rigs: Rig[] = [];

/** Stops the servers of every rig made and removes its folder. */
export const closeRigs = async (): Promise<void> => {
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
};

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

export const callsOf = (log: string): readonly Call[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => CallSchema.parse(JSON.parse(line)))
    : [];

/** The key a service's Worker was given by the stand-in `wrangler`, the last one if it was given several. */
export const keyOf = (log: string, name: string): string | undefined =>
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

export const rig = async (names: readonly string[]): Promise<Rig> => {
  const base = mkdtempSync(join(tmpdir(), "rotate-rig-"));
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
