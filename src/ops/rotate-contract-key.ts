import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { reasonOfFailure } from "../core/failure.ts";
import { loadKitConfig, type RegistryConfig } from "../lib/kit-config.ts";
import { contractUrl, type Service } from "../lib/registry.ts";
import { runWrangler } from "../lib/wrangler.ts";
import { type ContractAnswer, liveContract, liveRegistry, readRegistry } from "./bindings.ts";

const usage = `Usage: service-kit rotate-contract-key [--dry-run]

Makes a new CONTRACT_READ_KEY and writes it to every registered service: to the Worker secret of
the service, and to the CONTRACT_READ_KEY secret of its repository, <owner>/<name>, where <owner> is
registry.owner in kit.config.ts. Then it asks
each service's /contract for its answer with the new key, which proves the Worker took it.

The key goes to wrangler and to gh on their standard input. It is not an argument, not a file and
not in the output of the command. It is safe to run again: every run writes a new key to every
target, so a run that stopped half way is put right by another. Between the first write and the
last, a gate that reads /contract can be refused by a service that has the new key while its repo
secret still has the old one: run it again, or wait for the run to end.

--dry-run  Names each secret it would write, makes no key and writes nothing.

It reads the registry services.json of registry.repository in kit.config.ts (REGISTRY_FILE names a
copy to read instead of fetching it with gh). Writing needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for wrangler, and a gh login that
may write the secrets of the repositories.
`;

const secretName = "CONTRACT_READ_KEY";

/** The two programs a key is written with. */
export type Tool = "wrangler" | "gh";

/** What the command touches outside itself, so a test can stand in for it. */
export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The `registry` of the service's `kit.config.ts`, or an error that says why it cannot be had. */
  readonly settings: () => Promise<RegistryConfig>;
  /** The text of `services.json` in `repository` (`owner/name`), or an error that says why it cannot be had. */
  readonly registry: (repository: string) => string;
  /** Runs `tool` with `args` and `input` on its standard input. It throws when the tool fails. */
  readonly run: (tool: Tool, args: readonly string[], input: string) => void;
  /** What `url` answers to a request with `key` as its bearer key, or an error for no answer. */
  readonly contract: (url: string, key: string) => Promise<ContractAnswer>;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** A new key, which nothing else has. */
  readonly newKey: () => string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** How many times a service is asked for its contract with the new key, and how long between. */
const verifyAttempts = 5;
const verifyPauseMs = 2000;

/** The repository a service's CI secret is written to. */
export const repoOf = (owner: string, service: string): string => `${owner}/${service}`;

/** The arguments that write the key to the Worker secret of `service`. */
export const workerArgs = (service: string): readonly string[] => [
  "secret",
  "put",
  secretName,
  "--name",
  service,
];

/** The arguments that write the key to the repository secret of `service`. */
export const repoArgs = (owner: string, service: string): readonly string[] => [
  "secret",
  "set",
  secretName,
  "--repo",
  repoOf(owner, service),
];

const whyOf = (error: unknown): string => reasonOfFailure(error).replace(/^Error: /u, "");

/** The same sentence with the key hidden wherever it turns up. */
const hide = (key: string, text: string): string => text.split(key).join("[redacted]");

const dryRun = (services: readonly Service[], owner: string, io: Io): number => {
  for (const { name } of services) {
    io.stdout(`rotate-contract-key: would write the Worker secret ${secretName} of ${name}\n`);
    io.stdout(
      `rotate-contract-key: would write the repository secret ${secretName} of ${repoOf(owner, name)}\n`,
    );
  }
  io.stdout(
    `rotate-contract-key: dry run, ${String(services.length)} services, no key made and nothing written\n`,
  );
  return 0;
};

/** What asking a service for its contract with the new key came to: a line to say, and why it failed. */
interface Verified {
  readonly said: string;
  readonly problem: string | undefined;
}

/** Asks `service` for its contract with `key` until it answers 2xx, which says the Worker took the key. */
const verify = (service: Service, key: string, io: Io): Promise<Verified> => {
  const base = service.urls.production;
  if (base === undefined) {
    return Promise.resolve({
      said: `rotate-contract-key: SKIP ${service.name}: no production URL in services.json.\n`,
      problem: undefined,
    });
  }
  const url = contractUrl(base);
  const attempt = async (number: number): Promise<Verified> => {
    let why: string;
    try {
      const answer = await io.contract(url, key);
      if (answer.status >= 200 && answer.status <= 299) {
        return {
          said: `rotate-contract-key: ${service.name} answers its contract with the new key\n`,
          problem: undefined,
        };
      }
      why = `HTTP ${String(answer.status)}`;
    } catch (error) {
      why = whyOf(error);
    }
    if (number >= verifyAttempts) {
      return {
        said: "",
        problem: `${service.name} does not answer its contract at ${url} with the new key: ${why}.`,
      };
    }
    await io.sleep(verifyPauseMs);
    return attempt(number + 1);
  };
  return attempt(1);
};

/** Writes `key` with `tool`, and returns why it could not, or nothing. */
const write = (
  io: Io,
  tool: Tool,
  args: readonly string[],
  key: string,
  said: string,
  cannot: string,
): string | undefined => {
  try {
    io.run(tool, args, key);
  } catch (error) {
    return `${cannot}: ${hide(key, whyOf(error))}.`;
  }
  io.stdout(`rotate-contract-key: ${said}\n`);
  return undefined;
};

const rotate = async (services: readonly Service[], owner: string, io: Io): Promise<number> => {
  const missing = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"].filter(
    (name) => (io.env[name] ?? "") === "",
  );
  if (missing.length > 0) {
    io.stderr(
      `rotate-contract-key: FAIL, ${missing.join(" and ")} must be set to write a Worker secret\n`,
    );
    return 1;
  }
  const key = io.newKey();
  const problems: string[] = [];
  const taken: Service[] = [];
  for (const service of services) {
    const problem = write(
      io,
      "wrangler",
      workerArgs(service.name),
      key,
      `wrote the Worker secret ${secretName} of ${service.name}`,
      `Cannot write the Worker secret ${secretName} of ${service.name}`,
    );
    if (problem === undefined) {
      taken.push(service);
    } else {
      problems.push(problem);
    }
  }
  for (const service of services) {
    const problem = write(
      io,
      "gh",
      repoArgs(owner, service.name),
      key,
      `wrote the repository secret ${secretName} of ${repoOf(owner, service.name)}`,
      `Cannot write the repository secret ${secretName} of ${repoOf(owner, service.name)}`,
    );
    if (problem !== undefined) {
      problems.push(problem);
    }
  }
  for (const { said, problem } of await Promise.all(
    taken.map((service) => verify(service, key, io)),
  )) {
    io.stdout(said);
    if (problem !== undefined) {
      problems.push(problem);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) {
      io.stderr(`rotate-contract-key: ${hide(key, problem)}\n`);
    }
    io.stderr(
      `rotate-contract-key: FAIL (${String(problems.length)} ${problems.length === 1 ? "problem" : "problems"}). Run it again: every run writes a new key to every target.\n`,
    );
    return 1;
  }
  io.stdout(`rotate-contract-key: ok, ${String(services.length)} services have the new key\n`);
  return 0;
};

/** Runs the command with `argv` (the arguments after the script's name) and returns its exit code. */
export const main = async (argv: readonly string[], io: Io): Promise<number> => {
  let dry: boolean;
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: { "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
      strict: true,
    });
    if (values.help === true) {
      io.stdout(usage);
      return 0;
    }
    if (positionals.length > 0) {
      throw new Error("It takes no argument but --dry-run.");
    }
    dry = values["dry-run"] === true;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  let settings: RegistryConfig;
  try {
    settings = await io.settings();
  } catch (error) {
    io.stderr(`rotate-contract-key: ${whyOf(error)}\n`);
    return 1;
  }
  const registry = readRegistry(() => io.registry(settings.repository));
  if (!registry.ok) {
    for (const problem of registry.error) {
      io.stderr(`rotate-contract-key: ${problem}\n`);
    }
    io.stderr("rotate-contract-key: FAIL, the registered services are not known\n");
    return 1;
  }
  if (dry) {
    return dryRun(registry.value, settings.owner, io);
  }
  return rotate(registry.value, settings.owner, io);
};

/** Runs `wrangler` in the service at `root` or `gh` with `input` on its standard input, and throws what it said when it fails. */
const runOnThisMachine =
  (root: string): Io["run"] =>
  (tool, args, input) => {
    if (tool === "wrangler") {
      const ran = runWrangler(root, args, true, input);
      if (ran.error !== undefined) {
        throw new Error(`could not start wrangler: ${ran.error.message}`);
      }
      if (ran.status !== 0) {
        throw new Error(
          `wrangler ${args.slice(0, 2).join(" ")} exited ${String(ran.status)}: ${ran.stderr.trim().split("\n").slice(-3).join(" ")}`,
        );
      }
      return;
    }
    execFileSync("gh", [...args], {
      input,
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
  };

/** `service-kit rotate-contract-key`: for the service at `root`, whose `kit.config.ts` names the registry. */
export const run = (argv: readonly string[], root: string): Promise<number> =>
  main(argv, {
    env: process.env,
    settings: async () => (await loadKitConfig(root)).registry,
    registry: (repository) => liveRegistry(process.env, repository),
    run: runOnThisMachine(root),
    contract: (url, key) => liveContract(url, key),
    sleep: (milliseconds) =>
      new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
      }),
    newKey: () => randomBytes(32).toString("hex"),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
