import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedDomainFiles } from "../src/gates/mutation.ts";
import { cliMain, stubKitConfig } from "./support/cli.ts";

describe("the domain files a mutation run covers", () => {
  it.each([
    ["a file directly under a domain folder", ["src/domain/item.ts"], 1],
    ["a file of the layout that had contexts", ["src/contexts/billing/domain/invoice.ts"], 0],
    ["a file deeper than the domain folder", ["src/domain/nested/item.ts"], 0],
    ["a file of a feature", ["src/adapters/rest/create-item.ts"], 0],
    ["a file of an adapter", ["src/adapters/memory/item-repository.ts"], 0],
    ["a file of a core folder", ["src/core/http/api-keys.ts"], 0],
    ["a test", ["tests/domain/item.test.ts"], 0],
    ["a file that is not TypeScript", ["src/domain/notes.md"], 0],
    ["a folder named domain deeper in src", ["src/adapters/domain/item.ts"], 0],
    ["a path that only ends like one", ["xsrc/domain/item.ts"], 0],
    ["a path that only starts like one", ["src/domain/item.tsx"], 0],
  ])("takes %s as %i file(s)", (_label, paths, count) => {
    expect(changedDomainFiles(paths)).toHaveLength(count);
  });

  it("lists each file once, in a fixed order", () => {
    expect(
      changedDomainFiles([
        "src/domain/item.ts",
        "README.md",
        "src/domain/item-events.ts",
        "src/domain/item.ts",
        "src/domain/billing.ts",
      ]),
    ).toEqual(["src/domain/billing.ts", "src/domain/item-events.ts", "src/domain/item.ts"]);
  });

  it("lists nothing for no paths", () => {
    expect(changedDomainFiles([])).toEqual([]);
  });
});

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, stdio: "ignore" },
  );
};

const write = (cwd: string, path: string, text: string): void => {
  const target = join(cwd, path);
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, text);
};

/** A repository on main with one domain file committed, and a pnpm that records what it was asked. */
const repository = () => {
  const cwd = mkdtempSync(join(tmpdir(), "mutation-"));
  folders.push(cwd);
  git(cwd, "init", "--quiet", "--initial-branch=main");
  write(cwd, "kit.config.ts", stubKitConfig);
  write(cwd, "src/domain/item.ts", "export const item = 1;\n");
  write(cwd, "src/core/jobs/clock.ts", "export const clock = 1;\n");
  write(cwd, ".gitignore", "src/domain/scratch.ts\n");
  git(cwd, "add", "--all");
  git(cwd, "commit", "--quiet", "--message", "first");
  git(cwd, "switch", "--quiet", "--create", "work");
  const bin = join(cwd, ".bin");
  const record = join(cwd, ".pnpm-args");
  write(
    cwd,
    ".bin/pnpm",
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nexit "\${PNPM_EXIT:-0}"\n`,
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  return {
    cwd,
    run: (args: readonly string[], exit = "0") => {
      const done = spawnSync(process.execPath, [cliMain, "mutation", ...args], {
        cwd,
        encoding: "utf8",
        // No other variable, so nothing a developer has set can reach a test.
        env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, PNPM_EXIT: exit },
      });
      return { status: done.status, stdout: done.stdout, stderr: done.stderr };
    },
    pnpmArgs: (): string[] | undefined => {
      try {
        return readFileSync(record, "utf8")
          .split("\n")
          .filter((line) => line !== "");
      } catch {
        return undefined;
      }
    },
  };
};

describe("make mutation", () => {
  it("passes without running Stryker when no domain file differs from the base", () => {
    const repo = repository();
    write(repo.cwd, "src/core/jobs/clock.ts", "export const clock = 2;\n");
    const run = repo.run(["--base", "main"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("no domain file differs from main, so nothing to mutate");
    expect(repo.pnpmArgs()).toBeUndefined();
  });

  it("runs Stryker on a domain file changed in the working tree, and only on it", () => {
    const repo = repository();
    write(repo.cwd, "src/domain/item.ts", "export const item = 2;\n");
    write(repo.cwd, "src/core/jobs/clock.ts", "export const clock = 2;\n");
    const run = repo.run(["--base", "main"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("mutating src/domain/item.ts");
    expect(repo.pnpmArgs()).toEqual(["exec", "stryker", "run", "--mutate", "src/domain/item.ts"]);
  });

  it("runs Stryker on a domain file changed in a commit of the branch", () => {
    const repo = repository();
    write(repo.cwd, "src/domain/item.ts", "export const item = 2;\n");
    git(repo.cwd, "commit", "--quiet", "--all", "--message", "change the domain");
    const run = repo.run(["--base", "main"]);
    expect(run.status).toBe(0);
    expect(repo.pnpmArgs()?.slice(-1)).toEqual(["src/domain/item.ts"]);
  });

  it("runs Stryker on a new domain file that git does not track yet, and not on an ignored one", () => {
    const repo = repository();
    write(repo.cwd, "src/domain/item-events.ts", "export const events = 1;\n");
    write(repo.cwd, "src/domain/scratch.ts", "export const scratch = 1;\n");
    const run = repo.run(["--base", "main"]);
    expect(run.status).toBe(0);
    expect(repo.pnpmArgs()?.slice(-1)).toEqual(["src/domain/item-events.ts"]);
  });

  it("does not run Stryker on a domain file that the branch deleted", () => {
    const repo = repository();
    git(repo.cwd, "rm", "--quiet", "src/domain/item.ts");
    const run = repo.run(["--base", "main"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("nothing to mutate");
    expect(repo.pnpmArgs()).toBeUndefined();
  });

  it("passes the files it found as one comma separated list", () => {
    const repo = repository();
    write(repo.cwd, "src/domain/item.ts", "export const item = 2;\n");
    write(repo.cwd, "src/domain/item-events.ts", "export const events = 1;\n");
    repo.run(["--base", "main"]);
    expect(repo.pnpmArgs()?.slice(-1)).toEqual(["src/domain/item-events.ts,src/domain/item.ts"]);
  });

  it("fails when Stryker fails, as it does under the score", () => {
    const repo = repository();
    write(repo.cwd, "src/domain/item.ts", "export const item = 2;\n");
    expect(repo.run(["--base", "main"], "1").status).toBe(1);
  });

  it("compares with origin/main, then main, when it is not told a base", () => {
    const repo = repository();
    write(repo.cwd, "src/domain/item.ts", "export const item = 2;\n");
    const run = repo.run([]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("mutating src/domain/item.ts");
  });

  it("refuses a base that is not a commit", () => {
    const repo = repository();
    const run = repo.run(["--base", "nowhere"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("nowhere is not a commit here");
    expect(repo.pnpmArgs()).toBeUndefined();
  });

  it("refuses an option it does not know, and says how it is used", () => {
    const repo = repository();
    const run = repo.run(["--nope"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("usage: service-kit mutation [--base <ref>]");
  });

  it("prints its usage for --help", () => {
    const repo = repository();
    const run = repo.run(["--help"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("usage: service-kit mutation [--base <ref>]");
  });
});
