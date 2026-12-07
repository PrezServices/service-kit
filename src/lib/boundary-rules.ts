import type { DependencyType, ICruiseOptions, IRegularForbiddenRuleType } from "dependency-cruiser";

/**
 * The dependency-cruiser rules of a service made from the template: the architecture of its own
 * folders, `src/` and `contract/`, and what each may take from the kit. The service's
 * `.dependency-cruiser.mjs` exports `forbidden` and `options` from here. The kit is an installed
 * package, so dependency-cruiser sees its modules as files under
 * `node_modules/@prez.services/service-kit/dist/`, and the rules name them by that path.
 */

/** The package a service installs the kit as. */
export const kitPackageName = "@prez.services/service-kit";

/**
 * Where dependency-cruiser finds the module `id` of the kit, such as `core/events/outbox`, when a service
 * imports it. The package's `exports` map sends the import to its declaration file, so the path ends
 * in `.d.ts`. A test writes a fake kit package, and the module's file, at this path.
 */
export const kitModulePath = (id: string): string =>
  `node_modules/${kitPackageName}/dist/${id.replace(/\.ts$/u, "")}.d.ts`;

interface Technology {
  readonly packages: readonly string[];
  /** Whether `src/adapters/<key>/` exists. */
  readonly adapter: boolean;
  /**
   * Named exceptions: files outside the technology's own folders that its adapter may also import.
   * Each is a file the code shares between adapters, so each is an exception to the rule that an
   * adapter imports only its own folder, and each is listed here, not matched by a wider pattern.
   */
  readonly shares?: readonly string[];
}

/**
 * The files `src/adapters/` holds outside any technology folder. Both sit there because several
 * adapters share them.
 */
const storedItemFile = "src/adapters/stored-item.ts";
const restErrorsFile = "src/adapters/rest-errors.ts";

/** The Postgres mirror of the D1 tables sits beside them, so the Postgres adapter reads it there. */
const postgresSchemaMirrorFile = "src/adapters/d1/schema.pg.ts";

/**
 * The files the registry and the rules name one by one, because the code puts them outside a
 * technology folder. A test holds that each of these paths exists, so a rename cannot leave an
 * exception that matches nothing.
 */
export const namedAdapterFiles: readonly string[] = [
  storedItemFile,
  restErrorsFile,
  postgresSchemaMirrorFile,
];

/**
 * The one table to extend for a new technology. A key is a folder name, and `*` matches any
 * folder suffix. `packages` are the only npm packages that technology's code may import.
 * `adapter` says whether `src/adapters/<key>/` exists.
 */
const technologies = {
  d1: { packages: ["drizzle-orm"], adapter: true, shares: [storedItemFile] },
  memory: { packages: [], adapter: true, shares: [storedItemFile] },
  postgres: {
    packages: ["drizzle-orm"],
    adapter: true,
    shares: [storedItemFile, postgresSchemaMirrorFile],
  },
  "http-*": { packages: [], adapter: true },
  "cloudflare-email": { packages: [], adapter: true },
  events: { packages: [], adapter: true },
  zod: { packages: ["zod"], adapter: false },
  hono: { packages: ["hono"], adapter: false },
} satisfies Record<string, Technology>;

const testPackages: readonly string[] = ["vitest", "fast-check"];

/** The folders of a service the gate reads. The kit is a package, so it is not one of them. */
export const cruisedFolders: readonly string[] = ["src", "contract"];

const packageTypes: DependencyType[] = [
  "core",
  "npm",
  "npm-dev",
  "npm-optional",
  "npm-peer",
  "npm-bundled",
  "npm-no-pkg",
  "npm-unknown",
];

const escapeRegExp = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const folderPattern = (key: string): string =>
  key
    .split("*")
    .map((part) => escapeRegExp(part))
    .join("[^/]+");

const packagePatterns = (names: readonly string[]): string[] =>
  names.map((name) => `(^|/)node_modules/${escapeRegExp(name)}/`);

const restrict = (
  path: string,
  pathNot: readonly string[],
): { path: string; pathNot?: string[] } =>
  pathNot.length === 0 ? { path } : { path, pathNot: [...pathNot] };

const testFile = String.raw`\.test\.ts$`;
const onlyTestFiles = String.raw`(?=.*\.test\.ts$)`;

/** The built files of the kit package, as dependency-cruiser resolves an import of it. */
const kitDist = `(?:^|/)node_modules/${escapeRegExp(kitPackageName)}/dist/`;

/** A module of the kit by its id, such as `core/events/outbox`, whether it resolves to its `.d.ts` or its `.js`. */
const kitModules = (ids: readonly string[]): string =>
  `${kitDist}(?:${ids.map((id) => escapeRegExp(id.replace(/\.ts$/u, ""))).join("|")})\\.(?:d\\.ts|js)$`;

/**
 * The modules of the kit's `core` that make up how events leave a service: the outbox and its
 * stores, the deliveries and their relay, the feed and its pruning. Each is a path in the kit's
 * `src/`. The inner layers raise plain events and never name any of them. A test in the kit holds
 * that each of these paths exists.
 */
export const outboxFiles: readonly string[] = [
  "core/events/outbox.ts",
  "core/events/delivery.ts",
  "core/events/event-versions.ts",
  "core/events/relay.ts",
  "core/jobs/prune.ts",
  "core/adapters/d1/outbox.ts",
  "core/adapters/memory/outbox.ts",
  "core/schemas/delivery-row.ts",
  "core/schemas/events-schema.ts",
  "core/schemas/feed-head.ts",
  "core/schemas/feed-page.ts",
  "core/schemas/stored-event.ts",
];

/**
 * The modules of the kit's `core` that exist for an HTTP request, a route, a caller or a scheduled
 * run. The inner layers take their input as data and give back a result, and never name any of
 * them. A test in the kit holds that each of these paths exists.
 */
export const httpFiles: readonly string[] = [
  "core/http/serve.ts",
  "core/http/principal.ts",
  "core/http/contract-access.ts",
  "core/jobs/job.ts",
  "core/jobs/scheduled.ts",
  "core/schemas/contract.ts",
  "core/schemas/feature.ts",
  "core/schemas/job.ts",
  "core/schemas/openapi.ts",
  "core/schemas/route.ts",
];

const filesPattern = (files: readonly string[]): string =>
  `^(${files.map((file) => escapeRegExp(file)).join("|")})$`;

/** A file name that marks an events adapter as a receiver of a webhook: a driving adapter. */
const receiverPrefix = "receive-";

const drivenTechnologyFolders = Object.entries(technologies)
  .filter(([key, technology]) => technology.adapter && key !== "events")
  .map(([key]) => folderPattern(key));

const zone = {
  domain: "^src/domain/",
  application: "^src/application/",
  ports: "^src/ports/",
  inner: "^src/(?:domain|application|ports)/",
  rest: "^src/adapters/rest/",
  receivers: `^src/adapters/events/${receiverPrefix}`,
  jobs: "^src/jobs/",
  restErrors: filesPattern([restErrorsFile]),
  storedItem: filesPattern([storedItemFile]),
  kitCore: `${kitDist}core/`,
  kit: kitDist,
  kitHono: `${kitDist}core/hono/`,
  contract: "^contract/",
  src: "^src/",
  /** The files outside the inner layers: a driving adapter, an adapter, a runtime, the app, the contract. */
  outsideInner: "^(?:src/(?!domain/|application/|ports/)|contract/)",
  app: String.raw`^src/app\.ts$`,
  workers: "^src/runtime/workers/",
  memory: "^src/runtime/memory/",
  pglite: "^src/runtime/pglite/",
  runtime: "^src/runtime/",
};

/** The adapters that serve a request or a schedule: a route, a webhook receiver or a job. */
const drivingAdapters = `${zone.rest}|${zone.receivers}|${zone.jobs}`;

/**
 * The adapters a use case drives through a port: a store, an outbox, a client of another service.
 * Their shared `stored-item.ts` counts, because it exists for them.
 */
const drivenAdapters = [
  `^src/adapters/(?:${drivenTechnologyFolders.join("|")})/`,
  `^src/adapters/events/(?!${receiverPrefix})`,
  zone.storedItem,
].join("|");

/** The test files may import these runtimes: they exist to compose fakes and a local database. */
const testRuntimes = [zone.memory, zone.pglite];

interface Named {
  readonly name: string;
  readonly comment: string;
}

interface Layer {
  readonly local: Named;
  /** The rule on the packages a layer may import. A layer with none may import any package. */
  readonly vendor?: Named;
  readonly from: string;
  readonly fromNot: readonly string[];
  readonly allowed: readonly string[];
  /** Targets a dedicated rule reports, so the layer's own rule leaves them out. */
  readonly claimed: readonly string[];
  readonly packages: readonly string[];
}

/**
 * A driving adapter takes a request or a schedule and calls a use case. It may import the use
 * cases, the domain and the ports, the kit's core modules and `contract`, and nothing else.
 */
const drivingLayer = (
  kind: { id: string; label: string },
  from: string,
  extraAllowed: readonly string[] = [],
): Layer => ({
  local: {
    name: `${kind.id}-imports-only-application-domain-ports-core-contract`,
    comment: `${kind.label} may import only the application, domain and ports, the kit's core modules and contract${extraAllowed.length > 0 ? ", and the file it shares with its siblings" : ""}.`,
  },
  vendor: {
    name: `no-vendor-in-${kind.id}`,
    comment: `${kind.label} may not import a package. Reach a vendor through a port, the kit's core modules or contract.`,
  },
  from,
  fromNot: [],
  allowed: [zone.application, zone.domain, zone.ports, zone.contract, ...extraAllowed],
  claimed: [drivenAdapters, drivingAdapters],
  packages: [],
});

const adapterLayer = (key: string, technology: Technology): Layer => ({
  local: {
    name: "adapter-imports-only-own-ports-domain-core",
    comment:
      "An adapter may import only its own technology folder, the ports and domain, the kit's core modules, and the files its technology shares in the registry.",
  },
  vendor: {
    name: "adapter-imports-only-its-technology-packages",
    comment: `An adapter may import only the packages its technology lists in the registry, so ${key} may use ${technology.packages.join(", ") || "none"}.`,
  },
  from: `^src/adapters/(${folderPattern(key)})/`,
  fromNot: key === "events" ? [zone.receivers] : [],
  allowed: [
    key === "events"
      ? `^src/adapters/events/(?!${receiverPrefix})`
      : `^src/adapters/${folderPattern(key)}/`,
    zone.ports,
    zone.domain,
    ...(technology.shares ?? []).map((file) => filesPattern([file])),
  ],
  claimed: [],
  packages: technology.packages,
});

const layers: readonly Layer[] = [
  {
    local: {
      name: "domain-imports-only-itself",
      comment: "The domain may import only the domain. It is plain TypeScript.",
    },
    vendor: {
      name: "no-vendor-in-domain",
      comment:
        "The domain may not import a package or a Node module, zod included. Reach a vendor through a port.",
    },
    from: zone.domain,
    fromNot: [],
    allowed: [zone.domain],
    claimed: [],
    packages: [],
  },
  {
    local: {
      name: "application-imports-only-domain-ports-itself",
      comment:
        "A use case may import only the application, the domain and the ports. It may not import an adapter or the runtime.",
    },
    vendor: {
      name: "no-vendor-in-application",
      comment:
        "A use case may not import a package or a Node module, zod included. Reach a vendor through a port.",
    },
    from: zone.application,
    fromNot: [],
    allowed: [zone.application, zone.domain, zone.ports],
    claimed: [],
    packages: [],
  },
  {
    local: {
      name: "port-imports-only-ports-and-domain",
      comment: "A port may import only the ports and the domain.",
    },
    vendor: {
      name: "no-vendor-in-port",
      comment:
        "A port may not import a package. A port is an interface, so a vendor belongs in an adapter.",
    },
    from: zone.ports,
    fromNot: [],
    allowed: [zone.ports, zone.domain],
    claimed: [],
    packages: [],
  },
  drivingLayer({ id: "rest-adapter", label: "A REST adapter" }, zone.rest, [zone.restErrors]),
  drivingLayer({ id: "event-receiver", label: "An event receiver" }, zone.receivers),
  drivingLayer({ id: "job", label: "A job" }, zone.jobs),
  ...Object.entries(technologies)
    .filter(([, technology]) => technology.adapter)
    .map(([key, technology]) => adapterLayer(key, technology)),
  {
    local: {
      name: "stored-item-imports-only-domain-and-core",
      comment:
        "src/adapters/stored-item.ts, the stored form the item adapters share, may import only the domain and the kit's core modules.",
    },
    vendor: {
      name: "stored-item-imports-only-zod",
      comment: "src/adapters/stored-item.ts may import no package except zod.",
    },
    from: zone.storedItem,
    fromNot: [],
    allowed: [zone.domain],
    claimed: [],
    packages: technologies.zod.packages,
  },
  {
    local: {
      name: "rest-errors-imports-only-application-domain-core-contract",
      comment:
        "src/adapters/rest-errors.ts, the errors the REST adapters share, may import only the application, the domain, the kit's core modules and contract.",
    },
    vendor: {
      name: "no-vendor-in-rest-errors",
      comment: "src/adapters/rest-errors.ts may not import a package.",
    },
    from: zone.restErrors,
    fromNot: [],
    allowed: [zone.application, zone.domain, zone.contract],
    claimed: [],
    packages: [],
  },
  {
    local: {
      name: "app-imports-only-driving-adapters-core-contract",
      comment:
        "src/app.ts may import only the REST adapters, the event receivers, the kit's core modules and contract.",
    },
    vendor: {
      name: "app-imports-only-hono",
      comment: "src/app.ts may import no package except hono.",
    },
    from: String.raw`^src/app(?=\.)`,
    fromNot: [],
    allowed: [zone.rest, zone.receivers, zone.contract, zone.app],
    claimed: [],
    packages: technologies.hono.packages,
  },
  {
    local: {
      name: "contract-imports-only-itself-and-core",
      comment: "contract may import only itself and the kit's core modules.",
    },
    vendor: {
      name: "contract-imports-only-zod",
      comment: "contract may import no package except zod.",
    },
    from: zone.contract,
    fromNot: [],
    allowed: [zone.contract],
    claimed: [],
    packages: technologies.zod.packages,
  },
];

const layerRules = (layer: Layer): IRegularForbiddenRuleType[] =>
  [false, true].flatMap((test) => {
    const from = test
      ? restrict(`${layer.from}${onlyTestFiles}`, layer.fromNot)
      : restrict(layer.from, [...layer.fromNot, testFile]);
    const allowed = test ? [...layer.allowed, ...testRuntimes] : layer.allowed;
    const claimed = [zone.workers, ...layer.claimed, ...(test ? [] : testRuntimes)];
    const packages = test ? [...layer.packages, ...testPackages] : layer.packages;
    // The kit is a package on disk, but a rule on what a folder may take from it names it below.
    const vendorNot = [...packagePatterns(packages), zone.kit];
    const local: IRegularForbiddenRuleType = {
      ...layer.local,
      severity: "error",
      from,
      to: {
        dependencyTypes: ["local"],
        pathNot: [...allowed, ...claimed],
      },
    };
    if (layer.vendor === undefined) {
      return [local];
    }
    return [
      local,
      {
        ...layer.vendor,
        severity: "error",
        from,
        to: {
          dependencyTypes: packageTypes,
          pathNot: vendorNot,
        },
      },
    ];
  });

const everyFile = "^(src|contract)/";

/** Modules the Workers runtime provides, which no package on disk holds, so they cannot resolve. */
const runtimeModules = "^cloudflare:";

/** The only folders that may name D1: its adapters, and the Worker that composes them. */
const d1Folders = ["^src/adapters/d1/", zone.workers];

/**
 * The only folders that may name Drizzle: the D1 folders, the Postgres adapters, and the local
 * Postgres runtime that composes an adapter on PGlite.
 */
const databaseFolders = [...d1Folders, "^src/adapters/postgres/", zone.pglite];

/**
 * What stays inside `d1Folders`: the D1 binding type and `openDatabase`, which the kit's
 * `core/adapters/d1/database` holds, and the Drizzle code for SQLite and D1, `drizzle-orm/d1` and
 * `drizzle-orm/sqlite-core`.
 */
const d1Modules = `${kitDist}core/adapters/d1/database\\.(?:d\\.ts|js)$|(?:^|/)node_modules/drizzle-orm/(?:d1|sqlite-core)/`;

/**
 * Drizzle itself, which holds the `sql` template. dependency-cruiser reads the module an import
 * names, not the name it takes from it, so `sql` is refused as the module `drizzle-orm`. The code
 * `d1Modules` names is left out, because `d1-only-in-d1-folders` reports it.
 */
const drizzleModules = "(?:^|/)node_modules/drizzle-orm/";

const unclassifiedFolders = [...layers.map((layer) => layer.from), zone.runtime];

export const forbidden: IRegularForbiddenRuleType[] = [
  {
    name: "no-driving-adapter-imports-driven-adapter",
    comment:
      "A REST adapter, an event receiver or a job may not import an adapter that stores or sends. It reaches storage and vendors through ports.",
    severity: "error",
    from: { path: drivingAdapters },
    to: { path: drivenAdapters },
  },
  {
    name: "no-driving-adapter-imports-driving-adapter",
    comment:
      "A REST adapter, an event receiver or a job may not import another one, at any depth below its folder, so each stays whole on its own. Its own test file may import it.",
    severity: "error",
    from: {
      path: String.raw`^(src/(?:adapters/rest/|adapters/events/${receiverPrefix}|jobs/).+?)(?:\.test)?\.ts$`,
    },
    to: { path: drivingAdapters, pathNot: String.raw`^$1\.ts$` },
  },
  {
    name: "no-outbox-in-inner-layers",
    comment:
      "The domain, the use cases and the ports may not import the outbox. They raise plain events, and an events adapter turns each into an outbox draft.",
    severity: "error",
    from: { path: zone.inner },
    to: { path: kitModules(outboxFiles) },
  },
  {
    name: "no-http-in-inner-layers",
    comment:
      "The domain, the use cases and the ports may not import HTTP code: a route, a caller, a scheduled run or Hono. A REST adapter maps a request to the input of a use case and its result to an answer.",
    severity: "error",
    from: { path: zone.inner },
    to: { path: `${kitModules(httpFiles)}|${zone.kitHono}` },
  },
  {
    name: "inner-layers-import-no-kit-code",
    comment:
      "The domain, the use cases and the ports are plain TypeScript. They import no kit code, so the service's rules read the same with the kit taken away.",
    severity: "error",
    from: { path: zone.inner },
    to: {
      path: zone.kit,
      pathNot: [kitModules(outboxFiles), kitModules(httpFiles), zone.kitHono],
    },
  },
  {
    name: "service-imports-only-kit-core",
    comment:
      "A service file may import only the kit's core modules, @prez.services/service-kit/core/*. The kit's commands and their helpers read the service through kit.config.ts, so no file of the service imports them.",
    severity: "error",
    from: { path: zone.outsideInner },
    to: { path: zone.kit, pathNot: zone.kitCore },
  },
  {
    name: "nothing-imports-runtime-workers",
    comment:
      "Nothing imports src/runtime/workers, because it is the root where everything is composed.",
    severity: "error",
    from: { path: everyFile, pathNot: zone.workers },
    to: { path: zone.workers },
  },
  {
    name: "only-tests-import-runtime-memory",
    comment:
      "Only a *.test.ts file, or src/runtime/pglite, which builds on it, may import src/runtime/memory, because it composes fakes for tests.",
    severity: "error",
    from: { path: everyFile, pathNot: [zone.memory, zone.pglite, testFile] },
    to: { path: zone.memory },
  },
  {
    name: "only-tests-import-runtime-pglite",
    comment:
      "Only a *.test.ts file may import src/runtime/pglite, because it composes a local Postgres for tests and for serving on a laptop.",
    severity: "error",
    from: { path: everyFile, pathNot: [zone.pglite, testFile] },
    to: { path: zone.pglite },
  },
  {
    name: "d1-only-in-d1-folders",
    comment:
      "The D1 binding (the kit's core/adapters/d1/database), drizzle-orm/d1 and drizzle-orm/sqlite-core may be imported only in src/adapters/d1 and src/runtime/workers, whatever the registry lets a folder import.",
    severity: "error",
    from: { path: everyFile, pathNot: d1Folders },
    to: { path: d1Modules },
  },
  {
    name: "drizzle-only-in-database-folders",
    comment:
      "Drizzle, with its `sql` template, may be imported only in the folders of a database: src/adapters/d1, src/adapters/postgres, src/runtime/workers and src/runtime/pglite, whatever the registry lets a folder import.",
    severity: "error",
    from: { path: everyFile, pathNot: databaseFolders },
    to: { path: drizzleModules, pathNot: d1Modules },
  },
  {
    name: "no-unclassified-source",
    comment:
      "A source file that imports something must sit in a folder of the tree, so every file falls under a rule.",
    severity: "error",
    from: { path: everyFile, pathNot: unclassifiedFolders },
    to: { dependencyTypesNot: ["unknown"] },
  },
  {
    name: "not-to-unresolvable",
    comment:
      "An import must resolve to a file or an installed package, because dependency-cruiser cannot check what it cannot find.",
    severity: "error",
    from: {},
    to: { couldNotResolve: true, pathNot: runtimeModules },
  },
  {
    name: "runtime-modules-only-in-runtime-workers",
    comment:
      "A cloudflare: module exists only inside the Workers runtime, so only src/runtime/workers, the one place the Worker's environment is read, may import it.",
    severity: "error",
    from: { path: everyFile, pathNot: zone.workers },
    to: { path: runtimeModules },
  },
  ...layers.flatMap((layer) => layerRules(layer)),
];

export const options: ICruiseOptions = {
  parser: "swc",
  tsPreCompilationDeps: true,
  preserveSymlinks: true,
  doNotFollow: { path: "node_modules" },
  enhancedResolveOptions: {
    exportsFields: ["exports"],
    conditionNames: ["import", "require", "node", "default", "types"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"],
  },
};
