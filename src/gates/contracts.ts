import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Subscription } from "../core/delivery.ts";
import { reasonOfFailure } from "../core/failure.ts";
import { queueNameFor } from "../core/queue-names.ts";
import { fail, ok, type Result } from "../core/result.ts";
import type { Read } from "../core/zod/contract.ts";
import { bindingFindings, expectedSubscribers, type FindingKind } from "../lib/binding-drift.ts";
import { contractFile } from "../lib/contract-bundle.ts";
import { loadKitConfig, type RegistryConfig } from "../lib/kit-config.ts";
import {
  type ContractView,
  contractUrl,
  notAContract,
  parseContractBody,
  parseContractView,
  type Service,
  type Stage,
  stages,
} from "../lib/registry.ts";
import { readServiceFiles } from "../lib/service-files.ts";
import type { QueueProducer } from "../lib/worker-ids.ts";
import {
  type ContractAnswer,
  liveContract,
  liveRegistry,
  readRegistry as readRegistryWith,
} from "../ops/bindings.ts";

const usage = `Usage: service-kit contracts check|live [--stage production|dev] [--after-deploy] [--root <dir>]

Two gates between this service and the services around it. The subscriber gate fails unless each
type and version this service reads (the reads of contract/generated/contract.json) is served by its
publisher. The publisher gate fails unless every type and version this service stops serving is no
longer read by a registered service, and unless its producer bindings and subscriptions.json are
exactly the registered services that read it.

check   The gate of make verify. A publisher is read from its live /contract at its production URL
        when CONTRACT_READ_KEY is set and the registry can be read, and otherwise from
        ../<publisher>/contract/generated/contract.json, and skipped when neither exists. The
        publisher gate is skipped without CONTRACT_READ_KEY, so make verify passes on a machine that
        has none.
live    The gate of a deploy and of CI. Both gates read the live /contract of each registered service
        at its URL for --stage (production by default), and a service it cannot read fails. In GitHub
        Actions it needs REGISTRY_TOKEN as well, and it fails at once, naming it, when it is not set.
        --after-deploy words each failure as one found after the deploy, and ends by saying what to
        do about it.

Both read the registry services.json of registry.repository in kit.config.ts: REGISTRY_FILE names a
copy to read instead, and otherwise gh fetches it, signed in with REGISTRY_TOKEN when that is set and with
the login of the machine when it is not. CONTRACT_READ_KEY is the bearer key of every /contract
read. Neither value is ever printed. --root is the service's folder, the current one by default.
`;

/** The registry is read with this token in GitHub Actions, where there is no login to read it with. */
const registryTokenName = "REGISTRY_TOKEN";
const readKeyName = "CONTRACT_READ_KEY";

/** What the gates know of the versions a service serves, by event type, oldest first. */
export type Served = ReadonlyMap<string, readonly number[]>;

/**
 * The versions of each type `events` carries. A type with no version in it is not served, so it is
 * left out: that is what a service that stopped serving its last version of a type looks like.
 */
export const servedOf = (events: ContractView["events"]): Served =>
  new Map(
    events
      .filter(({ versions }) => versions.length > 0)
      .map(({ type, versions }) => [
        type,
        versions.map(({ version }) => version).toSorted((left, right) => left - right),
      ]),
  );

/** One line of what a gate found: a pass and a skip are said, and a failure fails the run. */
export interface Outcome {
  readonly result: "pass" | "fail" | "skip";
  readonly message: string;
  /** The other service the line is about: the one to deploy to put it right. */
  readonly service: string | undefined;
}

const pass = (message: string): Outcome => ({ result: "pass", message, service: undefined });

const skip = (message: string): Outcome => ({ result: "skip", message, service: undefined });

const failure = (message: string, service?: string): Outcome => ({
  result: "fail",
  message,
  service,
});

/** A service whose contract was not read, and why. */
export interface Unreadable {
  readonly kind: "unread";
  /** The URL or path that was asked. */
  readonly where: string;
  /** The status, or the timeout, or what is wrong with the body. */
  readonly why: string;
}

/** A service that has no URL for the stage, so there is nothing to ask. */
export interface NoUrl {
  readonly kind: "no-url";
  readonly stage: string;
}

type Absent = Unreadable | NoUrl;

/** What the subscriber gate knows of the service it reads from. */
export type PublisherView =
  | { readonly kind: "serves"; readonly served: Served }
  | Absent
  | { readonly kind: "no-checkout" };

/** What the publisher gate knows of a service that may read this one. */
export type SubscriberView = { readonly kind: "reads"; readonly reads: readonly Read[] } | Absent;

const absent = (name: string, view: Absent): Outcome =>
  view.kind === "unread"
    ? failure(`Cannot read the contract of ${name} at ${view.where}: ${view.why}.`, name)
    : skip(`contracts: SKIP ${name}: no ${view.stage} URL in services.json.`);

const byMessage = (left: Outcome, right: Outcome): number =>
  left.message.localeCompare(right.message, "en");

/**
 * The outcomes with each sentence once and in the order of the sentences, so the verdict and the
 * text of a run do not depend on the order the services or the reads came in.
 */
const settle = (outcomes: readonly Outcome[]): readonly Outcome[] =>
  [...new Map(outcomes.map((outcome) => [outcome.message, outcome])).values()].toSorted(byMessage);

const versionList = (versions: readonly number[]): string =>
  versions.map((version) => `v${String(version)}`).join(", ");

const subscriberOutcome = (
  read: Read,
  view: PublisherView | undefined,
  repository: string,
): Outcome => {
  const { publisher, type, version } = read;
  if (view === undefined) {
    return failure(
      `${publisher} is not in services.json in ${repository}. Add it there first.`,
      publisher,
    );
  }
  if (view.kind === "no-checkout") {
    return skip(
      `contracts: SKIP ${publisher}: no live contract and no checkout at ../${publisher}.`,
    );
  }
  if (view.kind !== "serves") {
    return absent(publisher, view);
  }
  const versions = view.served.get(type);
  if (versions === undefined) {
    return failure(`${publisher} does not publish ${type}. Deploy ${publisher} first.`, publisher);
  }
  if (!versions.includes(version)) {
    return failure(
      `${publisher} does not serve ${type} v${String(version)} yet; it serves ${versionList(versions)}. Deploy ${publisher} first.`,
      publisher,
    );
  }
  return pass(`contracts: ${publisher} serves ${type} v${String(version)}`);
};

/**
 * What this service reads must be served by its publisher: the type, at that version. A publisher
 * that is not in `publishers` is one the registry does not list.
 */
export const subscriberGate = (
  reads: readonly Read[],
  publishers: ReadonlyMap<string, PublisherView>,
  repository: string,
): readonly Outcome[] =>
  settle(reads.map((read) => subscriberOutcome(read, publishers.get(read.publisher), repository)));

/** What the publisher gate checks: this service, and every other service that may read it. */
export interface PublisherInputs {
  /** The name of this service. */
  readonly self: string;
  /** What this service is about to serve, which is what its contract file holds. */
  readonly served: Served;
  /** Every other registered service, by name. */
  readonly subscribers: ReadonlyMap<string, SubscriberView>;
  readonly producers: readonly QueueProducer[];
  readonly subscriptions: readonly Subscription[];
}

/** The findings that say a binding or an entry is not wanted, which a subscriber that cannot be heard may still want. */
const unwantedKinds: ReadonlySet<FindingKind> = new Set(["extra-binding", "extra-entry"]);

/**
 * Nothing this service stops serving may still be read, and the producer bindings and entries of
 * `subscriptions.json` must be exactly those of the services that read it. A subscriber whose
 * contract was not read, or that still reads a type this service dropped, is not told that its
 * binding is extra: what it reads is not known, or the finding about the type already says it.
 */
export const publisherGate = ({
  self,
  served,
  subscribers,
  producers,
  subscriptions,
}: PublisherInputs): readonly Outcome[] => {
  const views = [...subscribers];
  const outcomes = views.flatMap(([subscriber, view]): Outcome[] => {
    if (view.kind !== "reads") {
      return [absent(subscriber, view)];
    }
    const bound = producers.some(({ queue }) => queue === queueNameFor(self, subscriber));
    return view.reads
      .filter((read) => read.publisher === self)
      .flatMap(({ type, version }): Outcome[] => {
        const versions = served.get(type);
        if (versions === undefined) {
          return [
            failure(
              `${type} is still read by ${subscriber}. Keep it until ${subscriber} stops reading it.`,
              subscriber,
            ),
          ];
        }
        if (!versions.includes(version)) {
          return [
            failure(
              `${type} v${String(version)} is still read by ${subscriber}. Keep it until ${subscriber} reads a newer version.`,
              subscriber,
            ),
          ];
        }
        return bound
          ? [
              pass(
                `contracts: ${subscriber} reads ${type} v${String(version)}, still served; binding present`,
              ),
            ]
          : [];
      });
  });
  const observations = views.flatMap(([service, view]) =>
    view.kind === "reads" ? [{ service, reads: view.reads }] : [],
  );
  const expected = expectedSubscribers(self, [...served.keys()], observations);
  const unheard = new Set(
    views.flatMap(([subscriber, view]) =>
      view.kind !== "reads" || view.reads.some(({ publisher }) => publisher === self)
        ? [subscriber]
        : [],
    ),
  );
  const findings = bindingFindings(self, expected, producers, subscriptions)
    .filter(
      ({ kind, subscriber }) =>
        !(unwantedKinds.has(kind) && subscriber !== undefined && unheard.has(subscriber)),
    )
    .map(({ message, subscriber }) => failure(message, subscriber));
  return settle([...outcomes, ...findings]);
};

/** What a run prints, split by where each line goes, and the exit code it ends with. */
export interface Rendered {
  readonly code: 0 | 1;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

const plural = (count: number, one: string, many: string): string =>
  `${String(count)} ${count === 1 ? one : many}`;

const either = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * The lines of a run. Passes and skips are said, and each failure is a line of its own, then how
 * many there were. After a deploy a failure line is marked as one found then, and the last line says
 * what to do: the previous version of this service, or the deploy of each service the failures name.
 */
export const render = (outcomes: readonly Outcome[], afterDeploy: boolean): Rendered => {
  const said = outcomes.filter(({ result }) => result !== "fail").map(({ message }) => message);
  const failures = outcomes.filter(({ result }) => result === "fail");
  if (failures.length === 0) {
    const passed = outcomes.filter(({ result }) => result === "pass").length;
    return {
      code: 0,
      stdout: [
        ...said,
        `contracts: ok (${String(passed)} passed, ${String(said.length - passed)} skipped)`,
      ],
      stderr: [],
    };
  }
  const others = [
    ...new Set(failures.flatMap(({ service }) => (service === undefined ? [] : [service]))),
  ].toSorted((left, right) => left.localeCompare(right, "en"));
  return {
    code: 1,
    stdout: said,
    stderr: [
      ...failures.map(({ message }) => `${afterDeploy ? "After deploy: " : ""}${message}`),
      `contracts: FAIL (${plural(failures.length, "problem", "problems")})`,
      ...(afterDeploy
        ? [
            `Redeploy the previous version${others.length === 0 ? "" : ` or deploy ${either.format(others)}`}.`,
          ]
        : []),
    ],
  };
};

/** The lines of two gates in the order given, each sentence once. */
const merge = (...gates: readonly (readonly Outcome[])[]): readonly Outcome[] => [
  ...new Map(gates.flat().map((outcome) => [outcome.message, outcome])).values(),
];

/** What the command touches outside itself, so a test can stand in for it. */
export interface Io {
  /** The folder the command runs in. */
  readonly cwd: string;
  /** The text of the file at `path`, or an error that says why it cannot be read. */
  readonly read: (path: string) => string;
  /** Whether a file or a folder is at `path`. */
  readonly exists: (path: string) => boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The `registry` of the `kit.config.ts` of the service at `root`, or an error that says why it cannot be had. */
  readonly settings: (root: string) => Promise<RegistryConfig>;
  /** The text of `services.json` in `repository` (`owner/name`), or an error that says why it cannot be had. */
  readonly registry: (repository: string) => string;
  /** What `url` answers to a request with `key` as its bearer key, or an error for no answer. */
  readonly contract: (url: string, key: string) => Promise<ContractAnswer>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Hides the value of each secret the run holds, wherever it turns up in what is printed. */
export const redactor = (env: Io["env"]): ((text: string) => string) => {
  const secrets = [readKeyName, registryTokenName]
    .flatMap((name) => {
      const value = env[name];
      return value === undefined || value === "" ? [] : [value];
    })
    .toSorted((left, right) => right.length - left.length);
  return (text) =>
    secrets.reduce((hidden, secret) => hidden.split(secret).join("[redacted]"), text);
};

interface Options {
  readonly command: "check" | "live";
  readonly stage: Stage;
  readonly afterDeploy: boolean;
  readonly root: string;
}

const isStage = (value: string): value is Stage => stages.some((stage) => stage === value);

const parseOptions = (argv: readonly string[], cwd: string): Result<Options | "help", string> => {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: {
        stage: { type: "string" },
        "after-deploy": { type: "boolean" },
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
    if ((command !== "check" && command !== "live") || rest.length > 0) {
      return fail("Say what to do: check or live.");
    }
    const stage = values.stage ?? "production";
    if (!isStage(stage)) {
      return fail(`--stage is one of ${stages.join(", ")}, not ${stage}.`);
    }
    const afterDeploy = values["after-deploy"] === true;
    if (afterDeploy && command !== "live") {
      return fail("--after-deploy belongs to live: only a deploy has an after.");
    }
    return ok({ command, stage, afterDeploy, root: resolve(values.root ?? cwd) });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
};

/** Why an error says a read failed, without the name of the class that threw it. */
const whyOf = (error: unknown): string => reasonOfFailure(error).replace(/^Error: /u, "");

/** The secrets a live run needs and does not have, one sentence for each. */
const missingSecrets = (env: Io["env"], repository: string): readonly string[] => {
  const unset = (name: string): boolean => (env[name] ?? "") === "";
  return [
    ...(unset(registryTokenName) && env["GITHUB_ACTIONS"] === "true" && unset("REGISTRY_FILE")
      ? [
          `${registryTokenName} is not set, so services.json in ${repository} cannot be read. Add it as a repository secret: a fine-grained token with Contents read on ${repository} only.`,
        ]
      : []),
    ...(unset(readKeyName)
      ? [
          `${readKeyName} is not set, so no contract can be read. Add it as a repository secret with the value of the Worker secret; make rotate-contract-key writes both.`,
        ]
      : []),
  ];
};

/** This service as the gates see it: what its files and its contract file say. */
interface Local {
  readonly name: string;
  readonly served: Served;
  readonly reads: readonly Read[];
  readonly producers: readonly QueueProducer[];
  readonly subscriptions: readonly Subscription[];
}

/**
 * What the gates read of the contract a contract file's text holds, or what is wrong with the text.
 * A field the gates do not read is left alone, so a file a newer kit wrote is read as one of this kit.
 */
const parseContract = (text: string): Result<ContractView, string> => {
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return fail("the file is not JSON");
  }
  const parsed = parseContractView(json);
  return parsed.ok ? parsed : fail(`the file is not a contract (${parsed.error})`);
};

const cannotReadContract = (why: string): Result<never, readonly string[]> =>
  fail([`Cannot read ${contractFile}: ${why}. Run make contract.`]);

const loadLocal = (root: string, read: Io["read"]): Result<Local, readonly string[]> => {
  const files = readServiceFiles(root, read);
  if (!files.ok) {
    return fail(files.problems);
  }
  let text: string;
  try {
    text = read(join(root, contractFile));
  } catch (error) {
    return cannotReadContract(whyOf(error));
  }
  const contract = parseContract(text);
  if (!contract.ok) {
    return cannotReadContract(contract.error);
  }
  const { config, subscriptions } = files.files;
  return ok({
    name: config.name,
    served: servedOf(contract.value.events),
    reads: contract.value.reads,
    producers: config.producers,
    subscriptions,
  });
};

/** What a checkout of `publisher` next to this service says it serves. */
const checkoutView = (publisher: string, root: string, io: Io): PublisherView => {
  const folder = resolve(root, "..", publisher);
  if (!io.exists(folder)) {
    return { kind: "no-checkout" };
  }
  const where = `../${publisher}/${contractFile}`;
  let text: string;
  try {
    text = io.read(join(folder, contractFile));
  } catch (error) {
    return { kind: "unread", where, why: whyOf(error) };
  }
  const contract = parseContract(text);
  return contract.ok
    ? { kind: "serves", served: servedOf(contract.value.events) }
    : { kind: "unread", where, why: contract.error };
};

/** What a registered service's live `/contract` said. */
type Live =
  | { readonly kind: "body"; readonly served: Served; readonly reads: readonly Read[] }
  | Absent;

/** What `name`, the service registered at `base`, said when asked for its contract. */
const readLive = async (name: string, base: string, key: string, io: Io): Promise<Live> => {
  const where = contractUrl(base);
  const unread = (why: string): Live => ({ kind: "unread", where, why });
  let answer: ContractAnswer;
  try {
    answer = await io.contract(where, key);
  } catch (error) {
    return unread(whyOf(error));
  }
  if (answer.status < 200 || answer.status > 299) {
    return unread(`HTTP ${String(answer.status)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(answer.body) as unknown;
  } catch {
    return unread("the body is not JSON");
  }
  const parsed = parseContractBody(json, name);
  return parsed.ok
    ? { kind: "body", served: servedOf(parsed.value.events), reads: parsed.value.reads }
    : unread(notAContract(parsed.error));
};

/** Every one of `services` asked for its contract at its URL for `stage`, all at once. */
const readAll = async (
  services: readonly Service[],
  stage: Stage,
  key: string,
  io: Io,
): Promise<ReadonlyMap<string, Live>> =>
  new Map(
    await Promise.all(
      services.map(async (service): Promise<readonly [string, Live]> => {
        const base = service.urls[stage];
        return [
          service.name,
          base === undefined
            ? { kind: "no-url", stage }
            : await readLive(service.name, base, key, io),
        ];
      }),
    ),
  );

const asPublisher = (live: Live): PublisherView =>
  live.kind === "body" ? { kind: "serves", served: live.served } : live;

const asSubscriber = (live: Live): SubscriberView =>
  live.kind === "body" ? { kind: "reads", reads: live.reads } : live;

/** The lines of both gates for `options`, or the failures that stop them running. */
const gather = async (options: Options, io: Io): Promise<readonly Outcome[]> => {
  const live = options.command === "live";
  let settings: RegistryConfig;
  try {
    settings = await io.settings(options.root);
  } catch (error) {
    return [failure(`Cannot read the registry settings: ${whyOf(error)}`)];
  }
  const { repository } = settings;
  const secrets = live ? missingSecrets(io.env, repository) : [];
  if (secrets.length > 0) {
    return secrets.map((message) => failure(message));
  }
  const loaded = loadLocal(options.root, io.read);
  if (!loaded.ok) {
    return loaded.error.map((message) => failure(message));
  }
  const local = loaded.value;
  const key = io.env[readKeyName] ?? "";
  const registry = live || key !== "" ? readRegistryWith(() => io.registry(repository)) : undefined;
  if (live && registry !== undefined && !registry.ok) {
    return registry.error.map((message) => failure(message));
  }
  // A service the registry does not list is read by nobody: every gate below would say its bindings
  // are extra, which is the wrong reason. It is the one thing to put right first.
  if (registry?.ok === true && !registry.value.some(({ name }) => name === local.name)) {
    return [failure(`${local.name} is not in services.json in ${repository}. Add it there first.`)];
  }
  const services =
    registry?.ok === true
      ? await readAll(
          registry.value.filter(({ name }) => name !== local.name),
          options.stage,
          key,
          io,
        )
      : undefined;
  const ownView: PublisherView = { kind: "serves", served: local.served };
  const publishers = new Map<string, PublisherView>(
    [...new Set(local.reads.map(({ publisher }) => publisher))].flatMap((name) => {
      if (name === local.name) {
        return [[name, ownView]];
      }
      if (services === undefined) {
        return [[name, checkoutView(name, options.root, io)]];
      }
      const found = services.get(name);
      return found === undefined ? [] : [[name, asPublisher(found)]];
    }),
  );
  const subscriberLines = subscriberGate(local.reads, publishers, repository);
  if (services === undefined) {
    const why = registry?.ok === false ? registry.error.join(" ") : `no ${readKeyName}.`;
    return merge(subscriberLines, [skip(`contracts: SKIP publisher gate: ${why}`)]);
  }
  return merge(
    subscriberLines,
    publisherGate({
      self: local.name,
      served: local.served,
      subscribers: new Map([...services].map(([name, found]) => [name, asSubscriber(found)])),
      producers: local.producers,
      subscriptions: local.subscriptions,
    }),
  );
};

/** Runs the command with `argv` (the arguments after the script's name) and returns its exit code. */
export const main = async (argv: readonly string[], io: Io): Promise<number> => {
  const redact = redactor(io.env);
  const say = (lines: readonly string[], to: (text: string) => void): void => {
    for (const line of lines) {
      to(redact(`${line}\n`));
    }
  };
  const parsed = parseOptions(argv, io.cwd);
  if (!parsed.ok) {
    io.stderr(redact(`${parsed.error}\n\n${usage}`));
    return 2;
  }
  if (parsed.value === "help") {
    io.stdout(usage);
    return 0;
  }
  const { code, stdout, stderr } = render(await gather(parsed.value, io), parsed.value.afterDeploy);
  say(stdout, io.stdout);
  say(stderr, io.stderr);
  return code;
};

/** `service-kit contracts`: the gates of the service at `root` against the services around it. */
export const run = (argv: readonly string[], root: string): Promise<number> =>
  main(argv, {
    cwd: root,
    read: (path) => readFileSync(path, "utf8"),
    exists: existsSync,
    env: process.env,
    settings: async (folder) => (await loadKitConfig(folder)).registry,
    registry: (repository) => liveRegistry(process.env, repository),
    contract: (url, key) => liveContract(url, key),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
