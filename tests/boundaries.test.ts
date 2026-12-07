import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { helperFolders } from "../scripts/kit-boundary-rules.ts";
import {
  httpFiles,
  kitModulePath,
  kitPackageName,
  outboxFiles,
  options as serviceOptions,
} from "../src/lib/boundary-rules.ts";
import { type BoundaryReport, runBoundaries } from "../src/lib/cruise.ts";

const repo = resolve(import.meta.dirname, "..");
const kitConfig = join(repo, ".dependency-cruiser.mjs");
const serviceConfig = join(repo, "tests", "support", "service-dependency-cruiser.mjs");

const roots: string[] = [];

const writeTree = (files: Readonly<Record<string, string>>): string => {
  const root = mkdtempSync(join(tmpdir(), "boundaries-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
};

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

const byName = (a: string, b: string): number => a.localeCompare(b);

const imports = (specifiers: readonly string[]): string =>
  `${specifiers.map((specifier) => `import "${specifier}";`).join("\n")}\nexport {};\n`;

/** The relative specifier that makes `file` import `target`. */
const importOf = (file: string, target: string): string => {
  const relativePath = relative(dirname(file), target);
  return relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
};

const violatedRules = (report: BoundaryReport, from: string, to: string): string[] =>
  [
    ...new Set(
      report.violations
        .filter((violation) => violation.from === from && violation.to === to)
        .map((violation) => violation.rule),
    ),
  ].toSorted(byName);

const installedPackages = ["zod", "drizzle-orm", "jsonc-parser", "vitest", "hono"] as const;

/** The subfolders of `drizzle-orm` the rules tell apart: the D1 driver, SQLite, and Postgres. */
const drizzleSubpaths = ["d1", "sqlite-core", "pg-core"] as const;

const fakePackages = (): Record<string, string> => ({
  "package.json": JSON.stringify({
    name: "fixture",
    dependencies: Object.fromEntries(installedPackages.map((name) => [name, "1.0.0"])),
  }),
  ...Object.fromEntries(
    installedPackages.flatMap((name) => [
      [
        `node_modules/${name}/package.json`,
        JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
      ],
      [`node_modules/${name}/index.js`, "module.exports = {};\n"],
    ]),
  ),
  ...Object.fromEntries(
    drizzleSubpaths.map((folder) => [
      `node_modules/drizzle-orm/${folder}/index.js`,
      "module.exports = {};\n",
    ]),
  ),
});

/** The rules and the files they report, when this package's rules read `files` beside the fake packages. */
const only = async (files: Record<string, string>): Promise<{ rule: string; from: string }[]> => {
  const report = await runBoundaries(
    writeTree({ ...fakePackages(), ...files }),
    ["src"],
    {},
    kitConfig,
  );
  expect(report.uncruised).toEqual([]);
  return report.violations.map((violation) => ({ rule: violation.rule, from: violation.from }));
};

const specifierOf = (id: string): string => `${kitPackageName}/${id}`;

const sourceFiles = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(folder, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(folder, entry.name)]
        : [],
  );

/** The lines of `file` that are code, not a comment. */
const codeLines = (file: string): string[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => {
      const text = line.trim();
      return !(text.startsWith("//") || text.startsWith("*") || text.startsWith("/*"));
    });

const rule = {
  ok: "allowed",
  coreLocal: "core-imports-only-core",
  coreVendor: "no-vendor-outside-technology-helper",
  toolLocal: "kit-tool-imports-only-kit-tools-and-core",
  cliLocal: "cli-imports-only-cli-and-kit-tools",
  nothingCli: "nothing-imports-cli",
  d1Only: "d1-only-in-d1-folders",
  drizzleOnly: "drizzle-only-in-database-folders",
} as const;

type Verdict = (typeof rule)[keyof typeof rule];

describe("the rules of this package's own src", () => {
  const importerIds = [
    "core",
    "coreShared",
    "coreAdapters",
    "coreD1",
    "corePostgres",
    "coreZod",
    "coreMemory",
    "coreLog",
    "coreWorkers",
    "lib",
    "gates",
    "ops",
    "cli",
  ] as const;

  const targetIds = [
    "sameFolder",
    "core",
    "coreShared",
    "coreAdapters",
    "coreD1",
    "coreD1Database",
    "corePostgres",
    "coreZod",
    "coreMemory",
    "coreLog",
    "coreWorkers",
    "lib",
    "gates",
    "ops",
    "cli",
    "stray",
    "zod",
    "drizzleOrm",
    "drizzleD1",
    "drizzleSqlite",
    "drizzlePg",
    "nodeBuiltin",
    "otherPackage",
    "vitest",
  ] as const;

  type ImporterId = (typeof importerIds)[number];
  type TargetId = (typeof targetIds)[number];

  const importerFile: Record<ImporterId, string> = {
    core: "src/core/events/importer.ts",
    coreShared: "src/core/shared/importer.ts",
    coreAdapters: "src/core/adapters/importer.ts",
    coreD1: "src/core/adapters/d1/importer.ts",
    corePostgres: "src/core/adapters/postgres/importer.ts",
    coreZod: "src/core/schemas/importer.ts",
    coreMemory: "src/core/adapters/memory/importer.ts",
    coreLog: "src/core/shared/log/importer.ts",
    coreWorkers: "src/core/adapters/workers/importer.ts",
    lib: "src/lib/importer.ts",
    gates: "src/gates/importer.ts",
    ops: "src/ops/importer.ts",
    cli: "src/cli/importer.ts",
  };

  type PackageId =
    | "zod"
    | "drizzleOrm"
    | "drizzleD1"
    | "drizzleSqlite"
    | "drizzlePg"
    | "nodeBuiltin"
    | "otherPackage"
    | "vitest";

  const packageImport: Record<PackageId, { specifier: string; edgeTo: string }> = {
    zod: { specifier: "zod", edgeTo: "node_modules/zod/index.js" },
    drizzleOrm: { specifier: "drizzle-orm", edgeTo: "node_modules/drizzle-orm/index.js" },
    drizzleD1: { specifier: "drizzle-orm/d1", edgeTo: "node_modules/drizzle-orm/d1/index.js" },
    drizzleSqlite: {
      specifier: "drizzle-orm/sqlite-core",
      edgeTo: "node_modules/drizzle-orm/sqlite-core/index.js",
    },
    drizzlePg: {
      specifier: "drizzle-orm/pg-core",
      edgeTo: "node_modules/drizzle-orm/pg-core/index.js",
    },
    nodeBuiltin: { specifier: "node:fs", edgeTo: "fs" },
    otherPackage: {
      specifier: "jsonc-parser",
      edgeTo: "node_modules/jsonc-parser/index.js",
    },
    vitest: { specifier: "vitest", edgeTo: "node_modules/vitest/index.js" },
  };

  const isPackageId = (id: TargetId): id is PackageId => id in packageImport;

  const targetFile: Record<Exclude<TargetId, "sameFolder" | PackageId>, string> = {
    core: "src/core/events/target.ts",
    coreShared: "src/core/shared/target.ts",
    coreAdapters: "src/core/adapters/target.ts",
    coreD1: "src/core/adapters/d1/target.ts",
    coreD1Database: "src/core/adapters/d1/database.ts",
    corePostgres: "src/core/adapters/postgres/target.ts",
    coreZod: "src/core/schemas/target.ts",
    coreMemory: "src/core/adapters/memory/target.ts",
    coreLog: "src/core/shared/log/target.ts",
    coreWorkers: "src/core/adapters/workers/target.ts",
    lib: "src/lib/target.ts",
    gates: "src/gates/target.ts",
    ops: "src/ops/target.ts",
    cli: "src/cli/target.ts",
    stray: "src/stray/target.ts",
  };

  const edgeTarget = (importer: ImporterId, target: TargetId): string => {
    if (target === "sameFolder") {
      return join(dirname(importerFile[importer]), "s.ts");
    }
    return isPackageId(target) ? packageImport[target].edgeTo : targetFile[target];
  };

  const specifierFor = (importer: ImporterId, target: TargetId): string =>
    isPackageId(target)
      ? packageImport[target].specifier
      : importOf(importerFile[importer], edgeTarget(importer, target));

  const ids = (...list: TargetId[]): TargetId[] => list;

  const packages = ids(
    "zod",
    "drizzleOrm",
    "drizzleD1",
    "drizzleSqlite",
    "drizzlePg",
    "nodeBuiltin",
    "otherPackage",
    "vitest",
  );
  const without = (list: TargetId[], ...left: TargetId[]): TargetId[] =>
    list.filter((id) => !left.includes(id));

  /**
   * Every folder of src/core: the folders outside every technology folder (`core` stands for events,
   * http and jobs, `coreShared` for shared, which holds the logger's folder, and `coreAdapters` for
   * adapters, which holds the technology folders) and each technology folder. A folder that holds a
   * technology folder gets none of its packages.
   */
  const kitCore = ids(
    "core",
    "coreShared",
    "coreAdapters",
    "coreD1",
    "coreD1Database",
    "corePostgres",
    "coreZod",
    "coreMemory",
    "coreLog",
    "coreWorkers",
  );
  const tools = ids("lib", "gates", "ops");
  const drizzle = ids("drizzleOrm", "drizzleD1", "drizzleSqlite", "drizzlePg");

  type Row = Partial<Record<Verdict, TargetId[]>>;

  /**
   * A folder of src/core: it imports the rest of core and the packages of its technology, and
   * nothing outside core. Importing src/cli is reported only by `nothing-imports-cli`.
   */
  const coreRow = (allowedPackages: TargetId[]): Row => ({
    [rule.ok]: ids("sameFolder", ...kitCore, ...allowedPackages),
    [rule.coreLocal]: ids(...tools, "stray"),
    [rule.nothingCli]: ids("cli"),
    [rule.coreVendor]: without(packages, ...allowedPackages),
  });

  /** A gate, an operator tool or a helper: it imports the rest of those, core, and any package. */
  const toolRow: Row = {
    [rule.ok]: ids("sameFolder", ...kitCore, ...tools, ...packages),
    [rule.toolLocal]: ids("stray"),
    [rule.nothingCli]: ids("cli"),
  };

  /**
   * The expected verdict for every importer and imported pair, written by hand from the layout:
   * core imports only core and, per technology folder, its packages, the commands import each other
   * and core, and the `service-kit` command imports the commands and nothing of core. Nothing here
   * is read from the dependency-cruiser config. A row lists, for each rule, the targets that importer
   * breaks it with, and `allowed` for the targets it may import. The D1 binding, the SQLite and D1
   * code of Drizzle and Drizzle itself are also refused to a folder outside their own, added below.
   */
  const rows: Record<ImporterId, Row> = {
    core: coreRow([]),
    coreShared: coreRow([]),
    coreAdapters: coreRow([]),
    coreD1: coreRow(drizzle),
    corePostgres: coreRow(drizzle),
    coreZod: coreRow(ids("zod")),
    coreMemory: coreRow([]),
    coreLog: coreRow([]),
    coreWorkers: coreRow([]),
    lib: toolRow,
    gates: toolRow,
    ops: toolRow,
    cli: {
      [rule.ok]: ids("sameFolder", "cli", ...tools, ...packages),
      [rule.cliLocal]: ids(...kitCore, "stray"),
    },
  };

  const verdictsOf = (importer: ImporterId, target: TargetId): Verdict[] =>
    Object.values(rule).filter((verdict) => rows[importer][verdict]?.includes(target) === true);

  const verdictFor = (importer: ImporterId, target: TargetId): Verdict => {
    const [verdict] = verdictsOf(importer, target);
    if (verdict === undefined) {
      throw new Error(`${importer} importing ${target} has no verdict`);
    }
    return verdict;
  };

  /** The importers in a folder `d1-only-in-d1-folders` lets name the D1 binding or its drivers. */
  const d1Importers: ReadonlySet<ImporterId> = new Set(["coreD1", "lib", "gates", "ops"]);

  /** The importers in a folder `drizzle-only-in-database-folders` lets name Drizzle. */
  const databaseImporters: ReadonlySet<ImporterId> = new Set([...d1Importers, "corePostgres"]);

  const d1Targets: ReadonlySet<TargetId> = new Set([
    "coreD1Database",
    "drizzleD1",
    "drizzleSqlite",
  ]);
  const drizzleTargets: ReadonlySet<TargetId> = new Set(["drizzleOrm", "drizzlePg"]);

  /**
   * The rules an importer breaks by importing a target: its verdict, and for the D1 modules and for
   * Drizzle also the rule that keeps them to their folders, whatever else the folder may import.
   * Both come together when a vendor rule refuses the package as well.
   */
  const expectedRules = (importer: ImporterId, target: TargetId): string[] => {
    const verdict = verdictFor(importer, target);
    const refused = new Set<string>(verdict === rule.ok ? [] : [verdict]);
    if (d1Targets.has(target) && !d1Importers.has(importer)) {
      refused.add(rule.d1Only);
    }
    if (drizzleTargets.has(target) && !databaseImporters.has(importer)) {
      refused.add(rule.drizzleOnly);
    }
    return [...refused].toSorted(byName);
  };

  const matrixFiles = (): Record<string, string> => {
    const targets = new Set<string>();
    const importers: Record<string, string> = {};
    for (const importer of importerIds) {
      targets.add(join(dirname(importerFile[importer]), "s.ts"));
      for (const target of targetIds) {
        if (!isPackageId(target)) {
          targets.add(edgeTarget(importer, target));
        }
      }
      importers[importerFile[importer]] = imports(
        targetIds.map((target) => specifierFor(importer, target)),
      );
    }
    return {
      ...fakePackages(),
      ...Object.fromEntries([...targets].map((path) => [path, "export {};\n"])),
      ...importers,
    };
  };

  describe("decision table of every importer and imported pair", () => {
    let report: BoundaryReport;

    beforeAll(async () => {
      report = await runBoundaries(writeTree(matrixFiles()), ["src"], {}, kitConfig);
    });

    it("gives every pair exactly one hand-written verdict", () => {
      expect(Object.keys(rows).toSorted(byName)).toEqual([...importerIds].toSorted(byName));
      for (const importer of importerIds) {
        for (const target of targetIds) {
          expect(verdictsOf(importer, target), `${importer} imports ${target}`).toHaveLength(1);
        }
      }
      expect(importerIds.length * targetIds.length).toBe(312);
    });

    it("cruises every file and resolves every import", () => {
      expect(report.uncruised).toEqual([]);
      expect(report.cruised).toBeGreaterThan(importerIds.length);
      expect(report.violations.filter((v) => v.rule === "not-to-unresolvable")).toEqual([]);
    });

    describe.each(importerIds)("%s imports", (importer) => {
      it.each(targetIds)("%s", (target) => {
        expect(violatedRules(report, importerFile[importer], edgeTarget(importer, target))).toEqual(
          expectedRules(importer, target),
        );
      });
    });
  });

  describe("files and imports outside the table", () => {
    it("refuses a file outside core, lib, gates, ops and cli that imports anything", async () => {
      expect(
        await only({
          "src/core/events/target.ts": "export {};\n",
          "src/loose.ts": 'import "./core/events/target.ts";\nexport {};\n',
          "src/other/package.ts": 'import "zod";\nexport {};\n',
        }),
      ).toEqual([
        { rule: "no-unclassified-source", from: "src/loose.ts" },
        { rule: "no-unclassified-source", from: "src/other/package.ts" },
      ]);
    });

    it("lets a file outside every folder that imports nothing stand", async () => {
      expect(await only({ "src/loose.ts": "export {};\n" })).toEqual([]);
    });

    it("refuses an import that resolves to nothing", async () => {
      expect(await only({ "src/lib/a.ts": 'import "./missing.ts";\nexport {};\n' })).toEqual([
        { rule: "not-to-unresolvable", from: "src/lib/a.ts" },
      ]);
    });

    it("refuses a module only the Workers runtime provides, and reports it as that and no other", async () => {
      expect(
        await only({
          "src/core/adapters/workers/a.ts": 'import "cloudflare:workers";\nexport {};\n',
        }),
      ).toEqual([{ rule: "no-runtime-modules", from: "src/core/adapters/workers/a.ts" }]);
    });

    it("refuses the file that imports src/cli from outside it, whichever folder it is in", async () => {
      expect(
        await only({
          "src/cli/target.ts": "export {};\n",
          "src/loose.ts": 'import "./cli/target.ts";\nexport {};\n',
        }),
      ).toEqual([
        { rule: "no-unclassified-source", from: "src/loose.ts" },
        { rule: "nothing-imports-cli", from: "src/loose.ts" },
      ]);
    });
  });

  describe("the registered folders", () => {
    /** Every folder below src/core, at any depth, as a path below src/core. */
    const foldersOnDisk = (below = ""): string[] =>
      readdirSync(join(repo, "src", "core", below), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => {
          const path = below === "" ? entry.name : `${below}/${entry.name}`;
          return [path].concat(foldersOnDisk(path));
        });

    /**
     * The folders of src/core that import no package and hold no technology of their own: the areas
     * the files are sorted into, and the folder the technology folders of the adapters sit in.
     */
    const plainFolders = ["adapters", "events", "http", "jobs", "shared"];

    it("names only folders of src/core that exist", () => {
      const folders = foldersOnDisk();
      for (const folder of Object.keys(helperFolders)) {
        expect(folders, `src/core/${folder} is in helperFolders but not on disk`).toContain(folder);
      }
      for (const folder of plainFolders) {
        expect(folders, `src/core/${folder} is a plain folder but not on disk`).toContain(folder);
      }
    });

    it("leaves no folder of src/core out, so a new technology is listed with its packages", () => {
      expect(foldersOnDisk().toSorted(byName)).toEqual(
        [...Object.keys(helperFolders), ...plainFolders].toSorted(byName),
      );
    });
  });
});

describe("the rules a service runs against the installed package", () => {
  // The `types` key comes first, because Node takes the first condition of an export it matches.
  const Target = z.union([
    z.string(),
    z.object({ types: z.string().optional(), default: z.string() }),
  ]);
  const Manifest = z.object({ exports: z.record(z.string(), Target) });
  const { exports: kitExports } = Manifest.parse(
    JSON.parse(readFileSync(join(repo, "package.json"), "utf8")),
  );

  /** The kit package as installed in a service: the real exports map, and a file per module. */
  const fakeKit = (
    modules: readonly string[],
    withDeclarations: boolean,
  ): Record<string, string> => {
    const base = `node_modules/${kitPackageName}`;
    const subpaths = Object.fromEntries(
      Object.entries(kitExports).map(([key, value]) => [
        key,
        typeof value === "string" || withDeclarations ? value : { default: value.default },
      ]),
    );
    return {
      [`${base}/package.json`]: JSON.stringify({
        name: kitPackageName,
        version: "1.0.0",
        exports: subpaths,
      }),
      ...Object.fromEntries(
        modules.flatMap((id): [string, string][] => [
          [`${base}/dist/${id}.js`, "export {};\n"],
          ...(withDeclarations
            ? ([[`${base}/dist/${id}.d.ts`, "export {};\n"]] satisfies [string, string][])
            : []),
        ]),
      ),
    };
  };

  /** The rules `file` breaks, when `files` sit in a service beside a port, a domain file and two other adapters. */
  const brokenBy = async (file: string, files: Record<string, string>): Promise<string[]> => {
    const report = await runBoundaries(
      writeTree({
        ...fakePackages(),
        ...fakeKit(["core/shared/ids"], true),
        "src/ports/mail.ts": "export {};\n",
        "src/domain/mail.ts": "export {};\n",
        "src/adapters/cloudflare-email/helper.ts": "export {};\n",
        "src/adapters/memory/store.ts": "export {};\n",
        "src/adapters/rest/route.ts": "export {};\n",
        ...files,
      }),
      ["src"],
      {},
      serviceConfig,
    );
    expect(report.uncruised).toEqual([]);
    return [
      ...new Set(
        report.violations
          .filter((violation) => violation.from === file)
          .map((violation) => violation.rule),
      ),
    ].toSorted(byName);
  };

  const kitIds: Record<KitId, string> = {
    core: "core/shared/ids",
    coreD1: "core/adapters/d1/session",
    coreD1Database: "core/adapters/d1/database",
    coreOutbox: "core/events/outbox",
    coreD1Outbox: "core/adapters/d1/outbox",
    coreHttp: "core/http/serve",
    coreRoute: "core/schemas/route",
    coreHono: "core/hono/target",
    kitLib: "lib/kit-config",
    kitGates: "gates/contract",
  };

  const kitTargets = [
    "core",
    "coreD1",
    "coreD1Database",
    "coreOutbox",
    "coreD1Outbox",
    "coreHttp",
    "coreRoute",
    "coreHono",
    "kitLib",
    "kitGates",
  ] as const;
  type KitId = (typeof kitTargets)[number];

  const importerFile: Record<ImporterId, string> = {
    domain: "src/domain/importer.ts",
    application: "src/application/importer.ts",
    port: "src/ports/importer.ts",
    rest: "src/adapters/rest/importer.ts",
    adapterD1: "src/adapters/d1/importer.ts",
    adapterMemory: "src/adapters/memory/importer.ts",
    runtimeWorkers: "src/runtime/workers/importer.ts",
    app: "src/app.ts",
    contract: "contract/importer.ts",
  };

  const importerIds = [
    "domain",
    "application",
    "port",
    "rest",
    "adapterD1",
    "adapterMemory",
    "runtimeWorkers",
    "app",
    "contract",
  ] as const;
  type ImporterId = (typeof importerIds)[number];

  const rules = {
    innerKit: "inner-layers-import-no-kit-code",
    outbox: "no-outbox-in-inner-layers",
    http: "no-http-in-inner-layers",
    serviceKitCore: "service-imports-only-kit-core",
    d1Only: "d1-only-in-d1-folders",
  } as const;

  const inner: ReadonlySet<ImporterId> = new Set(["domain", "application", "port"]);
  const d1Importers: ReadonlySet<ImporterId> = new Set(["adapterD1", "runtimeWorkers"]);

  /** What a service file breaks by importing a module of the installed kit, written from the architecture. */
  const expectedRules = (importer: ImporterId, target: KitId): string[] => {
    const refused = new Set<string>();
    if (inner.has(importer)) {
      if (target === "coreOutbox" || target === "coreD1Outbox") {
        refused.add(rules.outbox);
      } else if (target === "coreHttp" || target === "coreRoute" || target === "coreHono") {
        refused.add(rules.http);
      } else {
        refused.add(rules.innerKit);
      }
    } else if (target === "kitLib" || target === "kitGates") {
      refused.add(rules.serviceKitCore);
    }
    if (target === "coreD1Database" && !d1Importers.has(importer)) {
      refused.add(rules.d1Only);
    }
    return [...refused].toSorted(byName);
  };

  const treeFor = (withDeclarations: boolean): Record<string, string> => ({
    ...fakePackages(),
    ...fakeKit(Object.values(kitIds), withDeclarations),
    ...Object.fromEntries(
      importerIds.map((importer) => [
        importerFile[importer],
        imports(kitTargets.map((target) => specifierOf(kitIds[target]))),
      ]),
    ),
  });

  describe.each([
    ["declarations", true],
    ["built files, when the package ships no declarations", false],
  ] as const)("a kit that resolves to its %s", (_name, withDeclarations) => {
    let report: BoundaryReport;

    beforeAll(async () => {
      report = await runBoundaries(
        writeTree(treeFor(withDeclarations)),
        ["src", "contract"],
        {},
        serviceConfig,
      );
    });

    it("cruises every file and resolves every import", () => {
      expect(report.uncruised).toEqual([]);
      expect(report.violations.filter((v) => v.rule === "not-to-unresolvable")).toEqual([]);
    });

    describe.each(importerIds)("%s imports", (importer) => {
      it.each(kitTargets)("%s", (target) => {
        const edge = withDeclarations
          ? kitModulePath(kitIds[target])
          : kitModulePath(kitIds[target]).replace(/\.d\.ts$/u, ".js");
        expect(violatedRules(report, importerFile[importer], edge)).toEqual(
          expectedRules(importer, target),
        );
      });
    });
  });

  describe("the files that make up the outbox and the HTTP side of the kit", () => {
    const listed = [...outboxFiles, ...httpFiles].map((file) => file.replace(/\.ts$/u, ""));
    let report: BoundaryReport;

    beforeAll(async () => {
      report = await runBoundaries(
        writeTree({
          ...fakePackages(),
          ...fakeKit(listed, true),
          "src/domain/importer.ts": imports(listed.map((id) => specifierOf(id))),
        }),
        ["src"],
        {},
        serviceConfig,
      );
    });

    it.each(outboxFiles)("%s is refused to the inner layers as the outbox", (file) => {
      expect(violatedRules(report, "src/domain/importer.ts", kitModulePath(file))).toEqual([
        "no-outbox-in-inner-layers",
      ]);
    });

    it.each(httpFiles)("%s is refused to the inner layers as HTTP code", (file) => {
      expect(violatedRules(report, "src/domain/importer.ts", kitModulePath(file))).toEqual([
        "no-http-in-inner-layers",
      ]);
    });

    it.each([...outboxFiles, ...httpFiles])("%s is a module of this package", (file) => {
      expect(existsSync(join(repo, "src", file)), `src/${file}`).toBe(true);
    });
  });

  describe("a package other than the kit", () => {
    it.each([
      ["src/domain/a.ts", "zod", ["no-vendor-in-domain"]],
      ["src/application/a.ts", "node:fs", ["no-vendor-in-application"]],
      ["src/adapters/d1/a.ts", "drizzle-orm", []],
      ["src/adapters/d1/a.ts", "zod", ["adapter-imports-only-its-technology-packages"]],
      [
        "src/adapters/rest/a.ts",
        "drizzle-orm",
        ["no-vendor-in-rest-adapter", "drizzle-only-in-database-folders"],
      ],
    ] as const)("%s importing %s", async (file, specifier, expected) => {
      const report = await runBoundaries(
        writeTree({ ...fakePackages(), [file]: imports([specifier]) }),
        ["src"],
        {},
        serviceConfig,
      );
      expect(
        [...new Set(report.violations.map((violation) => violation.rule))].toSorted(byName),
      ).toEqual([...expected].toSorted(byName));
    });
  });

  describe("an adapter over a Cloudflare email binding, in src/adapters/cloudflare-email", () => {
    const adapter = "src/adapters/cloudflare-email/send-mail.ts";

    it("may import the ports, the domain, the kit's core and its own folder, and nothing is reported", async () => {
      expect(
        await brokenBy(adapter, {
          [adapter]: imports([
            "../../ports/mail.ts",
            "../../domain/mail.ts",
            "./helper.ts",
            specifierOf("core/shared/ids"),
          ]),
        }),
      ).toEqual([]);
    });

    it.each([
      ["zod", ["adapter-imports-only-its-technology-packages"]],
      ["hono", ["adapter-imports-only-its-technology-packages"]],
      ["jsonc-parser", ["adapter-imports-only-its-technology-packages"]],
      [
        "drizzle-orm",
        ["adapter-imports-only-its-technology-packages", "drizzle-only-in-database-folders"],
      ],
      ["node:fs", ["adapter-imports-only-its-technology-packages"]],
    ] as const)("may not import the package %s", async (specifier, expected) => {
      expect(await brokenBy(adapter, { [adapter]: imports([specifier]) })).toEqual(
        [...expected].toSorted(byName),
      );
    });

    it("may not import another adapter", async () => {
      expect(await brokenBy(adapter, { [adapter]: imports(["../memory/store.ts"]) })).toEqual([
        "adapter-imports-only-own-ports-domain-core",
      ]);
    });

    it("is not imported by another adapter, by the domain or by a REST adapter", async () => {
      const target = "../cloudflare-email/helper.ts";
      expect(
        await brokenBy("src/adapters/memory/store.ts", {
          "src/adapters/memory/store.ts": imports([target]),
        }),
      ).toEqual(["adapter-imports-only-own-ports-domain-core"]);
      expect(
        await brokenBy("src/domain/mail.ts", {
          "src/domain/mail.ts": imports(["../adapters/cloudflare-email/helper.ts"]),
        }),
      ).toEqual(["domain-imports-only-itself"]);
      expect(
        await brokenBy("src/adapters/rest/route.ts", {
          "src/adapters/rest/route.ts": imports(["../cloudflare-email/helper.ts"]),
        }),
      ).toEqual(["no-driving-adapter-imports-driven-adapter"]);
    });
  });

  it("looks for a package the way Node resolves an export of it", () => {
    expect(serviceOptions.enhancedResolveOptions?.exportsFields).toEqual(["exports"]);
    expect(serviceOptions.enhancedResolveOptions?.conditionNames).toContain("types");
    expect(serviceOptions.doNotFollow).toEqual({ path: "node_modules" });
  });
});

describe("what the shipped code may not do", () => {
  it("finds source files to read", () => {
    expect(sourceFiles(join(repo, "src")).length).toBeGreaterThan(100);
  });

  it("computes no path from where a module sits", () => {
    const found = sourceFiles(join(repo, "src")).flatMap((file) =>
      codeLines(file)
        .filter((line) =>
          /import\.meta\.(?:dirname|filename|url|resolve)|__dirname|__filename/u.test(line),
        )
        .map((line) => `${relative(repo, file)}: ${line.trim()}`),
    );
    expect(found).toEqual([]);
  });
});
