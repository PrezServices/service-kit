import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { coreModuleMoves } from "../src/lib/core-path-moves.ts";
import { main, rewriteCoreImports, run } from "../src/ops/rewrite-core-imports.ts";
import { serviceFolder, serviceKit } from "./support/cli.ts";

const repo = join(import.meta.dirname, "..");
const pkg = "@prez.services/service-kit";
const moves = Object.entries(coreModuleMoves);
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every file under `folder`, as a path relative to it. */
const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(join(folder, entry.name)).map((file) => `${entry.name}/${file}`)
      : [entry.name],
  );

/** Modules written after 0.15.0. They have no old path, so the map of moves does not name them. */
const writtenSince = [
  "adapters/d1/effects",
  "adapters/d1/read-versions",
  "adapters/memory/effects",
  "adapters/memory/read-versions",
  "adapters/workers/effect-sender",
  "events/effect-relay",
  "events/effects",
  "events/read-versions",
  "events/version-catch-up",
  "schemas/effect-row",
];

describe("the map of moves", () => {
  const modules = filesUnder(join(repo, "src", "core"))
    .map((file) => file.replace(/\.ts$/u, ""))
    .toSorted(byName);

  it("names every module of src/core that 0.15.0 moved as the new path of one old path", () => {
    expect(Object.values(coreModuleMoves).toSorted(byName)).toEqual(
      modules.filter((module) => !writtenSince.includes(module)),
    );
  });

  it("lists as written since 0.15.0 only modules of src/core that the map does not name", () => {
    const named = new Set(Object.values(coreModuleMoves));
    for (const module of writtenSince) {
      expect(modules, `${module} is no module of src/core`).toContain(module);
      expect(named.has(module), `${module} is also a new path of the map`).toBe(false);
    }
  });

  it.each(moves)("%s is no module of src/core any more, and %s is", (from, to) => {
    expect(existsSync(join(repo, "src", "core", `${from}.ts`))).toBe(false);
    expect(existsSync(join(repo, "src", "core", `${to}.ts`))).toBe(true);
  });

  it("moves each module somewhere else, so no old path is also a new one", () => {
    const olds = new Set(Object.keys(coreModuleMoves));
    for (const [from, to] of moves) {
      expect(to, `${from} stays where it is`).not.toBe(from);
      expect(olds.has(to), `${to} is the new path of ${from} and also an old path`).toBe(false);
    }
  });

  it("sorts every module into one of the areas, or into a technology folder of adapters", () => {
    const areas = ["events", "http", "jobs", "shared", "schemas", "adapters"];
    for (const [from, to] of moves) {
      expect(areas, `${from} went to ${to}`).toContain(to.split("/")[0]);
    }
  });

  it("is listed pair by pair in the table of the CHANGELOG entry for 0.15.0", () => {
    const changelog = readFileSync(join(repo, "CHANGELOG.md"), "utf8");
    const entry = changelog.slice(
      changelog.indexOf("## 0.15.0"),
      changelog.indexOf("\n## ", changelog.indexOf("## 0.15.0") + 1),
    );
    expect(entry).not.toBe("");
    for (const [from, to] of moves) {
      expect(entry, `${from} to ${to}`).toContain(`| \`core/${from}\` | \`core/${to}\` |`);
    }
  });
});

describe("rewriteCoreImports", () => {
  it("writes the new path for each form an import takes", () => {
    const before = [
      `import { newId } from "${pkg}/core/ids";`,
      `import type { Ports } from '${pkg}/core/ports';`,
      `export * from "${pkg}/core/outbox";`,
      `const { relay } = await import("${pkg}/core/relay");`,
      `vi.mock("${pkg}/core/clock", () => ({}));`,
      `declare module "${pkg}/core/ports" {`,
      `import { logger } from "${pkg}/core/log/log";`,
      `import { Route } from "${pkg}/core/zod/route";`,
      `import { d1 } from "${pkg}/core/d1/database";`,
      `import { memory } from "${pkg}/core/memory/outbox";`,
      `import { postgres } from "${pkg}/core/postgres/unit-of-work";`,
      `import { queue } from "${pkg}/core/workers/queue-consumer";`,
    ].join("\n");
    const { text, moved, leftAlone } = rewriteCoreImports(before);
    expect(text).toBe(
      [
        `import { newId } from "${pkg}/core/shared/ids";`,
        `import type { Ports } from '${pkg}/core/shared/ports';`,
        `export * from "${pkg}/core/events/outbox";`,
        `const { relay } = await import("${pkg}/core/events/relay");`,
        `vi.mock("${pkg}/core/jobs/clock", () => ({}));`,
        `declare module "${pkg}/core/shared/ports" {`,
        `import { logger } from "${pkg}/core/shared/log/log";`,
        `import { Route } from "${pkg}/core/schemas/route";`,
        `import { d1 } from "${pkg}/core/adapters/d1/database";`,
        `import { memory } from "${pkg}/core/adapters/memory/outbox";`,
        `import { postgres } from "${pkg}/core/adapters/postgres/unit-of-work";`,
        `import { queue } from "${pkg}/core/adapters/workers/queue-consumer";`,
      ].join("\n"),
    );
    expect(moved).toBe(12);
    expect(leftAlone).toEqual([]);
  });

  it("tells d1/schema from d1/schema.pg, whose id holds a full stop", () => {
    expect(rewriteCoreImports(`"${pkg}/core/d1/schema" "${pkg}/core/d1/schema.pg"`).text).toBe(
      `"${pkg}/core/adapters/d1/schema" "${pkg}/core/adapters/d1/schema.pg"`,
    );
  });

  it("rewrites the built file a drizzle config names, and a declaration file", () => {
    const before = [
      `schema: ["./node_modules/${pkg}/dist/core/d1/schema.js", "./node_modules/${pkg}/dist/core/d1/schema.pg.js"],`,
      `types: node_modules/${pkg}/dist/core/zod/route.d.ts`,
      `source: ${pkg}/core/handle.ts`,
    ].join("\n");
    expect(rewriteCoreImports(before)).toEqual({
      text: [
        `schema: ["./node_modules/${pkg}/dist/core/adapters/d1/schema.js", "./node_modules/${pkg}/dist/core/adapters/d1/schema.pg.js"],`,
        `types: node_modules/${pkg}/dist/core/schemas/route.d.ts`,
        `source: ${pkg}/core/http/handle.ts`,
      ].join("\n"),
      moved: 4,
      leftAlone: [],
    });
  });

  it("keeps the full stop that ends a sentence, and the backticks of Markdown", () => {
    expect(rewriteCoreImports(`Use \`${pkg}/core/result\`. Then see ${pkg}/core/ports.`).text).toBe(
      `Use \`${pkg}/core/shared/result\`. Then see ${pkg}/core/shared/ports.`,
    );
  });

  it("rewrites a string that is just a module id, in a text that names the package", () => {
    const text = `import { rules } from "${pkg}/lib/boundary-rules";\nconst a = "core/clock";\nconst b = 'core/d1/session';\nconst c = "core/outbox.ts";\n`;
    expect(rewriteCoreImports(text)).toEqual({
      text: `import { rules } from "${pkg}/lib/boundary-rules";\nconst a = "core/jobs/clock";\nconst b = 'core/adapters/d1/session';\nconst c = "core/events/outbox.ts";\n`,
      moved: 3,
      leftAlone: [],
    });
  });

  it("leaves a string that is just a module id alone in a text that does not name the package", () => {
    const text = `const a = "core/clock";\n`;
    expect(rewriteCoreImports(text)).toEqual({ text, moved: 0, leftAlone: [] });
  });

  it("rewrites a bare module id only when the quotes match and the id is the whole string", () => {
    const text = `${pkg}\n"core/clock'\n"x core/clock"\n"core/clock/more"\n"core/hono/target"\n"core/jobs/clock"\n`;
    expect(rewriteCoreImports(text)).toEqual({ text, moved: 0, leftAlone: [] });
  });

  it("finds nothing to rewrite in a bare module id the second time", () => {
    const once = rewriteCoreImports(`${pkg}\n"core/clock"\n`).text;
    expect(rewriteCoreImports(once)).toEqual({ text: once, moved: 0, leftAlone: [] });
  });

  it("keeps every full stop that ends a sentence, such as an ellipsis", () => {
    expect(rewriteCoreImports(`See ${pkg}/core/ports...`).text).toBe(
      `See ${pkg}/core/shared/ports...`,
    );
  });

  it("changes nothing else: other paths of the kit, other packages and relative paths stay", () => {
    const before = [
      `import { forbidden } from "${pkg}/lib/boundary-rules";`,
      `import { x } from "${pkg}-extra/core/ports";`,
      `import { y } from "@other/service-kit/core/ports";`,
      `import { z } from "../core/ports.ts";`,
      `import { w } from "${pkg}";`,
    ].join("\n");
    expect(rewriteCoreImports(before)).toEqual({ text: before, moved: 0, leftAlone: [] });
  });

  it("does not move a path that is already a new one, so a second run finds nothing", () => {
    for (const [from] of moves) {
      const once = rewriteCoreImports(`import "${pkg}/core/${from}";`);
      expect(once.moved, from).toBe(1);
      const twice = rewriteCoreImports(once.text);
      expect(twice, from).toEqual({ text: once.text, moved: 0, leftAlone: [] });
    }
  });

  it("moves every old path of the map to its new one, in the source and the built file", () => {
    for (const [from, to] of moves) {
      expect(rewriteCoreImports(`"${pkg}/core/${from}"`).text, from).toBe(`"${pkg}/core/${to}"`);
      expect(rewriteCoreImports(`"${pkg}/dist/core/${from}.js"`).text, from).toBe(
        `"${pkg}/dist/core/${to}.js"`,
      );
    }
  });

  it("names a path under core/ that is no module of the kit, with its line, and leaves it", () => {
    const before = [
      `import { a } from "${pkg}/core/ids";`,
      `// the folder ${pkg}/core/zod/ holds`,
      `import { b } from "${pkg}/core/hono/target";`,
      `import { c } from "${pkg}/core/constructor";`,
      `import { d } from "${pkg}/core/__proto__";`,
    ].join("\n");
    const { text, moved, leftAlone } = rewriteCoreImports(before);
    expect(moved).toBe(1);
    expect(text).toBe(before.replace("core/ids", "core/shared/ids"));
    expect(leftAlone).toEqual([
      { line: 2, path: "core/zod/" },
      { line: 3, path: "core/hono/target" },
      { line: 4, path: "core/constructor" },
      { line: 5, path: "core/__proto__" },
    ]);
  });
});

const write = (folder: string, file: string, text: string): void => {
  mkdirSync(dirname(join(folder, file)), { recursive: true });
  writeFileSync(join(folder, file), text);
};
const read = (folder: string, file: string): string => readFileSync(join(folder, file), "utf8");

const outcome = (argv: string[], root: string, cwd = root) => {
  let out = "";
  let err = "";
  const status = main(argv, root, {
    cwd,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { status, out, err };
};

describe("service-kit rewrite-core-imports <folder>", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const folder of made) {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  /** A service folder with the files of a service that imports the kit's `core/`, and files it must not touch. */
  const service = (): string => {
    const folder = serviceFolder("rewrite-core-imports-");
    made.push(folder);
    write(
      folder,
      "src/app.ts",
      `import { newId } from "${pkg}/core/ids";\nimport { relay } from "${pkg}/core/relay";\n`,
    );
    write(
      folder,
      "tests/support/x.test.tsx",
      `import { clock } from "${pkg}/core/memory/clock";\n`,
    );
    write(folder, "contract/item.ts", `import { z } from "${pkg}/core/zod/brands";\n`);
    write(
      folder,
      "drizzle.config.ts",
      `schema: ["./node_modules/${pkg}/dist/core/d1/schema.js"],\n`,
    );
    write(folder, "README.md", `It imports \`${pkg}/core/log/log\`.\n`);
    write(folder, "tsconfig.json", `{ "paths": { "k": ["${pkg}/core/ports"] } }\n`);
    // Dependencies, builds and tool caches are not the service's source.
    write(folder, "node_modules/dep/index.js", `import "${pkg}/core/ids";\n`);
    write(folder, "dist/app.js", `import "${pkg}/core/ids";\n`);
    write(folder, ".git/hooks.js", `import "${pkg}/core/ids";\n`);
    write(folder, ".wrangler/state.json", `"${pkg}/core/ids"\n`);
    // A file of another kind is not read.
    write(folder, "notes.txt", `${pkg}/core/ids\n`);
    return folder;
  };

  it("rewrites the service, says which files, and leaves the folders that are not its source", () => {
    const root = service();
    const done = outcome([], root);
    expect(done.status).toBe(0);
    expect(done.err).toBe("");
    expect(done.out).toBe(
      [
        "  README.md: 1 path",
        "  contract/item.ts: 1 path",
        "  drizzle.config.ts: 1 path",
        "  src/app.ts: 2 paths",
        "  tests/support/x.test.tsx: 1 path",
        "  tsconfig.json: 1 path",
        "rewrite-core-imports: rewrote 7 paths in 6 files",
        "",
      ].join("\n"),
    );
    expect(read(root, "src/app.ts")).toBe(
      `import { newId } from "${pkg}/core/shared/ids";\nimport { relay } from "${pkg}/core/events/relay";\n`,
    );
    expect(read(root, "tests/support/x.test.tsx")).toBe(
      `import { clock } from "${pkg}/core/adapters/memory/clock";\n`,
    );
    expect(read(root, "contract/item.ts")).toBe(
      `import { z } from "${pkg}/core/schemas/brands";\n`,
    );
    expect(read(root, "drizzle.config.ts")).toBe(
      `schema: ["./node_modules/${pkg}/dist/core/adapters/d1/schema.js"],\n`,
    );
    expect(read(root, "README.md")).toBe(`It imports \`${pkg}/core/shared/log/log\`.\n`);
    expect(read(root, "tsconfig.json")).toContain(`${pkg}/core/shared/ports`);
    for (const untouched of [
      "node_modules/dep/index.js",
      "dist/app.js",
      ".git/hooks.js",
      ".wrangler/state.json",
      "notes.txt",
    ]) {
      expect(read(root, untouched), untouched).toContain(`${pkg}/core/ids`);
    }
  });

  it("finds nothing to rewrite the second time", () => {
    const root = service();
    outcome([], root);
    const before = read(root, "src/app.ts");
    const again = outcome([], root);
    expect(again).toEqual({
      status: 0,
      out: "rewrite-core-imports: nothing to rewrite\n",
      err: "",
    });
    expect(read(root, "src/app.ts")).toBe(before);
  });

  it("with --check writes nothing, ends with 1, and ends with 0 once the service is rewritten", () => {
    const root = service();
    const before = read(root, "src/app.ts");
    const check = outcome(["--check"], root);
    expect(check.status).toBe(1);
    expect(check.out).toContain("rewrite-core-imports: would rewrite 7 paths in 6 files\n");
    expect(read(root, "src/app.ts")).toBe(before);
    expect(outcome([], root).status).toBe(0);
    expect(outcome(["--check"], root)).toEqual({
      status: 0,
      out: "rewrite-core-imports: nothing to rewrite\n",
      err: "",
    });
  });

  it("takes a folder, and a relative one is taken from where the command runs", () => {
    const root = service();
    const done = outcome(["contract"], root, root);
    expect(done.status).toBe(0);
    expect(done.out).toContain("  item.ts: 1 path\n");
    expect(read(root, "contract/item.ts")).toContain("core/schemas/brands");
    expect(read(root, "src/app.ts")).toContain("core/ids");
  });

  it("lists a path it does not know and still ends with 0", () => {
    const root = service();
    write(root, "src/odd.ts", `import "${pkg}/core/hono/target";\n`);
    const done = outcome([], root);
    expect(done.status).toBe(0);
    expect(done.out).toContain(
      "rewrite-core-imports: left alone, not a module of the kit before or after 0.15.0:\n  src/odd.ts:1: core/hono/target\n",
    );
    expect(read(root, "src/odd.ts")).toBe(`import "${pkg}/core/hono/target";\n`);
  });

  it("lists each path it does not know, one to a line, with the file and the line it is on", () => {
    const root = service();
    write(
      root,
      "src/odd.ts",
      `import "${pkg}/core/hono/a";\n\n// a line with no path\nimport "${pkg}/dist/core/hono/c";\n`,
    );
    const done = outcome([], root);
    expect(done.out).toContain(
      "left alone, not a module of the kit before or after 0.15.0:\n  src/odd.ts:1: core/hono/a\n  src/odd.ts:4: dist/core/hono/c\n",
    );
  });

  it.each([
    [".ts"],
    [".tsx"],
    [".mts"],
    [".cts"],
    [".js"],
    [".jsx"],
    [".mjs"],
    [".cjs"],
    [".json"],
    [".jsonc"],
    [".md"],
    [".mdx"],
  ])("reads a %s file", (extension) => {
    const root = serviceFolder("rewrite-core-imports-");
    made.push(root);
    write(root, `file${extension}`, `"${pkg}/core/ids"\n`);
    expect(outcome([], root).out).toBe(
      `  file${extension}: 1 path\nrewrite-core-imports: rewrote 1 path in 1 file\n`,
    );
    expect(read(root, `file${extension}`)).toBe(`"${pkg}/core/shared/ids"\n`);
  });

  it.each([["node_modules"], ["dist"], [".git"], [".wrangler"], ["coverage"], [".stryker-tmp"]])(
    "does not go into %s",
    (skipped) => {
      const root = serviceFolder("rewrite-core-imports-");
      made.push(root);
      write(root, `${skipped}/file.ts`, `"${pkg}/core/ids"\n`);
      expect(outcome([], root).out).toBe("rewrite-core-imports: nothing to rewrite\n");
      expect(read(root, `${skipped}/file.ts`)).toBe(`"${pkg}/core/ids"\n`);
    },
  );

  it("goes into every other folder, however deep", () => {
    const root = serviceFolder("rewrite-core-imports-");
    made.push(root);
    write(root, "a/b/c/deep.ts", `"${pkg}/core/ids"\n`);
    expect(outcome([], root).out).toContain("  a/b/c/deep.ts: 1 path\n");
  });

  it.each([
    ["an option it has not got", ["--fix"], "Unknown option '--fix'"],
    ["two folders", ["a", "b"], "Expected one folder, got 2."],
    ["a folder that is not there", ["no-such-folder"], "no-such-folder"],
  ])("refuses %s with 2 and the usage", (_what, argv, message) => {
    const root = service();
    const done = outcome(argv, root);
    expect(done.status).toBe(2);
    expect(done.out).toBe("");
    expect(done.err).toContain(message);
    expect(done.err).toContain("Usage: service-kit rewrite-core-imports");
  });

  it("refuses a file where it wants a folder, and says which", () => {
    const root = service();
    const done = outcome(["README.md"], root, root);
    expect(done.status).toBe(2);
    expect(done.err).toContain(`${join(root, "README.md")} is not a folder.`);
    expect(read(root, "README.md")).toContain("core/log/log");
  });

  it("prints its usage for --help and changes nothing", () => {
    const root = service();
    const done = outcome(["--help"], root);
    expect(done.status).toBe(0);
    expect(done.out).toContain("Usage: service-kit rewrite-core-imports [<folder>] [--check]");
    expect(read(root, "src/app.ts")).toContain("core/ids");
  });

  it("run writes what it says to the process's output stream and its refusals to the error stream", () => {
    const root = service();
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(run(["--help"], root)).toBe(0);
      expect(run(["--fix"], root)).toBe(2);
      expect(out.mock.calls).toEqual([
        [expect.stringContaining("Usage: service-kit rewrite-core-imports")],
      ]);
      expect(err.mock.calls).toEqual([[expect.stringContaining("Unknown option '--fix'")]]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("run takes a relative folder from the folder the process runs in", () => {
    const root = service();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(run(["contract"], root)).toBe(0);
      expect(out.mock.calls).toEqual([
        ["  item.ts: 1 path\n"],
        ["rewrite-core-imports: rewrote 1 path in 1 file\n"],
      ]);
    } finally {
      cwd.mockRestore();
      out.mockRestore();
    }
  });

  it("runs as the service-kit command in a service, from a folder inside it", () => {
    const root = service();
    const done = serviceKit("rewrite-core-imports", [], { cwd: join(root, "src") });
    expect(done.stderr).toBe("");
    expect(done.status).toBe(0);
    expect(done.stdout).toContain("rewrite-core-imports: rewrote 7 paths in 6 files\n");
    expect(read(root, "src/app.ts")).toContain(`${pkg}/core/shared/ids`);
  });
});
