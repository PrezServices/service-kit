import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Subscription } from "../core/delivery.ts";
import { reasonOfFailure } from "../core/failure.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { parseSubscriptions } from "../core/zod/subscriptions.ts";
import {
  type BindingPlan,
  bindingFindings,
  type Expected,
  expectedSubscribers,
  type Finding,
  type Observation,
  planBindings,
  withoutProducers,
  withProducers,
  withSubscriptions,
} from "../lib/binding-drift.ts";
import { loadKitConfig } from "../lib/kit-config.ts";
import {
  contractUrl,
  notAContract,
  parseContractBody,
  parseRegistry,
  type Service,
  type Stage,
  stages,
} from "../lib/registry.ts";
import { readServiceFiles, type ServiceFiles } from "../lib/service-files.ts";
import { type QueueProducer, readWorkerConfig } from "../lib/worker-ids.ts";

const usage = `Usage: service-kit bindings check|generate [--stage production|dev] [--require] [--root <dir>]

check     Fails unless this service's producer bindings in wrangler.jsonc, and its entries in
          subscriptions.json, are exactly the registered services whose live /contract reads an event
          this service publishes. It names each subscriber that has no binding, and each binding
          whose subscriber no longer reads this service.
generate  Writes the missing producer bindings and subscriptions entries, and the types an entry
          lacks. It removes the producer binding and the entry of each subscriber that no longer
          reads this service, and the types of an entry that its subscriber no longer reads. It
          touches only a binding that sends to this service's queue for a subscriber, and nothing of a
          subscriber whose contract it could not read for the stage. Then it says what it could not
          fix, and exits 1 if there is any.

Both read the registry services.json of registry.repository in kit.config.ts (REGISTRY_FILE names a
copy to read instead of fetching it with gh) and the /contract of each registered service at its URL for the stage, with CONTRACT_READ_KEY as
the bearer key. check is skipped without that key, so make verify passes on a machine that has none;
--require makes that a failure. --stage is production by default. --root is the service's folder,
the current one by default.
`;

/** How long a registered service has to answer its contract before the check gives up on it. */
const contractTimeoutMs = 10_000;

/** What a service answered when asked for its contract. */
export interface ContractAnswer {
  readonly status: number;
  readonly body: string;
}

/** What the command touches outside itself, so a test can stand in for it. */
export interface Io {
  /** The folder the command runs in. */
  readonly cwd: string;
  /** The text of the file at `path`, or an error that says why it cannot be read. */
  readonly read: (path: string) => string;
  readonly write: (path: string, text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The event types this service publishes. */
  readonly published: readonly string[];
  /** The text of the registry's `services.json`, or an error that says why it cannot be had. */
  readonly registry: () => string;
  /** What `url` answers to a request with `key` as its bearer key, or an error for no answer. */
  readonly contract: (url: string, key: string) => Promise<ContractAnswer>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/**
 * The registry: the file `REGISTRY_FILE` names, or `services.json` of `repository` (`owner/name`) as `gh`
 * fetches it. `gh` signs in with `REGISTRY_TOKEN` when that is set, as its `GH_TOKEN`, and otherwise with
 * the login of the machine. The token goes to `gh` in its environment, never in an argument.
 */
export const liveRegistry = (
  env: Readonly<Record<string, string | undefined>>,
  repository: string,
): string => {
  const file = env["REGISTRY_FILE"];
  if (file !== undefined && file !== "") {
    return readFileSync(file, "utf8");
  }
  const token = env["REGISTRY_TOKEN"];
  return execFileSync(
    "gh",
    [
      "api",
      `repos/${repository}/contents/services.json`,
      "-H",
      "Accept: application/vnd.github.raw",
    ],
    {
      encoding: "utf8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: token === undefined || token === "" ? process.env : { ...process.env, GH_TOKEN: token },
    },
  );
};

/**
 * Asks `url` for its contract with `key`, and gives up after `timeoutMs`. A redirect is an error,
 * so the key goes only to the address the registry names.
 */
export const liveContract = async (
  url: string,
  key: string,
  timeoutMs = contractTimeoutMs,
): Promise<ContractAnswer> => {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    throw error instanceof Error && error.name === "TimeoutError"
      ? new Error(`timeout after ${String(timeoutMs / 1000)} s`)
      : error;
  }
};

interface Options {
  readonly command: "check" | "generate";
  readonly stage: Stage;
  readonly required: boolean;
  readonly root: string;
}

const isStage = (value: string): value is Stage => stages.some((stage) => stage === value);

const parseOptions = (argv: readonly string[], cwd: string): Result<Options | "help", string> => {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: {
        stage: { type: "string" },
        require: { type: "boolean" },
        root: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
    if (values.help === true) {
      return ok("help");
    }
    const [command, ...rest] = positionals;
    if ((command !== "check" && command !== "generate") || rest.length > 0) {
      return fail("Say what to do: check or generate.");
    }
    const stage = values.stage ?? "production";
    if (!isStage(stage)) {
      return fail(`--stage is one of ${stages.join(", ")}, not ${stage}.`);
    }
    return ok({
      command,
      stage,
      required: values.require === true,
      root: resolve(values.root ?? cwd),
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};

/** The services `load` returns the registry text of, or one sentence for what stops it being read. */
export const readRegistry = (load: () => string): Result<readonly Service[], string[]> => {
  let text: string;
  try {
    text = load();
  } catch (error) {
    return fail([`Cannot read services.json: ${reasonOfFailure(error)}`]);
  }
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return fail(["services.json is not JSON."]);
  }
  return parseRegistry(json);
};

const observe = async (
  service: Service,
  base: string,
  key: string,
  io: Io,
): Promise<Result<Observation, string>> => {
  const url = contractUrl(base);
  const cannot = `Cannot read the contract of ${service.name} at ${url}`;
  let answer: ContractAnswer;
  try {
    answer = await io.contract(url, key);
  } catch (error) {
    return fail(`${cannot}: ${reasonOfFailure(error)}.`);
  }
  if (answer.status < 200 || answer.status > 299) {
    return fail(`${cannot}: HTTP ${String(answer.status)}.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(answer.body) as unknown;
  } catch {
    return fail(`${cannot}: the body is not JSON.`);
  }
  const body = parseContractBody(json, service.name);
  return body.ok
    ? ok({ service: service.name, reads: body.value.reads })
    : fail(`${cannot}: ${notAContract(body.error)}.`);
};

/** What every registered service other than `self` reads, and the ones that were not asked. */
interface Observed {
  readonly observations: readonly Observation[];
  /** The services with no URL for the stage: what they read is not known, so nothing of theirs is removed. */
  readonly unobserved: readonly string[];
}

/** What every registered service other than `self` reads, or why that cannot be known. */
const observeAll = async (
  self: string,
  stage: Stage,
  key: string,
  io: Io,
): Promise<Result<Observed, string[]>> => {
  const registry = readRegistry(io.registry);
  if (!registry.ok) {
    return fail(registry.error);
  }
  const others = registry.value.filter((service) => service.name !== self);
  const unobserved: string[] = [];
  const reachable = others.flatMap((service) => {
    const base = service.urls[stage];
    if (base === undefined) {
      io.stdout(`bindings: SKIP ${service.name}: no ${stage} URL in services.json.\n`);
      unobserved.push(service.name);
      return [];
    }
    return [{ service, base }];
  });
  const answers = await Promise.all(
    reachable.map(({ service, base }) => observe(service, base, key, io)),
  );
  const observed: Observation[] = [];
  const problems: string[] = [];
  for (const answer of answers) {
    if (answer.ok) {
      observed.push(answer.value);
    } else {
      problems.push(answer.error);
    }
  }
  return problems.length > 0 ? fail(problems) : ok({ observations: observed, unobserved });
};

const plural = (count: number, one: string, many: string): string =>
  `${String(count)} ${count === 1 ? one : many}`;

const describeFailure = (problems: readonly string[], io: Io): number => {
  for (const problem of problems) {
    io.stderr(`bindings: ${problem}\n`);
  }
  io.stderr(`bindings: FAIL (${plural(problems.length, "problem", "problems")})\n`);
  return 1;
};

const report = (findings: readonly Finding[], expected: readonly Expected[], io: Io): number => {
  if (findings.length > 0) {
    return describeFailure(
      findings.map(({ message }) => message),
      io,
    );
  }
  io.stdout(
    expected.length === 0
      ? "bindings: ok, no registered service reads this service and it has no producer binding\n"
      : `bindings: ok, ${expected.map(({ subscriber }) => subscriber).join(", ")} read this service and each has its producer binding\n`,
  );
  return 0;
};

/** The lines that say what `plan` writes. */
const planLines = (plan: BindingPlan): string[] => [
  ...plan.producers.map(
    ({ binding, queue }) => `bindings: added producer binding ${binding} to ${queue}\n`,
  ),
  ...plan.added.map(
    ({ subscriber, types }) => `bindings: added subscription ${subscriber} (${types.join(", ")})\n`,
  ),
  ...plan.widened.map(
    ({ subscriber, types }) =>
      `bindings: added ${types.join(", ")} to the subscription of ${subscriber}\n`,
  ),
  ...plan.removedProducers.map(
    ({ binding, subscriber }) => `bindings: removed producer binding ${binding} of ${subscriber}\n`,
  ),
  ...plan.removed.map((subscriber) => `bindings: removed subscription ${subscriber}\n`),
  ...plan.narrowed.map(
    ({ subscriber, types }) =>
      `bindings: removed ${types.join(", ")} from the subscription of ${subscriber}\n`,
  ),
];

interface Context {
  readonly options: Options;
  readonly io: Io;
  readonly publisher: string;
  readonly files: ServiceFiles;
  readonly expected: readonly Expected[];
  /** The services whose contract was not read, so that nothing of theirs is removed. */
  readonly unobserved: readonly string[];
}

/** The producer bindings and subscriptions the two texts hold, or why `make verify` could not read them. */
const reread = (
  wrangler: string,
  subscriptions: string,
): Result<{ producers: readonly QueueProducer[]; entries: readonly Subscription[] }, string[]> => {
  try {
    const config = readWorkerConfig(wrangler);
    const parsed = parseSubscriptions(JSON.parse(subscriptions), config.name);
    return parsed.ok
      ? ok({ producers: config.producers, entries: parsed.value.subscriptions })
      : fail(parsed.error);
  } catch (error) {
    return fail([`The files it would write cannot be read: ${reasonOfFailure(error)}`]);
  }
};

/**
 * Writes what the plan adds and removes, and says what is still wrong. It writes nothing when the
 * plan has a problem, or when a file it would write is one that `make verify` could not read.
 */
const generate = ({ options, io, publisher, files, expected, unobserved }: Context): number => {
  const plan = planBindings(
    publisher,
    expected,
    files.config.producers,
    files.subscriptions,
    unobserved,
  );
  if (plan.problems.length > 0) {
    return describeFailure(plan.problems, io);
  }
  const wrangler = withProducers(
    withoutProducers(files.text.wrangler, plan.removedProducers),
    plan.producers,
  );
  const subscriptions = withSubscriptions(files.text.subscriptions, files.subscriptions, plan);
  const written = reread(wrangler, subscriptions);
  if (!written.ok) {
    return describeFailure(written.error, io);
  }
  const changes = [
    { name: "wrangler.jsonc", before: files.text.wrangler, after: wrangler },
    { name: "subscriptions.json", before: files.text.subscriptions, after: subscriptions },
  ];
  for (const { name, before, after } of changes) {
    if (after !== before) {
      io.write(resolve(options.root, name), after);
    }
  }
  for (const line of planLines(plan)) {
    io.stdout(line);
  }
  const left = bindingFindings(publisher, expected, written.value.producers, written.value.entries);
  if (left.length > 0) {
    io.stderr("bindings: These are left for you, because the generator does not write them:\n");
    return describeFailure(
      left.map(({ message }) => message),
      io,
    );
  }
  const joins = plan.producers.length + plan.added.length + plan.widened.length > 0;
  const leaves = plan.removedProducers.length + plan.removed.length > 0;
  io.stdout(
    changes.every(({ before, after }) => before === after)
      ? "bindings: nothing to write, the files already match\n"
      : `bindings: written. Redeploy this service${joins ? ", then each new subscriber backfills from GET /events" : ""}.${leaves ? " What a subscriber that left is still owed stays pending and is logged on each relay run." : ""}\n`,
  );
  return 0;
};

/** Runs the command with `argv` (the arguments after the script's name) and returns its exit code. */
export const main = async (argv: readonly string[], io: Io): Promise<number> => {
  const parsed = parseOptions(argv, io.cwd);
  if (!parsed.ok) {
    io.stderr(`${parsed.error}\n\n${usage}`);
    return 2;
  }
  if (parsed.value === "help") {
    io.stdout(usage);
    return 0;
  }
  const options = parsed.value;
  const loaded = readServiceFiles(options.root, io.read);
  if (!loaded.ok) {
    return describeFailure(loaded.problems, io);
  }
  const key = io.env["CONTRACT_READ_KEY"] ?? "";
  if (key === "") {
    if (options.command === "check" && !options.required) {
      io.stdout("bindings: skipped, CONTRACT_READ_KEY is not set, so no contract was read\n");
      return 0;
    }
    io.stderr("bindings: FAIL, CONTRACT_READ_KEY is not set, so no contract can be read\n");
    return 1;
  }
  const { files } = loaded;
  const publisher = files.config.name;
  const observed = await observeAll(publisher, options.stage, key, io);
  if (!observed.ok) {
    return describeFailure(observed.error, io);
  }
  const expected = expectedSubscribers(publisher, io.published, observed.value.observations);
  if (options.command === "generate") {
    return generate({
      options,
      io,
      publisher,
      files,
      expected,
      unobserved: observed.value.unobserved,
    });
  }
  return report(
    bindingFindings(publisher, expected, files.config.producers, files.subscriptions),
    expected,
    io,
  );
};

/** `service-kit bindings`: the service at `root`, whose `kit.config.ts` names the events it publishes and the registry. */
export const run = async (argv: readonly string[], root: string): Promise<number> => {
  const { events, registry } = await loadKitConfig(root);
  return main(argv, {
    cwd: root,
    read: (path) => readFileSync(path, "utf8"),
    write: (path, text) => {
      writeFileSync(path, text);
    },
    env: process.env,
    published: Object.keys(events.schemas),
    registry: () => liveRegistry(process.env, registry.repository),
    contract: (url, key) => liveContract(url, key),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
};
