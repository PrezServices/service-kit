import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { coreModuleMoves } from "../lib/core-path-moves.ts";
import { usages } from "../lib/usage.ts";

const usage = usages["rewrite-core-imports"];

/**
 * A path of the kit under `core/`: the package name, `core/` or `dist/core/`, and the module id with
 * whatever follows it in the same word, such as `.js` or the full stop that ends a sentence.
 */
const corePath = /@prez\.services\/service-kit\/((?:dist\/)?core\/)([A-Za-z0-9_./-]+)/gu;

const kitPackage = "@prez.services/service-kit";

/**
 * A string that is a module id of the kit on its own, such as `"core/clock"`, which a service's tests
 * write when they name a kit module by its id rather than import it. The quote at each end is the
 * same one, and the id is the whole string.
 */
const bareId = /(["'])core\/([A-Za-z0-9_./-]+)\1/gu;

/** What may follow a module id in a path: nothing, a declaration file, or the built or source file. */
const suffixes = ["", ".d.ts", ".js", ".ts"] as const;

const newIds: ReadonlySet<string> = new Set(Object.values(coreModuleMoves));

/**
 * `name` with the id of its module looked up in `ids`: `name` itself, or its id with one of the
 * `suffixes` cut off, which is how `dist/core/d1/schema.js` and `core/d1/schema.pg` both resolve.
 * The suffix is kept on the result.
 */
const lookup = (name: string, ids: (id: string) => string | undefined): string | undefined => {
  for (const suffix of suffixes) {
    if (name.endsWith(suffix)) {
      const found = ids(name.slice(0, name.length - suffix.length));
      if (found !== undefined) {
        return `${found}${suffix}`;
      }
    }
  }
  return undefined;
};

/** Where `name` went, or `undefined` when it is no old module of the kit. */
const movedTo = (name: string): string | undefined =>
  lookup(name, (id) => (Object.hasOwn(coreModuleMoves, id) ? coreModuleMoves[id] : undefined));

/** Whether `name` is a module of the kit where it is now. */
const isCurrent = (name: string): boolean =>
  lookup(name, (id) => (newIds.has(id) ? id : undefined)) !== undefined;

/** A path under `core/` the command found and did not know. */
export interface LeftAlone {
  readonly line: number;
  readonly path: string;
}

/** The text with its old paths rewritten, how many it rewrote, and each path it did not know. */
export interface Rewritten {
  readonly text: string;
  readonly moved: number;
  readonly leftAlone: readonly LeftAlone[];
}

/**
 * `text` with every `@prez.services/service-kit/core/<old>` and `.../dist/core/<old>` path of the
 * map of moves written as `.../core/<new>`. In a text that names the package, a string that is just
 * `core/<old>` is rewritten too, because a test that names kit modules by id writes it that way.
 * Nothing else changes: a path that is already a new one is not touched, so a second run finds
 * nothing, and a path that is neither is left as it is and named.
 */
export const rewriteCoreImports = (text: string): Rewritten => {
  let moved = 0;
  const leftAlone: LeftAlone[] = [];
  const rewritten = text.replaceAll(
    corePath,
    (whole: string, head: string, word: string, offset: number) => {
      const name = word.replace(/\.+$/u, "");
      const stop = word.slice(name.length);
      const to = movedTo(name);
      if (to !== undefined) {
        moved += 1;
        return `@prez.services/service-kit/${head}${to}${stop}`;
      }
      if (!isCurrent(name)) {
        leftAlone.push({ line: text.slice(0, offset).split("\n").length, path: `${head}${name}` });
      }
      return whole;
    },
  );
  if (!text.includes(kitPackage)) {
    return { text: rewritten, moved, leftAlone };
  }
  const ids = rewritten.replaceAll(bareId, (whole: string, quote: string, word: string) => {
    const to = movedTo(word);
    if (to === undefined) {
      return whole;
    }
    moved += 1;
    return `${quote}core/${to}${quote}`;
  });
  return { text: ids, moved, leftAlone };
};

/** Folders that hold no source of the service: dependencies, builds and tool caches. */
const skippedFolders: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  ".git",
  ".wrangler",
  "coverage",
  ".stryker-tmp",
]);

/** The files a path can be written in: source, JSON configs and the Markdown that quotes imports. */
const scannedExtensions: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".mdx",
]);

/** Every file the command reads under `folder`, as an absolute path, in a fixed order. */
const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isDirectory()) {
        return skippedFolders.has(entry.name) ? [] : filesUnder(join(folder, entry.name));
      }
      return entry.isFile() && scannedExtensions.has(extname(entry.name))
        ? [join(folder, entry.name)]
        : [];
    })
    .toSorted();

/** What the command touches outside itself, so a test can read what it says. */
export interface Io {
  /** The folder the command runs in, which a relative folder is taken from. */
  readonly cwd: string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const plural = (count: number, word: string): string =>
  `${String(count)} ${word}${count === 1 ? "" : "s"}`;

/** What a command line asks for. */
interface Options {
  readonly help: boolean;
  readonly check: boolean;
  readonly target: string;
}

/** The options of `argv`, or an error that says what is wrong with it. `cwd` is what a relative folder is taken from. */
const parse = (argv: readonly string[], root: string, cwd: string): Options => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: { check: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length > 1) {
    throw new Error(`Expected one folder, got ${String(positionals.length)}.`);
  }
  const target = positionals[0] === undefined ? root : resolve(cwd, positionals[0]);
  if (!statSync(target).isDirectory()) {
    throw new Error(`${target} is not a folder.`);
  }
  return { help: values.help === true, check: values.check === true, target };
};

/**
 * Runs the command with `argv`, the arguments after its name, for the service at `root`, and returns
 * its exit code: 0 when it rewrote or found nothing to rewrite, 1 when `--check` found files to
 * rewrite, and 2 for a command line it refuses.
 */
export const main = (argv: readonly string[], root: string, io: Io): number => {
  let options: Options;
  try {
    options = parse(argv, root, io.cwd);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  if (options.help) {
    io.stdout(usage);
    return 0;
  }
  const { check, target } = options;

  let paths = 0;
  const changed: { file: string; moved: number }[] = [];
  const unknown: string[] = [];
  for (const file of filesUnder(target)) {
    const name = relative(target, file);
    const before = readFileSync(file, "utf8");
    const { text, moved, leftAlone } = rewriteCoreImports(before);
    if (moved > 0) {
      paths += moved;
      changed.push({ file: name, moved });
      if (!check) {
        writeFileSync(file, text);
      }
    }
    for (const path of leftAlone) {
      unknown.push(`${name}:${String(path.line)}: ${path.path}`);
    }
  }

  for (const { file, moved } of changed) {
    io.stdout(`  ${file}: ${plural(moved, "path")}\n`);
  }
  if (changed.length === 0) {
    io.stdout("rewrite-core-imports: nothing to rewrite\n");
  } else {
    io.stdout(
      `rewrite-core-imports: ${check ? "would rewrite" : "rewrote"} ${plural(paths, "path")} in ${plural(changed.length, "file")}\n`,
    );
  }
  if (unknown.length > 0) {
    io.stdout(
      `rewrite-core-imports: left alone, not a module of the kit before or after 0.15.0:\n${unknown.map((line) => `  ${line}\n`).join("")}`,
    );
  }
  return check && changed.length > 0 ? 1 : 0;
};

/** `service-kit rewrite-core-imports`: the folder it names, or the service at `root`. */
export const run = (argv: readonly string[], root: string): number =>
  main(argv, root, {
    cwd: process.cwd(),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  });
