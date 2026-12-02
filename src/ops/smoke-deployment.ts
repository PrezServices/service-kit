import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Health } from "../core/zod/health.ts";

const usage = `Usage: service-kit smoke-deployment [--output <file>] [--url <url>]
                                    [--attempts <n>] [--pause-ms <ms>]

Calls GET /health on the Worker a deploy just published and fails unless it answers status "ok"
and the version id that deploy made. --output is the file wrangler wrote with
WRANGLER_OUTPUT_FILE_PATH, and defaults to that variable. The address to call comes from the same
file: the workers.dev target, or else the first target that is a URL or a host. --url calls that
address instead. It tries 30 times, 3000 ms apart, unless --attempts and
--pause-ms say otherwise: a new workers.dev address takes a moment to answer.
`;

/** How long to wait for the new version: how many calls to make, and how long to leave between them. */
export interface Pace {
  readonly attempts: number;
  readonly pauseMs: number;
}

export const defaultPace: Pace = { attempts: 30, pauseMs: 3000 };

const whole = (
  option: string,
  text: string | undefined,
  fallback: number,
  least: number,
): number => {
  if (text === undefined) {
    return fallback;
  }
  const number = Number(text);
  if (!Number.isInteger(number) || number < least) {
    throw new Error(
      `--${option} must be a whole number of at least ${String(least)}, not "${text}".`,
    );
  }
  return number;
};

/** The pace the command line asks for, or the default for each option it leaves out. */
export const paceFrom = (attempts?: string, pauseMs?: string): Pace => ({
  attempts: whole("attempts", attempts, defaultPace.attempts, 1),
  pauseMs: whole("pause-ms", pauseMs, defaultPace.pauseMs, 0),
});
const requestMs = 10_000;
const shownBody = 200;

const Deploy = z.looseObject({
  version_id: z.string().min(1),
  targets: z.array(z.string()),
});

/** What the last `wrangler deploy` in the output file published, or why the file does not say. */
export type Deployed =
  | { readonly ok: true; readonly versionId: string; readonly targets: readonly string[] }
  | { readonly ok: false; readonly problem: string };

/**
 * Reads the file wrangler appends one JSON line per event to when `WRANGLER_OUTPUT_FILE_PATH` is
 * set. The `deploy` entry holds the id of the version it made and the targets it was published to.
 */
export const readDeployed = (output: string): Deployed => {
  const deploys: unknown[] = [];
  const lines = output.split("\n").filter((line) => line.trim() !== "");
  for (const [at, line] of lines.entries()) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return { ok: false, problem: `Line ${String(at + 1)} of the wrangler output is not JSON.` };
    }
    if (typeof entry === "object" && entry !== null && Reflect.get(entry, "type") === "deploy") {
      deploys.push(entry);
    }
  }
  const last = deploys.at(-1);
  if (last === undefined) {
    return {
      ok: false,
      problem:
        "The wrangler output has no deploy entry. Did wrangler deploy run with WRANGLER_OUTPUT_FILE_PATH set?",
    };
  }
  const deploy = Deploy.safeParse(last);
  if (!deploy.success) {
    return {
      ok: false,
      problem: "The deploy entry in the wrangler output has no version_id or no targets list.",
    };
  }
  return { ok: true, versionId: deploy.data.version_id, targets: deploy.data.targets };
};

const bareHost = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/iu;

/**
 * The address a deploy target names: an `https://` URL as it is, or a bare host name over https.
 * A cron line (`schedule: 0 6 * * *`), a route pattern (`acme.com/*`) and a custom domain note
 * (`api.acme.com (custom domain)`) name none.
 */
const addressOf = (target: string): URL | undefined => {
  if (target.startsWith("https://")) {
    return URL.parse(target) ?? undefined;
  }
  return bareHost.test(target) ? (URL.parse(`https://${target}`) ?? undefined) : undefined;
};

/**
 * The origin a deploy answers on, such as `https://svc.acme.workers.dev`: the workers.dev one, or
 * else the first target that is an address. wrangler 4.168.0 writes a workers.dev target as a full
 * `https://` URL, and an older or hand-written output may hold a bare host. A target that is not an
 * address is not called.
 */
export const urlOf = (targets: readonly string[]): string | undefined => {
  const addresses = targets.flatMap((target) => addressOf(target) ?? []);
  const chosen =
    addresses.find((address) => address.hostname.endsWith(".workers.dev")) ?? addresses[0];
  return chosen?.origin;
};

export interface Reply {
  /** 0 when nothing answered. */
  readonly status: number;
  /** What the Worker sent back, or what went wrong when nothing answered. */
  readonly body: string;
}

/** Why `reply` is not the health answer of version `versionId`, or nothing when it is. */
export const judgeHealth = (reply: Reply, versionId: string): string | undefined => {
  if (reply.status === 0) {
    return `nothing answered: ${reply.body}`;
  }
  if (reply.status !== 200) {
    return `answered ${String(reply.status)}, not 200`;
  }
  let body: unknown;
  try {
    body = JSON.parse(reply.body);
  } catch {
    return "answered 200 with a body that is not JSON";
  }
  const health = Health.safeParse(body);
  if (!health.success) {
    return 'answered 200 with a body that is not { "status": "ok", "version": <id> }';
  }
  if (health.data.version !== versionId) {
    return `reports version ${health.data.version}, and the deploy made ${versionId}`;
  }
  return undefined;
};

export interface Probe {
  readonly get: (url: string) => Promise<Reply>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly say: (line: string) => void;
}

/**
 * Calls `GET <url>/health` until it is the answer of version `versionId`, as often as `pace` allows.
 * It returns why the last call was not, or nothing once one was. A call that answers an older
 * version is tried again: the new one may not be serving yet.
 */
export const waitForHealth = (
  probe: Probe,
  url: string,
  versionId: string,
  pace: Pace = defaultPace,
): Promise<string | undefined> => {
  const attempt = async (number: number): Promise<string | undefined> => {
    const reply = await probe.get(`${url}/health`);
    probe.say(
      `attempt ${String(number)} of ${String(pace.attempts)}: GET ${url}/health -> ${String(reply.status)} ${reply.body.slice(0, shownBody)}`,
    );
    const verdict = judgeHealth(reply, versionId);
    if (verdict === undefined || number >= pace.attempts) {
      return verdict;
    }
    await probe.sleep(pace.pauseMs);
    return attempt(number + 1);
  };
  return attempt(1);
};

/** The probe that calls the address over the network, and waits for real. */
export const httpProbe: Probe = {
  get: async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(requestMs) });
      return { status: response.status, body: await response.text() };
    } catch (error) {
      return { status: 0, body: error instanceof Error ? error.message : String(error) };
    }
  },
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  say: (line) => {
    process.stdout.write(`${line}\n`);
  },
};

/** What the smoke concluded: the line to print when the deployed version answers, or what is wrong. */
export type Outcome =
  | { readonly ok: true; readonly line: string }
  | { readonly ok: false; readonly problem: string };

/**
 * Judges the deploy that `output` describes: calls the host it answers on, or `override` when
 * given, until that address serves the version the deploy made.
 */
export const smoke = async (
  probe: Probe,
  output: string,
  override: string | undefined,
  pace: Pace = defaultPace,
): Promise<Outcome> => {
  const deployed = readDeployed(output);
  if (!deployed.ok) {
    return deployed;
  }
  const url = override ?? urlOf(deployed.targets);
  if (url === undefined) {
    return {
      ok: false,
      problem: `The deploy printed no host to call (targets: ${deployed.targets.join(", ") || "none"}). Pass --url.`,
    };
  }
  const reason = await waitForHealth(probe, url, deployed.versionId, pace);
  return reason === undefined
    ? { ok: true, line: `${url} runs version ${deployed.versionId}` }
    : {
        ok: false,
        problem: `${url}/health is not version ${deployed.versionId} after ${String(pace.attempts)} attempts: ${reason}.`,
      };
};

/** What the command touches outside itself, so a test can stand in for it. */
export interface Io {
  /** The text of the file at `path`, or an error that says why it cannot be read. */
  readonly read: (path: string) => string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Calls the deployed Worker. */
  readonly probe: Probe;
}

type Env = Readonly<Record<string, string | undefined>>;

/** What the command line and the environment ask of the command. */
type Request =
  | {
      readonly kind: "smoke";
      readonly output: string;
      readonly override: string | undefined;
      readonly pace: Pace;
    }
  | { readonly kind: "help" }
  | { readonly kind: "usage"; readonly usage: string };

/** What the command line and the environment ask for, or the usage text that says why not. */
const requestFrom = (argv: readonly string[], env: Env): Request => {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        output: { type: "string" },
        url: { type: "string" },
        attempts: { type: "string" },
        "pause-ms": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    });
    if (values.help === true) {
      return { kind: "help" };
    }
    const output = values.output ?? env["WRANGLER_OUTPUT_FILE_PATH"] ?? "";
    const pace = paceFrom(values.attempts, values["pause-ms"]);
    if (output === "") {
      throw new Error("Pass --output <file> or set WRANGLER_OUTPUT_FILE_PATH.");
    }
    return { kind: "smoke", output, override: values.url, pace };
  } catch (error) {
    return {
      kind: "usage",
      usage: `${error instanceof Error ? error.message : String(error)}\n\n${usage}`,
    };
  }
};

/**
 * Runs the command with `argv` (the arguments after the script's name) and the environment, and
 * returns its exit code: 0 when the deployed version answers, 1 when it does not, 2 for a command
 * line that cannot be run.
 */
export const main = async (argv: readonly string[], env: Env, io: Io): Promise<number> => {
  const request = requestFrom(argv, env);
  if (request.kind === "help") {
    io.stdout(usage);
    return 0;
  }
  if (request.kind === "usage") {
    io.stderr(request.usage);
    return 2;
  }
  let written: string;
  try {
    written = io.read(request.output);
  } catch (error) {
    io.stderr(
      `smoke-deployment: ${request.output} could not be read: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  const outcome = await smoke(io.probe, written, request.override, request.pace);
  if (!outcome.ok) {
    io.stderr(`smoke-deployment: ${outcome.problem}\n`);
    return 1;
  }
  io.stdout(`${outcome.line}\n`);
  return 0;
};

/** `service-kit smoke-deployment`: calls the Worker a deploy just published. It reads no file of the service. */
export const run = (argv: readonly string[]): Promise<number> =>
  main(argv, process.env, {
    read: (path) => readFileSync(path, "utf8"),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    probe: httpProbe,
  });
