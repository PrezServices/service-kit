import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";
import { z } from "zod";

const project = join(import.meta.dirname, "..", "..");
const biome = join(project, "node_modules", ".bin", "biome");

const ConfigSchema = z.looseObject({
  vcs: z.looseObject({ enabled: z.boolean() }),
  plugins: z.array(z.looseObject({ path: z.string() })).default([]),
});
const config = ConfigSchema.parse(JSON.parse(readFileSync(join(project, "biome.json"), "utf8")));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
});

export interface Linted {
  readonly refused: boolean;
  readonly output: string;
}

/**
 * Lints one file holding `source` at `path`, under the project's own `biome.json` and the plugin
 * files it names, in a folder of their own. The folder is not a git checkout, so the project's
 * ignore file does not hide the file, and the path alone says which rules apply to it.
 */
export const lintInCopy = (path: string, source: string): Linted => {
  const root = mkdtempSync(join(tmpdir(), "lint-in-copy-"));
  roots.push(root);
  writeFileSync(
    join(root, "biome.json"),
    JSON.stringify({ ...config, vcs: { ...config.vcs, enabled: false } }),
  );
  for (const { path: plugin } of config.plugins) {
    mkdirSync(dirname(join(root, plugin)), { recursive: true });
    copyFileSync(join(project, plugin), join(root, plugin));
  }
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), source);
  const run = spawnSync(biome, ["lint", "--error-on-warnings", path], {
    cwd: root,
    encoding: "utf8",
  });
  return { refused: run.status !== 0, output: `${run.stdout}${run.stderr}` };
};
