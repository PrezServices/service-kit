import { applyEdits, modify } from "jsonc-parser";
import type { Subscription } from "../../src/core/delivery.ts";
import { type Io, main } from "../../src/gates/contracts.ts";
import type { RegistryConfig } from "../../src/lib/kit-config.ts";
import type { ContractAnswer } from "../../src/ops/bindings.ts";
import { registryOwner, registryRepository } from "./cli.ts";
import { fixtureConfig } from "./fixture-config.ts";

/** The two types the fixture service publishes, at one version each. */
export const created = "example.item.created";
export const changed = "example.item.changed";

/** The name of this service in the runs below, which the `wrangler.jsonc` of the fixture service holds. */
export const self = "example-service";

/** The folder the command runs in. A publisher's checkout is next to it. */
const root = "/work/example-service";

export interface Event {
  readonly type: string;
  readonly versions: readonly number[];
}

export interface ReadOf {
  readonly publisher: string;
  readonly type: string;
  readonly version: number;
}

/** The contract a `contract.json` holds, with `events` and `reads` and nothing else filled in. */
export const contractOf = (events: readonly Event[], reads: readonly ReadOf[]) => ({
  events: events.map(({ type, versions }) => ({
    type,
    versions: versions.map((version) => ({ version, schema: { type: "object" } })),
  })),
  api: {},
  subscriptions: [],
  reads,
});

/** A `contract.json` holding `events` and `reads`, as `make contract` writes it. */
export const contractText = (events: readonly Event[], reads: readonly ReadOf[] = []): string =>
  JSON.stringify(contractOf(events, reads));

/** What `GET /contract` answers for a service that publishes `events` and reads `reads`. */
export const liveBody = (
  service: string,
  events: readonly Event[],
  reads: readonly ReadOf[] = [],
): ContractAnswer => ({
  status: 200,
  body: JSON.stringify({ service, version: "v-live", ...contractOf(events, reads) }),
});

interface Listed {
  readonly name: string;
  readonly urls: Readonly<Record<string, string>>;
}

/** A registered service that runs on production at `https://<name>.example.com`, and on dev at the dev one. */
export const service = (
  name: string,
  stages: readonly ("production" | "dev")[] = ["production"],
): Listed => ({
  name,
  urls: Object.fromEntries(
    stages.map((stage) => [
      stage,
      stage === "production" ? `https://${name}.example.com` : `https://dev.${name}.example.com`,
    ]),
  ),
});

/** A registry that lists exactly `services`, this service only when it is one of them. */
export const registryExactly = (...services: readonly Listed[]): string =>
  JSON.stringify({ services });

/**
 * The registry of a service that was registered before it was built: `services` and this service,
 * which comes first unless it is one of `services` already.
 */
export const registryOf = (...services: readonly Listed[]): string =>
  registryExactly(
    ...(services.some(({ name }) => name === self) ? [] : [service(self)]),
    ...services,
  );

/** The URL a service's contract is read at on production. */
export const contractUrlOf = (name: string): string => `https://${name}.example.com/contract`;

export const entry = (subscriber: string, types: readonly string[] = [created]): Subscription => ({
  subscriber,
  types,
  transport: "queue",
  binding: `TO_${subscriber.toUpperCase()}`,
});

/** The template's `wrangler.jsonc` with a producer binding for each of `subscribers`. */
export const wranglerFor = (subscribers: readonly string[]): string => {
  const producers = subscribers.map((subscriber) => ({
    binding: `TO_${subscriber.toUpperCase()}`,
    queue: `${self}-to-${subscriber}`,
  }));
  return producers.length === 0
    ? fixtureConfig
    : applyEdits(fixtureConfig, modify(fixtureConfig, ["queues"], { producers }, {}));
};

export const subscriptionsFor = (subscribers: readonly string[]): string =>
  JSON.stringify({ subscriptions: subscribers.map((subscriber) => entry(subscriber)), reads: [] });

/** What this service publishes in the runs below: the two types of the template, at v1. */
export const published: readonly Event[] = [
  { type: created, versions: [1] },
  { type: changed, versions: [1] },
];

export const ledgerRead: ReadOf = { publisher: "ledger", type: "ledger.entry.posted", version: 2 };

export interface Setup {
  /** The files of this service by name, relative to its folder. Each one is replaced by the same name here. */
  readonly files?: Readonly<Record<string, string>>;
  /**
   * The `contract.json` of each checkout of another service next to this one, by service name. `null`
   * is a checkout that is there with no contract file in it.
   */
  readonly checkouts?: Readonly<Record<string, string | null>>;
  /** The files of this service, by name relative to its folder, that are not there. */
  readonly without?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly registry?: string | Error;
  /** The `registry` of `kit.config.ts`, or an error for a config that cannot be loaded. */
  readonly settings?: RegistryConfig | Error;
  /** What each contract URL answers. A URL that is not here cannot be reached. */
  readonly contracts?: Readonly<Record<string, ContractAnswer | Error>>;
  readonly argv?: readonly string[];
  /** What this service publishes. It is the `events` of its own `contract.json`. */
  readonly events?: readonly Event[];
  /** What this service reads. It is the `reads` of its own `contract.json`. */
  readonly reads?: readonly ReadOf[];
  /** The subscribers this service has a binding and an entry for. */
  readonly subscribers?: readonly string[];
}

export interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  /** The contract URLs asked, with the key sent to each, in the order they were asked. */
  readonly asked: readonly { url: string; key: string }[];
  /** Whether the registry was fetched. */
  readonly registryRead: boolean;
  /** The repository the registry was fetched from, each time it was fetched. */
  readonly registriesRead: readonly string[];
}

/** Runs `service-kit contracts` against the files and the services of `setup`, none of them real. */
export const run = async ({
  files = {},
  checkouts = {},
  without = [],
  env = { CONTRACT_READ_KEY: "secret-key" },
  registry = registryOf(),
  settings = { repository: registryRepository, owner: registryOwner },
  contracts = {},
  argv = ["check"],
  events = published,
  reads = [ledgerRead],
  subscribers = [],
}: Setup = {}): Promise<Run> => {
  const out: string[] = [];
  const err: string[] = [];
  const asked: { url: string; key: string }[] = [];
  let registryRead = false;
  const registriesRead: string[] = [];
  const at = new Map<string, string>([
    [`${root}/wrangler.jsonc`, wranglerFor(subscribers)],
    [`${root}/subscriptions.json`, subscriptionsFor(subscribers)],
    [`${root}/contract/generated/contract.json`, contractText(events, reads)],
    ...Object.entries(checkouts).map(([name, text]): [string, string] =>
      text === null
        ? [`/work/${name}/package.json`, "{}"]
        : [`/work/${name}/contract/generated/contract.json`, text],
    ),
    ...Object.entries(files).map(([name, text]): [string, string] => [`${root}/${name}`, text]),
  ]);
  for (const name of without) {
    at.delete(`${root}/${name}`);
  }
  const io: Io = {
    cwd: root,
    read: (path) => {
      const text = at.get(path);
      if (text === undefined) {
        throw new Error(`ENOENT: no such file, open '${path}'`);
      }
      return text;
    },
    exists: (path) =>
      [...at.keys()].some((known) => known === path || known.startsWith(`${path}/`)),
    env,
    settings: () =>
      settings instanceof Error ? Promise.reject(settings) : Promise.resolve(settings),
    registry: (repository) => {
      registryRead = true;
      registriesRead.push(repository);
      if (registry instanceof Error) {
        throw registry;
      }
      return registry;
    },
    contract: (url, bearer) => {
      asked.push({ url, key: bearer });
      const answer = contracts[url];
      if (answer === undefined) {
        return Promise.reject(new Error("connect ECONNREFUSED"));
      }
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  const code = await main(argv, io);
  return { code, out: out.join(""), err: err.join(""), asked, registryRead, registriesRead };
};
