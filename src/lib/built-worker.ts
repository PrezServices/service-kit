import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { parse } from "jsonc-parser";
import { z } from "zod";

export interface BuiltWorker {
  /** Where the port answers. With a `front` Worker that is the front Worker, not the service. */
  readonly url: string;
  /** Stops the `wrangler dev` this started, and nothing else. */
  stop(): Promise<void>;
}

export interface BuiltWorkerOptions {
  /**
   * The config of a second Worker to boot beside the service, relative to the root. It goes first,
   * because `wrangler dev` answers on its port with the first config and keeps every other Worker
   * behind a service binding. The smoke puts a caller here, to reach what only a caller may reach.
   * Each of its service bindings is pointed at the service under the name it was built with, so a
   * service that renamed its Worker changes nothing here.
   */
  readonly front?: string;
  /** The path that answers 200 once the Worker serves. `/health` unless given. */
  readonly readyPath?: string;
  /** Where wrangler keeps the local state. Its own folder under the root unless given. */
  readonly persistTo?: string;
  /**
   * Secrets the service reads, written to the `.dev.vars` beside its built config. The build copies
   * the project's own `.dev.vars` there, and that file wins over the environment, so this replaces
   * it and the secret the smoke signs with is the one the service checks.
   */
  readonly secrets?: Readonly<Record<string, string>>;
}

const readyTimeoutMs = 60_000;
const stopTimeoutMs = 5000;

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === "string") {
          reject(new Error("Could not read the port the OS gave."));
        } else {
          resolve(address.port);
        }
      });
    });
  });

const BuiltConfig = z.looseObject({ name: z.string().min(1) });

const FrontConfig = z.looseObject({
  main: z.string(),
  services: z.array(z.looseObject({ service: z.string() })),
});

/**
 * The text of a front Worker's config with every service binding pointed at the Worker `service`,
 * and `main` made absolute from `directory`, the folder the config was read from, so the text can
 * be written to any folder and still find its module.
 */
export const frontConfig = (text: string, directory: string, service: string): string => {
  const front = FrontConfig.parse(parse(text, [], { allowTrailingComma: true }));
  return JSON.stringify({
    ...front,
    main: resolvePath(directory, front.main),
    services: front.services.map((binding) => Object.assign({}, binding, { service })),
  });
};

/** The `front` config, pointed at the Worker that `built` is the config of, in a folder of its own. */
const writeFront = async (
  root: string,
  front: string,
  built: string,
): Promise<{ readonly path: string; discard(): Promise<void> }> => {
  const scratch = await mkdtemp(join(tmpdir(), "built-worker-"));
  const discard = (): Promise<void> => rm(scratch, { recursive: true, force: true });
  try {
    const { name } = BuiltConfig.parse(JSON.parse(await readFile(built, "utf8")));
    const source = resolvePath(root, front);
    const path = join(scratch, "wrangler.json");
    await writeFile(path, frontConfig(await readFile(source, "utf8"), dirname(source), name));
    return { path, discard };
  } catch (error) {
    await discard();
    throw error;
  }
};

const builtConfig = async (root: string): Promise<string> => {
  const dist = join(root, "dist");
  const folders = await readdir(dist, { withFileTypes: true }).catch(() => []);
  const configs = folders
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dist, entry.name, "wrangler.json"));
  const [only] = configs;
  if (only === undefined || configs.length !== 1) {
    throw new Error(
      `Expected one dist/<worker name>/wrangler.json under ${root}, found ${configs.length}. Run \`make build\` first.`,
    );
  }
  return only;
};

const exited = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
    } else {
      child.once("exit", () => {
        resolve();
      });
    }
  });

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const untilReady = async (
  url: string,
  child: ChildProcess,
  output: readonly string[],
  deadline: number,
): Promise<void> => {
  if (child.exitCode !== null) {
    throw new Error(`wrangler dev exited with code ${child.exitCode}.\n${output.join("")}`);
  }
  if (Date.now() >= deadline) {
    throw new Error(`wrangler dev was not ready after ${readyTimeoutMs} ms.\n${output.join("")}`);
  }
  const ready = await fetch(url).then(
    (response) => response.status === 200,
    () => false,
  );
  if (!ready) {
    await sleep(250);
    return untilReady(url, child, output, deadline);
  }
};

/**
 * Boots `dist/<worker name>/wrangler.json` with `wrangler dev` on a free port. It returns once
 * `GET /health`, or the `readyPath` given, answers 200, so ready means the worker serves requests.
 */
export const startBuiltWorker = async (
  root: string,
  options: BuiltWorkerOptions = {},
): Promise<BuiltWorker> => {
  const config = await builtConfig(root);
  if (options.secrets !== undefined) {
    const lines = Object.entries(options.secrets).map(
      ([name, value]) => `${name}=${JSON.stringify(value)}`,
    );
    await writeFile(join(dirname(config), ".dev.vars"), `${lines.join("\n")}\n`);
  }
  const front =
    options.front === undefined ? undefined : await writeFront(root, options.front, config);
  const configs = front === undefined ? [config] : [front.path, config];
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const output: string[] = [];
  const child = spawn(
    "pnpm",
    [
      "exec",
      "wrangler",
      "dev",
      ...configs.flatMap((path) => ["-c", path]),
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      ...(options.persistTo === undefined ? [] : ["--persist-to", options.persistTo]),
    ],
    {
      cwd: root,
      detached: true,
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        NO_COLOR: "1",
        CI: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      output.push(chunk.toString());
    });
  }
  const stopChild = async (): Promise<void> => {
    if (child.pid === undefined || child.exitCode !== null) {
      return;
    }
    process.kill(-child.pid, "SIGTERM");
    await Promise.race([exited(child), sleep(stopTimeoutMs)]);
    if (child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, "SIGKILL");
      await exited(child);
    }
  };
  const stop = async (): Promise<void> => {
    try {
      await stopChild();
    } finally {
      await front?.discard();
    }
  };
  try {
    await untilReady(
      `${url}${options.readyPath ?? "/health"}`,
      child,
      output,
      Date.now() + readyTimeoutMs,
    );
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, stop };
};
