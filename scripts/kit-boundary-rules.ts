import type { DependencyType, IRegularForbiddenRuleType } from "dependency-cruiser";

/**
 * The dependency-cruiser rules of this package's own `src/`: which area may import which, and which
 * npm packages each may take. They are not shipped. A service uses the rules in
 * `src/lib/boundary-rules.ts`, which describe the service's folders and what each may take from this
 * package. `.dependency-cruiser.mjs` exports `forbidden` from here, and `options` from there.
 *
 * The areas of `src/`:
 * - `core`: the modules a service imports. It imports only itself. Each helper folder may import
 *   the packages `helperFolders` lists for it, and a module outside every helper folder imports none.
 * - `lib`, `gates` and `ops`: what the commands run. They import one another and `core`.
 * - `cli`: the `service-kit` command. It imports the commands and their helpers, and nothing imports it.
 */

/**
 * The folders of `src/core` that hold the code for one technology, and the only packages each may
 * import. A key is the folder's path below `src/core`.
 */
export const helperFolders = {
  "adapters/d1": ["drizzle-orm"],
  "adapters/memory": [],
  "adapters/postgres": ["drizzle-orm"],
  "adapters/workers": [],
  schemas: ["zod"],
  "shared/log": [],
} as const satisfies Record<string, readonly string[]>;

/**
 * An import of `src/cli` is reported by `nothing-imports-cli` alone, so the rules on what core and
 * the commands may import leave it out.
 */

/** The folders of `src/` the rules classify. A file anywhere else is refused. */
export const areas = ["core", "lib", "gates", "ops", "cli"] as const;

/** Every folder the gate reads. */
export const cruisedFolders: readonly string[] = ["src"];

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

const packagePatterns = (names: readonly string[]): string[] =>
  names.map((name) => `(^|/)node_modules/${escapeRegExp(name)}/`);

const zone = {
  core: "^src/core/",
  tools: "^src/(?:gates|ops|lib)/",
  toolsAndCore: "^src/(?:gates|ops|lib|core)/",
  cli: "^src/cli/",
  cliAndTools: "^src/(?:cli|gates|ops|lib)/",
  everyFile: "^src/",
  classified: `^src/(?:${areas.join("|")})/`,
  d1: "^src/core/adapters/d1/",
  postgres: "^src/core/adapters/postgres/",
};

const helperFolderPaths = Object.keys(helperFolders).map((key) => `^src/core/${key}/`);

/** The D1 binding and the SQLite code of Drizzle: what only the D1 folders and the commands may name. */
const d1Modules = String.raw`^src/core/adapters/d1/database\.ts$|(?:^|/)node_modules/drizzle-orm/(?:d1|sqlite-core)/`;

/** Drizzle itself, which holds the `sql` template. The code `d1Modules` names is left out. */
const drizzleModules = "(?:^|/)node_modules/drizzle-orm/";

/** The only folders that may name the D1 binding or Drizzle's SQLite code: its own, and the commands that read its tables. */
const d1Folders = [zone.d1, zone.tools];

/** The only folders that may name Drizzle: the D1 folders and the Postgres helpers. */
const databaseFolders = [...d1Folders, zone.postgres];

/** Modules the Workers runtime provides, which no package on disk holds, so they cannot resolve. */
const runtimeModules = "^cloudflare:";

const vendorRule = (
  from: string,
  fromNot: readonly string[],
  packages: readonly string[],
): IRegularForbiddenRuleType => ({
  name: "no-vendor-outside-technology-helper",
  comment:
    "A package may be imported only in a technology folder of src/core, and there only the packages that folder lists in helperFolders. The rest of core imports none.",
  severity: "error",
  from: fromNot.length === 0 ? { path: from } : { path: from, pathNot: [...fromNot] },
  to: { dependencyTypes: packageTypes, pathNot: packagePatterns(packages) },
});

export const forbidden: IRegularForbiddenRuleType[] = [
  {
    name: "core-imports-only-core",
    comment: "src/core may import only itself, because every service depends on it.",
    severity: "error",
    from: { path: zone.core },
    to: { dependencyTypes: ["local"], pathNot: [zone.core, zone.cli] },
  },
  vendorRule(zone.core, helperFolderPaths, []),
  ...Object.entries(helperFolders).map(([key, packages]) =>
    vendorRule(`^src/core/${key}/`, [], packages),
  ),
  {
    name: "kit-tool-imports-only-kit-tools-and-core",
    comment:
      "A gate, an operator tool or a helper in src/gates, src/ops or src/lib may import only another of them and src/core. It reaches the service through kit.config.ts, which it loads at run time.",
    severity: "error",
    from: { path: zone.tools },
    to: { dependencyTypes: ["local"], pathNot: [zone.toolsAndCore, zone.cli] },
  },
  {
    name: "cli-imports-only-cli-and-kit-tools",
    comment:
      "src/cli finds the service root and runs a command. It may import only itself and the gates, ops and lib, so a command does not depend on how it was started.",
    severity: "error",
    from: { path: zone.cli },
    to: { dependencyTypes: ["local"], pathNot: zone.cliAndTools },
  },
  {
    name: "nothing-imports-cli",
    comment:
      "Nothing imports src/cli, because it is the root where the commands are listed and run.",
    severity: "error",
    from: { path: zone.everyFile, pathNot: zone.cli },
    to: { path: zone.cli },
  },
  {
    name: "d1-only-in-d1-folders",
    comment:
      "The D1 binding (src/core/adapters/d1/database.ts), drizzle-orm/d1 and drizzle-orm/sqlite-core may be imported only in src/core/adapters/d1 and the commands (gates, ops, lib), whatever else a folder may import.",
    severity: "error",
    from: { path: zone.everyFile, pathNot: d1Folders },
    to: { path: d1Modules },
  },
  {
    name: "drizzle-only-in-database-folders",
    comment:
      "Drizzle, with its `sql` template, may be imported only in src/core/adapters/d1, src/core/adapters/postgres and the commands (gates, ops, lib), whatever else a folder may import.",
    severity: "error",
    from: { path: zone.everyFile, pathNot: databaseFolders },
    to: { path: drizzleModules, pathNot: d1Modules },
  },
  {
    name: "no-unclassified-source",
    comment:
      "A source file that imports something must sit in core, lib, gates, ops or cli, so every file falls under a rule.",
    severity: "error",
    from: { path: zone.everyFile, pathNot: zone.classified },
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
    name: "no-runtime-modules",
    comment:
      "A cloudflare: module exists only inside the Workers runtime, and no file of this package runs there. The code that does is in a service.",
    severity: "error",
    from: { path: zone.everyFile },
    to: { path: runtimeModules },
  },
];
