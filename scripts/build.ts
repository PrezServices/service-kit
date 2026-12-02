import { spawnSync } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

/** Builds `dist/` from `src/`: JavaScript and declarations, with the `.ts` of each import rewritten to `.js`. */
const repo = resolve(import.meta.dirname, "..");
rmSync(join(repo, "dist"), { recursive: true, force: true });
const tsc = spawnSync(join(repo, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"], {
  cwd: repo,
  stdio: "inherit",
});
if (tsc.status !== 0) {
  process.exit(tsc.status ?? 1);
}
chmodSync(join(repo, "dist", "cli", "main.js"), 0o755);
process.stdout.write("build: dist/ written\n");
