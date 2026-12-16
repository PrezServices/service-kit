import { spawnSync } from "node:child_process";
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
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { coreModuleMoves } from "../src/lib/core-path-moves.ts";

/**
 * The pack contract. It packs the package as `pnpm pack` does, installs the tarball with its peers
 * into a folder outside this repo, and proves from there what a service gets:
 *   (a) every exported subpath imports in plain Node, each module that moved under `core/` imports at
 *       its nested path (for example `core/events/outbox`), and none of them at its old flat path,
 *   (b) a consumer file type-checks against the declarations under the strict tsconfig,
 *   (c) the installed `service-kit --help` lists every command of the table, every command loads, and
 *       `service-kit <command> --help` and `-h` print that command's usage and end with 0 on their
 *       own, in an empty folder,
 *   (d) publint and Are The Types Wrong report no error for the tarball.
 * Run `pnpm run build` first. PACK_KEEP=1 keeps the temp folder, and its path is printed.
 * publint and attw run through node_modules/.bin, which knip does not read, so knip.json lists
 * both under ignoreDependencies.
 */

const repo = resolve(import.meta.dirname, "..");
const name = "@prez.services/service-kit";

const Target = z.union([
  z.string().transform((file) => ({ default: file, types: undefined })),
  z.object({ default: z.string(), types: z.string().optional() }),
]);
const Manifest = z.object({
  version: z.string(),
  exports: z.record(z.string(), Target),
  peerDependencies: z.record(z.string(), z.string()),
  devDependencies: z.record(z.string(), z.string()),
});
const Tsconfig = z.object({ compilerOptions: z.record(z.string(), z.unknown()) });
const Commands = z.object({ names: z.array(z.string()), bad: z.array(z.string()) });

const manifest = Manifest.parse(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")));
const work = mkdtempSync(join(tmpdir(), "service-kit-pack-"));
const failures: string[] = [];

const fail = (check: string, why: string): void => {
  failures.push(`${check}: ${why}`);
  process.stderr.write(`FAIL ${check}\n${why.trimEnd()}\n`);
};

const pass = (check: string, what: string): void => {
  process.stdout.write(`PASS ${check}: ${what}\n`);
};

const run = (command: string, args: readonly string[], cwd: string) =>
  spawnSync(command, [...args], { cwd, encoding: "utf8", env: { ...process.env, CI: "1" } });

const tail = (result: { stdout: string; stderr: string }): string =>
  `${result.stdout}${result.stderr}`.trim().split("\n").slice(-25).join("\n");

/** Every file under `folder`, as a path relative to `folder`. */
const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(join(folder, entry.name)).map((file) => join(entry.name, file))
      : [entry.name],
  );

/**
 * The subpaths the exports map names, with each `*` pattern expanded over the files the tarball
 * holds, and for each the declaration file its `types` condition names, `*` filled in.
 */
const subpathsOf = (installed: string): { subpath: string; types: string | undefined }[] => {
  const found: { subpath: string; types: string | undefined }[] = [];
  for (const [key, entry] of Object.entries(manifest.exports)) {
    const file = entry.default;
    if (!key.includes("*")) {
      found.push({ subpath: key.slice(2), types: entry.types });
      continue;
    }
    const [head = "", tailPart = ""] = file.split("*");
    const folder = join(installed, head);
    if (!existsSync(folder)) {
      continue;
    }
    for (const path of filesUnder(folder)) {
      if (path.endsWith(tailPart)) {
        const stem = path
          .slice(0, path.length - tailPart.length)
          .split("\\")
          .join("/");
        found.push({
          subpath: key.slice(2).replace("*", stem),
          types: entry.types?.replace("*", stem),
        });
      }
    }
  }
  return found;
};

try {
  // Pack as a release does, then install the tarball beside its peers.
  const packed = run("pnpm", ["pack", "--pack-destination", work], repo);
  const tarball = join(work, `prez.services-service-kit-${manifest.version}.tgz`);
  if (packed.status !== 0 || !existsSync(tarball)) {
    throw new Error(`pnpm pack failed:\n${tail(packed)}`);
  }
  const consumer = join(work, "consumer");
  mkdirSync(consumer);
  writeFileSync(
    join(consumer, "package.json"),
    `${JSON.stringify(
      {
        name: "consumer",
        private: true,
        type: "module",
        packageManager: "pnpm@12.17.0",
        dependencies: { [name]: `file:${tarball}`, ...manifest.peerDependencies },
        devDependencies: {
          typescript: manifest.devDependencies["typescript"],
          "@types/node": manifest.devDependencies["@types/node"],
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(consumer, "pnpm-workspace.yaml"),
    "engineStrict: true\nignoreScripts: true\nstrictPeerDependencies: true\npmOnFail: ignore\n",
  );
  const install = run("pnpm", ["install", "--prefer-offline"], consumer);
  if (install.status !== 0) {
    throw new Error(`installing the tarball failed:\n${tail(install)}`);
  }
  const installed = join(consumer, "node_modules", ...name.split("/"));
  const subpaths = subpathsOf(installed);

  // (a) Every exported subpath imports in plain Node.
  writeFileSync(
    join(consumer, "imports.mjs"),
    `const subpaths = ${JSON.stringify(subpaths.map((entry) => entry.subpath))};
const bad = [];
for (const subpath of subpaths) {
  const specifier = ${JSON.stringify(`${name}/`)} + subpath;
  try {
    if (subpath.endsWith(".grit") || subpath === "package.json") {
      const { existsSync } = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      if (!existsSync(fileURLToPath(import.meta.resolve(specifier)))) throw new Error("the file is not in the package");
    } else {
      await import(specifier);
    }
  } catch (error) {
    bad.push(specifier + ": " + (error instanceof Error ? error.message : String(error)));
  }
}
if (bad.length > 0) { console.error(bad.join("\\n")); process.exit(1); }
console.log(subpaths.length + " subpaths imported");
`,
  );
  const imports = run("node", ["imports.mjs"], consumer);
  if (imports.status === 0 && subpaths.length > 0) {
    pass("(a) imports", imports.stdout.trim());
  } else {
    fail("(a) imports", subpaths.length === 0 ? "the exports map names no file" : tail(imports));
  }

  // (a) The moved modules. The check above expands the exports map over the files the tarball holds,
  // so a module missing from the tarball is missing from it as well. This one names each module from
  // the map of moves: the nested path has to import, and the old flat path may not.
  const moves = Object.entries(coreModuleMoves);
  writeFileSync(
    join(consumer, "moves.mjs"),
    `const moves = ${JSON.stringify(moves)};
const bad = [];
for (const [from, to] of moves) {
  try {
    await import(${JSON.stringify(`${name}/core/`)} + to);
  } catch (error) {
    bad.push("core/" + to + " does not import: " + (error instanceof Error ? error.message : String(error)));
  }
  const old = await import(${JSON.stringify(`${name}/core/`)} + from).then(() => true, () => false);
  if (old) bad.push("core/" + from + " still imports, a flat path that moved to core/" + to);
}
if (bad.length > 0) { console.error(bad.join("\\n")); process.exit(1); }
console.log(moves.length + " moved modules import at their new path, and at no old one");
`,
  );
  const moved = run("node", ["moves.mjs"], consumer);
  if (moved.status === 0 && moves.length > 0) {
    pass("(a) moved modules", moved.stdout.trim());
  } else {
    fail("(a) moved modules", moves.length === 0 ? "the map of moves is empty" : tail(moved));
  }

  // (b) A consumer file type-checks against the declarations under the strict tsconfig.
  const strict = Tsconfig.parse(JSON.parse(readFileSync(join(repo, "tsconfig.json"), "utf8")));
  writeFileSync(
    join(consumer, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: { ...strict.compilerOptions, types: ["node"] },
        include: ["consumer.ts"],
      },
      null,
      2,
    )}\n`,
  );
  const typed = subpaths.filter((entry) => entry.types !== undefined);
  // TypeScript falls back to the .d.ts beside the .js when `types` names a file that is not there,
  // so a wrong path would pass the type check below. This names it.
  const missingTypes = typed.filter(
    (entry) => entry.types !== undefined && !existsSync(join(installed, entry.types)),
  );
  const namespaces = typed.map(
    (entry, index) => `import type * as m${String(index)} from "${name}/${entry.subpath}";`,
  );
  writeFileSync(
    join(consumer, "consumer.ts"),
    `${namespaces.join("\n")}
import { createD1EffectStore } from "${name}/core/adapters/d1/effects";
import { type D1Binding, openDatabase } from "${name}/core/adapters/d1/database";
import { createD1Inbox } from "${name}/core/adapters/d1/inbox";
import { createD1ReadVersions } from "${name}/core/adapters/d1/read-versions";
import { createFeedReader } from "${name}/core/adapters/workers/feed-reader";
import { createHttpEffectSender } from "${name}/core/adapters/workers/effect-sender";
import { createBackfill } from "${name}/core/events/backfill";
import { createVersionCatchUp } from "${name}/core/events/version-catch-up";
import {
  createEffectRelay,
  createEffectRelayJob,
  effectRelayCron,
} from "${name}/core/events/effect-relay";
import type { EffectDraft } from "${name}/core/events/effects";
import { createHandle } from "${name}/core/http/handle";
import { systemClock } from "${name}/core/jobs/clock";
import { fail, ok, type Result } from "${name}/core/shared/result";
import { createIds, systemRandomBytes } from "${name}/core/shared/ids";

export type Seen = [${typed.map((_, index) => `typeof m${String(index)}`).join(", ")}];

const good: Result<number, string> = ok(1);
const bad: Result<number, string> = fail("no");
// @ts-expect-error a number is not the error of a Result<number, string>
const wrong: Result<number, string> = fail(1);
export const results = [good, bad, wrong];

// A subscriber with effects: the draft it makes for an event, the relay that sends the rows, and the
// service binding the relay sends them through, which has the shape of a Worker's Fetcher.
declare const d1: D1Binding;
declare const mail: {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
};

const database = openDatabase(d1);
export const handle = createHandle({
  inbox: createD1Inbox(database),
  projections: [],
  reads: [{ type: "user.created", version: 1 }],
  clock: systemClock,
  ids: createIds(systemClock, systemRandomBytes),
  effects: (event): readonly EffectDraft[] => [
    { effect: "welcome", target: "mail", body: { eventId: event.id } },
  ],
});
export const relayJob = createEffectRelayJob(
  createEffectRelay({
    effects: createD1EffectStore(database),
    sender: createHttpEffectSender({ mail: { url: "https://mail.example/welcome", binding: mail } }),
    clock: systemClock,
  }),
);
export const relayCron: string = effectRelayCron;

// The catch-up after a switch of version: it rereads the feed of a publisher at the reads that are
// due, through a service binding to the publisher.
declare const publisher: { fetch(request: Request): Promise<Response> };
export const catchUp = createVersionCatchUp({
  source: "people",
  reads: [{ type: "user.created", version: 2 }],
  store: createD1ReadVersions(database),
  backfillFor: (due) => createBackfill({ feed: createFeedReader(publisher, due), handle }),
});

createHandle({
  inbox: createD1Inbox(database),
  projections: [],
  reads: [],
  clock: systemClock,
  ids: createIds(systemClock, systemRandomBytes),
  // @ts-expect-error a draft names the target it goes to
  effects: () => [{ effect: "welcome", body: {} }],
});
`,
  );
  const checked = run(
    join(consumer, "node_modules", ".bin", "tsc"),
    ["--noEmit", "-p", "."],
    consumer,
  );
  if (missingTypes.length > 0) {
    fail(
      "(b) types",
      missingTypes
        .map((entry) => `${entry.subpath}: ${entry.types ?? ""} is not in the package`)
        .join("\n"),
    );
  } else if (checked.status === 0 && typed.length > 0) {
    pass(
      "(b) types",
      `${String(typed.length)} declaration files resolved and a consumer file type-checks`,
    );
  } else {
    fail("(b) types", typed.length === 0 ? "no export has a types path" : tail(checked));
  }

  // (c) The installed command lists every command of its table, each one loads, and each one answers
  // `--help` and `-h` with its usage, from a folder that is no service.
  const commandsUrl = pathToFileURL(join(installed, "dist", "cli", "commands.js")).href;
  writeFileSync(
    join(consumer, "commands.mjs"),
    `const { commands } = await import(${JSON.stringify(commandsUrl)});
const bad = [];
for (const command of commands) {
  const module = await command.load().catch((error) => ({ error }));
  if (typeof module.run !== "function") bad.push(command.name + ": " + (module.error?.message ?? "no run export"));
}
console.log(JSON.stringify({ names: commands.map((command) => command.name), bad }));
`,
  );
  const table = run("node", ["commands.mjs"], consumer);
  const bin = join(consumer, "node_modules", ".bin", "service-kit");
  const help = run(bin, ["--help"], consumer);
  const empty = join(work, "empty");
  mkdirSync(empty);
  if (table.status === 0) {
    const { names, bad } = Commands.parse(JSON.parse(table.stdout));
    const unlisted = names.filter(
      (command) => !help.stdout.split("\n").some((line) => line.trim().startsWith(`${command} `)),
    );
    // A command that ran instead of printing its usage may never end, so each run has a time limit.
    const noUsage = names.flatMap((command) =>
      ["--help", "-h"].flatMap((flag) => {
        const ran = spawnSync(bin, [command, flag], {
          cwd: empty,
          encoding: "utf8",
          env: { ...process.env, CI: "1" },
          timeout: 30_000,
          killSignal: "SIGKILL",
        });
        const ended = ran.error === undefined && ran.signal === null && ran.status === 0;
        return ended && ran.stderr === "" && ran.stdout.includes(`service-kit ${command}`)
          ? []
          : [
              `${command} ${flag} (exit ${String(ran.status)}${ran.error === undefined ? "" : `, ${ran.error.message}`})`,
            ];
      }),
    );
    if (
      help.status === 0 &&
      unlisted.length === 0 &&
      bad.length === 0 &&
      noUsage.length === 0 &&
      names.length > 0
    ) {
      pass(
        "(c) commands",
        `--help lists all ${String(names.length)} commands, each one loads, and each prints its usage for --help and -h`,
      );
    } else {
      fail(
        "(c) commands",
        `exit ${String(help.status)}; not listed by --help: [${unlisted.join(", ")}]; not loadable: [${bad.join("; ")}]; no usage: [${noUsage.join("; ")}]`,
      );
    }
  } else {
    fail("(c) commands", `the command table did not load:\n${tail(table)}`);
  }

  // (d) publint and Are The Types Wrong on the tarball itself.
  const publint = run(
    join(repo, "node_modules", ".bin", "publint"),
    ["run", tarball, "--level", "warning"],
    repo,
  );
  if (publint.status === 0) {
    pass("(d) publint", "no error");
  } else {
    fail("(d) publint", tail(publint));
  }
  // attw skips `*` patterns, so it is given each expanded subpath that has declarations.
  const attw = run(
    join(repo, "node_modules", ".bin", "attw"),
    [
      tarball,
      "--profile",
      "esm-only",
      "--no-emoji",
      "--format",
      "ascii",
      "--entrypoints",
      ...typed.map((entry) => `./${entry.subpath}`),
    ],
    repo,
  );
  if (attw.status === 0) {
    pass("(d) attw", "no problem for an ESM-only package");
  } else {
    fail("(d) attw", tail(attw));
  }
  process.stdout.write(`tarball: ${relative(process.cwd(), tarball) || tarball}\n`);
} catch (error) {
  fail("pack", error instanceof Error ? error.message : String(error));
} finally {
  if (process.env["PACK_KEEP"] === "1") {
    process.stdout.write(`kept: ${work}\n`);
  } else {
    rmSync(work, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  process.stderr.write(`pack-test: FAIL (${String(failures.length)})\n`);
  process.exit(1);
}
process.stdout.write("pack-test: PASS\n");
