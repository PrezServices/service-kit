import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

export const createRepo = (): string => {
  const repo = mkdtempSync(join(tmpdir(), "migration-gate-"));
  git(repo, "init", "--quiet", "--initial-branch=main");
  return repo;
};

export const removeRepo = (repo: string): void => {
  rmSync(repo, { recursive: true, force: true });
};

export const write = (repo: string, path: string, content: string): void => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
};

/** Commits the whole working tree, an empty commit included, and returns the new commit's sha. */
export const commitAll = (repo: string, message: string): string => {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--allow-empty", "--message", message);
  return git(repo, "rev-parse", "HEAD").trim();
};

/**
 * Starts a merge and stops before the commit, so the caller writes the resolution and commits it
 * with `commitAll`. Both sides of a journal conflict are expected, so a merge that stops on a
 * conflict is not an error.
 */
export const startMerge = (repo: string, ...args: string[]): void => {
  try {
    git(repo, "merge", "--quiet", "--no-commit", ...args);
  } catch (error) {
    const stopped = error instanceof Error && "status" in error && error.status === 1;
    if (!stopped) {
      throw error;
    }
  }
};
