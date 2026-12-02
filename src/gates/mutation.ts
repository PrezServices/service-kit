import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

export const usage = `usage: service-kit mutation [--base <ref>]

Runs StrykerJS on the domain files this branch changed: the .ts files directly under
src/domain/. A file counts as changed when it differs from the commit where the
branch left <ref>, in a commit, in the index or in the working tree, or when it is new and not
ignored. <ref> is origin/main, otherwise main. A pull request into another branch passes that branch.

stryker.config.json sets the score the run has to reach, so a surviving mutant that takes the score
under it fails the run. With no changed domain file there is nothing to mutate and the run passes.
make mutate runs every file the config lists, which is slower.
`;

const domainFile = /^src\/domain\/[^/]+\.ts$/u;
const trunks = ["origin/main", "main"];

const byText = (left: string, right: string): number => left.localeCompare(right, "en");

/** The files of `paths` that hold domain code, once each, in a fixed order. */
export const changedDomainFiles = (paths: readonly string[]): string[] =>
  [...new Set(paths)].filter((path) => domainFile.test(path)).toSorted(byText);

const git = (root: string, args: readonly string[]): string =>
  execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

const resolves = (root: string, ref: string): boolean => {
  try {
    git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

const changedSince = (root: string, base: string): string[] => {
  const forkPoint = git(root, ["merge-base", "HEAD", base]).trim();
  return [
    ...lines(git(root, ["diff", "--name-only", "--diff-filter=d", forkPoint])),
    ...lines(git(root, ["ls-files", "--others", "--exclude-standard"])),
  ];
};

/** `service-kit mutation`: StrykerJS on the domain files of the service at `root` that its branch changed. */
export const run = (argv: readonly string[], root: string): number => {
  let base: string | undefined;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { base: { type: "string" }, help: { type: "boolean", short: "h" } },
      strict: true,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
    base = values.base;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const ref = base ?? trunks.find((trunk) => resolves(root, trunk));
  if (ref === undefined || !resolves(root, ref)) {
    process.stderr.write(
      `mutation: ${ref ?? trunks.join(" or ")} is not a commit here, so there is nothing to compare the branch with. Pass --base <ref>.\n`,
    );
    return 2;
  }
  const files = changedDomainFiles(changedSince(root, ref));
  if (files.length === 0) {
    process.stdout.write(`mutation: no domain file differs from ${ref}, so nothing to mutate.\n`);
    return 0;
  }
  process.stdout.write(`mutation: mutating ${files.join(", ")}\n`);
  const ran = spawnSync("pnpm", ["exec", "stryker", "run", "--mutate", files.join(",")], {
    cwd: root,
    stdio: "inherit",
  });
  return ran.status ?? 1;
};
