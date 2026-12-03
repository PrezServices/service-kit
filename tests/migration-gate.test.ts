import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluate, type History, runGate, usage } from "../src/gates/migration-gate.ts";
import { serviceKit, writeStubConfig } from "./support/cli.ts";
import { commitAll, createRepo, git, removeRepo, startMerge, write } from "./support/git-repo.ts";

const fixtures = join(import.meta.dirname, "fixtures", "replay-index-edit");

const repos: string[] = [];
const newRepo = (): string => {
  const repo = createRepo();
  repos.push(repo);
  return repo;
};
afterEach(() => {
  for (const repo of repos.splice(0)) {
    removeRepo(repo);
  }
});

/**
 * Makes `folder` a service root for the command, with a stub `kit.config.ts` that git ignores, so the
 * file sits outside the history the gate reads and no commit of a test picks it up. A folder that is
 * no git checkout just gets the file.
 */
const markAsService = (folder: string): void => {
  writeStubConfig(folder);
  try {
    const exclude = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
      {
        cwd: folder,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    appendFileSync(exclude, "kit.config.ts\n");
  } catch {
    // Not a git checkout.
  }
};

/** Runs `service-kit migration-gate` from `cwd`, a folder of a test, which becomes a service root. */
const cli = (cwd: string, ...args: string[]) => {
  markAsService(cwd);
  return serviceKit("migration-gate", args, { cwd });
};

/**
 * Runs the gate as the Makefile of a service does for `make migration-gate BASE=<base>`, which is how
 * its `make verify` and CI reach the gate: `--base=<base>` when there is a base. CI passes an empty
 * BASE on a push, and so does a call without a base.
 */
const gate = (repo: string, base = "") => cli(repo, ...(base === "" ? [] : [`--base=${base}`]));

const journalText = (tags: readonly string[], editedIndex?: number): string =>
  JSON.stringify({
    version: "7",
    dialect: "sqlite",
    entries: tags.map((tag, idx) => ({
      idx,
      version: "6",
      when: 1000 + idx + (idx === editedIndex ? 1 : 0),
      tag,
      breakpoints: true,
    })),
  });

const journal = (...tags: string[]): string => journalText(tags);

/** The same journal with the `when` of one entry moved, as a rewrite of that entry would. */
const journalEdited = (index: number, ...tags: string[]): string => journalText(tags, index);

const short = (sha: string): string => sha.slice(0, 7);

describe("the command line", () => {
  it("prints the semantics with --help and exits 0", () => {
    const result = serviceKit("migration-gate", ["--help"], { cwd: process.cwd() });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(usage);
    const words = usage.replaceAll(/\s+/gu, " ");
    expect(words).toContain("the first commit that added it");
    expect(words).toContain("an edit that was later reverted passes");
    expect(words).toContain("Append-only");
    expect(words).toContain("a refused commit sets nothing");
    expect(words).toContain("the first counted commit that held it");
    expect(words).toContain("an edit, or an insert, that was later restored passes");
    expect(words).toContain("fetch-depth: 0");
    expect(words).toContain("Commits are read in layers, oldest first");
    expect(words).toContain(
      "A branch of the stack is a local or remote-tracking branch whose tip the base branch holds and the trunk does not",
    );
    expect(words).toContain(
      "Between branches that hold one another, which parent of a merge is which decides nothing",
    );
    expect(words).toContain(
      "a merge reads the line it brought in before the line it was merged into",
    );
    expect(words).toContain(
      "the gate reads the branch HEAD is stacked on in that branch's own layers, and refuses HEAD when that branch's journal does not keep what its own history put there",
    );
    expect(words).toContain("A branch's own commits stay strict");
    expect(words).toContain("The trunk is origin/main, otherwise main, otherwise --base");
  });

  it("exits 2 with the usage on an unknown option", () => {
    const result = cli(newRepo(), "--nope");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage: service-kit migration-gate");
  });

  it("passes in a repo that has no migrations", () => {
    const repo = newRepo();
    write(repo, "README.md", "hello");
    commitAll(repo, "first");
    const result = cli(repo);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("migration-gate: ok\n");
  });

  it("passes in a repo that has no commits", () => {
    const repo = newRepo();
    write(repo, "migrations/d1/0000_a.sql", "create table a (id integer);");
    expect(cli(repo).status).toBe(0);
  });

  it("fails outside a git repository", () => {
    const result = cli(mkdtempSync(join(tmpdir(), "no-git-")));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not inside a git repository");
  });

  it("fails in a shallow clone and says the gate needs full history", () => {
    const origin = newRepo();
    write(origin, "migrations/d1/0000_a.sql", "one");
    commitAll(origin, "first");
    write(origin, "README.md", "two");
    commitAll(origin, "second");
    const clone = join(newRepo(), "clone");
    git(origin, "clone", "--quiet", "--depth", "1", `file://${origin}`, clone);
    const result = cli(clone);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("shallow clone");
    expect(result.stderr).toContain("needs full history");
    expect(result.stderr).toContain("fetch-depth: 0");
  });

  it("names the file and the short sha of the commit that added it", () => {
    const repo = newRepo();
    write(repo, "migrations/d1/0000_a.sql", "create table a (id integer);");
    const sha = commitAll(repo, "add");
    write(repo, "migrations/d1/0000_a.sql", "create table a (id text);");
    const result = cli(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `migrations/d1/0000_a.sql is changed, but it was added in ${short(sha)}`,
    );
    expect(result.stderr).toContain("migration-gate: FAIL (1 refused)");
  });

  it("says a deleted migration is missing", () => {
    const repo = newRepo();
    write(repo, "migrations/d1/0000_a.sql", "create table a (id integer);");
    commitAll(repo, "add");
    git(repo, "rm", "--quiet", "migrations/d1/0000_a.sql");
    commitAll(repo, "remove");
    expect(cli(repo).stderr).toContain("migrations/d1/0000_a.sql is missing");
  });

  it("passes when an edit was reverted", () => {
    const repo = newRepo();
    write(repo, "migrations/d1/meta/0000_snapshot.json", "{}");
    commitAll(repo, "add");
    write(repo, "migrations/d1/meta/0000_snapshot.json", '{"a":1}');
    commitAll(repo, "edit");
    write(repo, "migrations/d1/meta/0000_snapshot.json", "{}");
    expect(cli(repo).status).toBe(0);
  });

  it("refuses a change in a commit, not only in the working tree", () => {
    const repo = newRepo();
    write(repo, "migrations/d1/0000_a.sql", "one");
    commitAll(repo, "add");
    write(repo, "migrations/d1/0000_a.sql", "two");
    commitAll(repo, "edit");
    expect(cli(repo).status).toBe(1);
  });

  it("guards only *.sql and meta/*_snapshot.json under the directory", () => {
    const repo = newRepo();
    for (const path of [
      "migrations/d1/README.md",
      "migrations/d1/archive/0000_a.sql",
      "migrations/d1/meta/notes.json",
    ]) {
      write(repo, path, "one");
    }
    commitAll(repo, "add");
    for (const path of [
      "migrations/d1/README.md",
      "migrations/d1/archive/0000_a.sql",
      "migrations/d1/meta/notes.json",
    ]) {
      write(repo, path, "two");
    }
    expect(cli(repo).status).toBe(0);
  });

  it("takes another directory with --dir", () => {
    const repo = newRepo();
    write(repo, "db/0000_a.sql", "one");
    write(repo, "migrations/d1/0000_b.sql", "one");
    commitAll(repo, "add");
    write(repo, "db/0000_a.sql", "two");
    expect(cli(repo).status).toBe(0);
    const spaced = cli(repo, "--dir", "db");
    expect(spaced.status).toBe(1);
    expect(spaced.stderr).toContain("db/0000_a.sql");
    expect(cli(repo, "--dir=db").status).toBe(1);
  });

  it("works from a package folder of a monorepo", () => {
    const repo = newRepo();
    write(repo, "other/migrations/d1/0000_x.sql", "one");
    write(repo, "pkg/migrations/d1/0000_a.sql", "one");
    const sha = commitAll(repo, "add");
    write(repo, "other/migrations/d1/0000_x.sql", "two");
    write(repo, "pkg/migrations/d1/0000_a.sql", "two");
    const result = cli(join(repo, "pkg"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `migrations/d1/0000_a.sql is changed, but it was added in ${short(sha)}`,
    );
    expect(result.stderr).not.toContain("0000_x.sql");
    expect(result.stderr).toContain("FAIL (1 refused)");
  });
});

const startJournal = (): { repo: string; sha: string } => {
  const repo = newRepo();
  write(repo, "migrations/d1/meta/_journal.json", journal("0000_a", "0001_b"));
  return { repo, sha: commitAll(repo, "journal") };
};

describe("the journal", () => {
  it("lets entries be appended", () => {
    const { repo } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", journal("0000_a", "0001_b", "0002_c"));
    commitAll(repo, "append");
    expect(cli(repo).status).toBe(0);
  });

  it("names the index and tag of a lost entry", () => {
    const { repo, sha } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", journal("0000_a"));
    const result = cli(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `migrations/d1/meta/_journal.json entry 1 (0001_b) is gone, but it was committed in ${short(sha)}`,
    );
  });

  it("names the index and tag of a changed entry", () => {
    const { repo } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", journal("0000_a", "0001_renamed"));
    expect(cli(repo).stderr).toContain("entry 1 (0001_b) was changed");
  });

  it("names the index and tag of a reordered entry", () => {
    const { repo } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", journal("0001_b", "0000_a"));
    const result = cli(repo);
    expect(result.stderr).toContain("entry 0 (0000_a)");
    expect(result.stderr).toContain("moved to index");
  });

  it("refuses a lost entry even after the lost state was committed", () => {
    const { repo } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", journal("0000_a"));
    commitAll(repo, "drop");
    expect(cli(repo).stderr).toContain("entry 1 (0001_b) is gone");
  });

  it("passes once an edited entry is restored, and names the commit that first held it while edited", () => {
    const { repo } = startJournal();
    const appended = journal("0000_a", "0001_b", "0002_c");
    write(repo, "migrations/d1/meta/_journal.json", appended);
    const appendSha = commitAll(repo, "append");
    expect(runGate(repo)).toEqual([]);

    write(repo, "migrations/d1/meta/_journal.json", journalEdited(2, "0000_a", "0001_b", "0002_c"));
    commitAll(repo, "edit entry 2");
    const edited = cli(repo);
    expect(edited.status).toBe(1);
    expect(edited.stderr).toContain(
      `migrations/d1/meta/_journal.json entry 2 (0002_c) was changed, but it was committed in ${short(appendSha)}`,
    );

    write(repo, "migrations/d1/meta/_journal.json", appended);
    commitAll(repo, "restore entry 2");
    expect(runGate(repo)).toEqual([]);
    expect(cli(repo).status).toBe(0);
  });

  it("compares an entry with the first commit that held its index, not with every version", () => {
    const { repo } = startJournal();
    const appended = journal("0000_a", "0001_b", "0002_c");
    write(repo, "migrations/d1/meta/_journal.json", appended);
    commitAll(repo, "append");
    write(repo, "migrations/d1/meta/_journal.json", journalEdited(1, "0000_a", "0001_b", "0002_c"));
    commitAll(repo, "edit entry 1");
    write(repo, "migrations/d1/meta/_journal.json", appended);
    commitAll(repo, "restore entry 1");
    write(
      repo,
      "migrations/d1/meta/_journal.json",
      journal("0000_a", "0001_b", "0002_c", "0003_d"),
    );
    commitAll(repo, "append again");
    expect(runGate(repo)).toEqual([]);
  });

  describe("after an insert that the gate refused", () => {
    const original = journal("0000_a", "0001_b", "0002_c", "0003_d");
    const inserted = journal("0000_a", "0001_b", "0004_x", "0002_c", "0003_d");

    const refusedInsert = (): { repo: string; sha: string } => {
      const repo = newRepo();
      write(repo, "migrations/d1/meta/_journal.json", original);
      const sha = commitAll(repo, "four migrations");
      expect(runGate(repo)).toEqual([]);
      write(repo, "migrations/d1/meta/_journal.json", inserted);
      commitAll(repo, "insert 0004_x at index 2");
      const result = cli(repo);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `entry 2 (0002_c) moved to index 3, but it was committed in ${short(sha)}`,
      );
      return { repo, sha };
    };

    it("passes the journal restored byte for byte", () => {
      const { repo } = refusedInsert();
      write(repo, "migrations/d1/meta/_journal.json", original);
      commitAll(repo, "restore the journal");
      expect(runGate(repo)).toEqual([]);
      expect(cli(repo).status).toBe(0);
    });

    it("passes the entries back in place with the new entry appended, which is the remedy it names", () => {
      const { repo } = refusedInsert();
      write(
        repo,
        "migrations/d1/meta/_journal.json",
        journal("0000_a", "0001_b", "0002_c", "0003_d", "0004_x"),
      );
      commitAll(repo, "put the entries back and append 0004_x");
      expect(runGate(repo)).toEqual([]);
      expect(cli(repo).status).toBe(0);
    });

    it("still refuses a lost entry and an edit", () => {
      const { repo, sha } = refusedInsert();
      write(repo, "migrations/d1/meta/_journal.json", journal("0000_a", "0001_b", "0002_c"));
      expect(runGate(repo)).toEqual([
        expect.objectContaining({ kind: "journal", index: 3, tag: "0003_d", change: "lost", sha }),
      ]);
      write(
        repo,
        "migrations/d1/meta/_journal.json",
        journalEdited(1, "0000_a", "0001_b", "0002_c", "0003_d"),
      );
      expect(runGate(repo)).toEqual([
        expect.objectContaining({
          kind: "journal",
          index: 1,
          tag: "0001_b",
          change: "changed",
          sha,
        }),
      ]);
    });

    it("holds an entry that a later accepted commit appended", () => {
      const { repo } = refusedInsert();
      const appended = journal("0000_a", "0001_b", "0002_c", "0003_d", "0004_x");
      write(repo, "migrations/d1/meta/_journal.json", appended);
      const appendSha = commitAll(repo, "put the entries back and append 0004_x");
      write(repo, "migrations/d1/meta/_journal.json", original);
      expect(runGate(repo)).toEqual([
        expect.objectContaining({
          kind: "journal",
          index: 4,
          tag: "0004_x",
          change: "lost",
          sha: appendSha,
        }),
      ]);
    });
  });

  it("refuses an edit that stays in place, naming the commit that first held the entry", () => {
    const { repo, sha } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", journalEdited(0, "0000_a", "0001_b"));
    commitAll(repo, "edit entry 0");
    expect(runGate(repo)).toEqual([
      expect.objectContaining({ kind: "journal", index: 0, tag: "0000_a", sha }),
    ]);
  });

  it("refuses a deleted journal", () => {
    const { repo } = startJournal();
    git(repo, "rm", "--quiet", "migrations/d1/meta/_journal.json");
    expect(cli(repo).stderr).toContain("entry 0 (0000_a) is gone");
  });

  it("refuses a journal that is no longer readable", () => {
    const { repo } = startJournal();
    write(repo, "migrations/d1/meta/_journal.json", "not json");
    expect(cli(repo).stderr).toContain("is not JSON with an entries array");
  });
});

describe("replaying an edit of a migration and its snapshot", () => {
  it("refuses the edit of 0002_send_api.sql and 0002_snapshot.json", () => {
    const repo = newRepo();
    const install = (folder: "before" | "after"): void => {
      const text = (name: string): string => readFileSync(join(fixtures, folder, name), "utf8");
      write(repo, "migrations/d1/0002_send_api.sql", text("0002_send_api.sql"));
      write(repo, "migrations/d1/meta/0002_snapshot.json", text("0002_snapshot.json"));
      write(repo, "migrations/d1/meta/_journal.json", text("_journal.json"));
    };
    install("before");
    const added = commitAll(repo, "before the edit");
    install("after");
    commitAll(repo, "the edit");

    const result = cli(repo);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `migrations/d1/0002_send_api.sql is changed, but it was added in ${short(added)}`,
    );
    expect(result.stderr).toContain(
      `migrations/d1/meta/0002_snapshot.json is changed, but it was added in ${short(added)}`,
    );
    expect(result.stderr).toContain("FAIL (2 refused)");
  });

  it("passes the commit before it", () => {
    const repo = newRepo();
    write(
      repo,
      "migrations/d1/0002_send_api.sql",
      readFileSync(join(fixtures, "before", "0002_send_api.sql"), "utf8"),
    );
    commitAll(repo, "before the edit");
    expect(runGate(repo)).toEqual([]);
  });
});

const journalFile = "migrations/d1/meta/_journal.json";

/**
 * Main and a feature branch both start from [0000_a, 0001_b]. The branch commits 0002_y. Main
 * commits 0002_x, which is deployed. The branch then merges main, with the journal resolved to
 * `resolved`, and the repo is left on the branch tip.
 */
const mergeMainIntoBranch = (resolved: readonly string[]): { repo: string; xSha: string } => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat");
  write(repo, "migrations/d1/0002_y.sql", "create table y (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_y"));
  commitAll(repo, "feat: add y");
  git(repo, "checkout", "--quiet", "main");
  write(repo, "migrations/d1/0002_x.sql", "create table x (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_x"));
  const xSha = commitAll(repo, "main: add x");
  git(repo, "checkout", "--quiet", "feat");
  startMerge(repo, "--no-ff", "main");
  write(repo, journalFile, journal(...resolved));
  commitAll(repo, "merge main into feat");
  return { repo, xSha };
};

/** Like `mergeMainIntoBranch`, but main is only a remote-tracking branch, `origin/main`, that the local main has not caught up with. */
const mergeOriginMainIntoBranch = (resolved: readonly string[]): string => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_y"));
  commitAll(repo, "feat: add y");
  git(repo, "checkout", "--quiet", "-b", "upstream", "main");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_x"));
  commitAll(repo, "main: add x");
  git(repo, "update-ref", "refs/remotes/origin/main", "upstream");
  git(repo, "checkout", "--quiet", "feat");
  git(repo, "branch", "--quiet", "-D", "upstream");
  startMerge(repo, "--no-ff", "origin/main");
  write(repo, journalFile, journal(...resolved));
  commitAll(repo, "merge origin/main into feat");
  return repo;
};

/** Like `mergeMainIntoBranch`, but the trunk is called develop, so neither origin/main nor main names it. */
const mergeDevelopIntoBranch = (resolved: readonly string[]): string => {
  const { repo } = mergeMainIntoBranch(resolved);
  git(repo, "branch", "--move", "main", "develop");
  return repo;
};

/** Both sides add migrations/d1/0002_x.sql with different text, and the merge keeps `kept`. */
const mergeSameNameMigration = (kept: string): { repo: string; xSha: string } => {
  const repo = newRepo();
  write(repo, "README.md", "base");
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat");
  write(repo, "migrations/d1/0002_x.sql", "two");
  commitAll(repo, "feat: add x");
  git(repo, "checkout", "--quiet", "main");
  write(repo, "migrations/d1/0002_x.sql", "one");
  const xSha = commitAll(repo, "main: add x");
  git(repo, "checkout", "--quiet", "feat");
  startMerge(repo, "--no-ff", "main");
  write(repo, "migrations/d1/0002_x.sql", kept);
  commitAll(repo, "merge main into feat");
  return { repo, xSha };
};

/** The merge of main into the branch adds 0001_b.sql, which neither parent holds. */
const mergeThatAddsAMigration = (): { repo: string; mergeSha: string } => {
  const repo = newRepo();
  write(repo, "migrations/d1/0000_a.sql", "create table a (id integer);");
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat");
  write(repo, "feat.txt", "feature");
  commitAll(repo, "feat: work");
  git(repo, "checkout", "--quiet", "main");
  write(repo, "main.txt", "main");
  commitAll(repo, "main: work");
  git(repo, "checkout", "--quiet", "feat");
  startMerge(repo, "--no-ff", "main");
  write(repo, "migrations/d1/0001_b.sql", "create table b (id integer);");
  return { repo, mergeSha: commitAll(repo, "merge main into feat, adding 0001_b") };
};

/** Where CI and a developer run the gate: the branch tip itself, and the repo after each way to land it. */
const landings: Record<string, (repo: string) => void> = {
  "the feature tip": () => undefined,
  "the PR merge ref": (repo) => {
    git(repo, "checkout", "--quiet", "--detach", "main");
    git(repo, "merge", "--quiet", "--no-ff", "--message", "merge ref", "feat");
  },
  "main after a merge commit": (repo) => {
    git(repo, "checkout", "--quiet", "main");
    git(repo, "merge", "--quiet", "--no-ff", "--message", "merge commit", "feat");
  },
  "main after a squash": (repo) => {
    git(repo, "checkout", "--quiet", "main");
    git(repo, "merge", "--quiet", "--squash", "feat");
    commitAll(repo, "squash");
  },
};

describe("the journal across a merge", () => {
  for (const [place, land] of Object.entries(landings)) {
    it(`passes [a, b, x, y] on ${place}`, () => {
      const { repo } = mergeMainIntoBranch(["0000_a", "0001_b", "0002_x", "0002_y"]);
      land(repo);
      expect(runGate(repo)).toEqual([]);
      expect(cli(repo).status).toBe(0);
    });

    it(`refuses [a, b, y, x], which moves main's 0002_x, on ${place}`, () => {
      const { repo, xSha } = mergeMainIntoBranch(["0000_a", "0001_b", "0002_y", "0002_x"]);
      land(repo);
      expect(runGate(repo)).toEqual([
        expect.objectContaining({
          kind: "journal",
          index: 2,
          tag: "0002_x",
          change: "moved",
          movedTo: 3,
          sha: xSha,
        }),
      ]);
      expect(cli(repo).stderr).toContain(
        `entry 2 (0002_x) moved to index 3, but it was committed in ${short(xSha)}`,
      );
    });

    it(`refuses [a, b, y], which drops main's 0002_x, on ${place}`, () => {
      const { repo, xSha } = mergeMainIntoBranch(["0000_a", "0001_b", "0002_y"]);
      land(repo);
      expect(runGate(repo)).toEqual([
        expect.objectContaining({
          kind: "journal",
          index: 2,
          tag: "0002_x",
          change: "changed",
          sha: xSha,
        }),
      ]);
    });
  }

  it("passes the correct resolution after a refused one was committed over", () => {
    const { repo } = mergeMainIntoBranch(["0000_a", "0001_b", "0002_y", "0002_x"]);
    expect(runGate(repo)).toHaveLength(1);
    write(repo, journalFile, journal("0000_a", "0001_b", "0002_x", "0002_y"));
    commitAll(repo, "resolve the journal again");
    expect(runGate(repo)).toEqual([]);
    git(repo, "checkout", "--quiet", "--detach", "main");
    git(repo, "merge", "--quiet", "--no-ff", "--message", "merge ref", "feat");
    expect(runGate(repo)).toEqual([]);
  });

  describe("when the local main is behind origin/main", () => {
    it("passes [a, b, x, y]", () => {
      const repo = mergeOriginMainIntoBranch(["0000_a", "0001_b", "0002_x", "0002_y"]);
      expect(runGate(repo)).toEqual([]);
    });

    it("refuses [a, b, y, x]", () => {
      const repo = mergeOriginMainIntoBranch(["0000_a", "0001_b", "0002_y", "0002_x"]);
      expect(runGate(repo)).toEqual([
        expect.objectContaining({ kind: "journal", index: 2, tag: "0002_x" }),
      ]);
    });
  });

  describe("with a trunk that is not called main", () => {
    it("refuses [a, b, y, x] with --base", () => {
      const repo = mergeDevelopIntoBranch(["0000_a", "0001_b", "0002_y", "0002_x"]);
      const result = cli(repo, "--base", "develop");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("entry 2 (0002_x) moved to index 3");
    });

    it("passes [a, b, x, y] with --base=develop", () => {
      const repo = mergeDevelopIntoBranch(["0000_a", "0001_b", "0002_x", "0002_y"]);
      expect(cli(repo, "--base=develop").status).toBe(0);
    });

    it("has only the first parents to go by without one", () => {
      const refused = mergeDevelopIntoBranch(["0000_a", "0001_b", "0002_y", "0002_x"]);
      expect(cli(refused).status).toBe(0);
    });

    it("fails on a base that is not a commit", () => {
      const result = cli(
        mergeDevelopIntoBranch(["0000_a", "0001_b", "0002_x", "0002_y"]),
        "--base",
        "nope",
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("base nope is not a commit");
    });
  });

  it("holds a migration of the branch to the commit that added it, until a squash drops that commit", () => {
    // Drizzle-style: the branch deletes 0002_y.sql and regenerates it as 0003_y after main's x.
    const { repo } = mergeMainIntoBranch(["0000_a", "0001_b", "0002_x", "0002_y"]);
    git(repo, "rm", "--quiet", "migrations/d1/0002_y.sql");
    write(repo, "migrations/d1/0003_y.sql", "create table y (id integer);");
    commitAll(repo, "regenerate y after x");
    expect(runGate(repo)).toEqual([
      expect.objectContaining({ kind: "file", path: "migrations/d1/0002_y.sql" }),
    ]);
    landings["main after a squash"]?.(repo);
    expect(runGate(repo)).toEqual([]);
  });

  it("still refuses an edit to an entry that only the branch holds", () => {
    const repo = newRepo();
    write(repo, journalFile, journal("0000_a", "0001_b"));
    commitAll(repo, "base");
    git(repo, "checkout", "--quiet", "-b", "feat");
    write(repo, journalFile, journal("0000_a", "0001_b", "0002_y"));
    const added = commitAll(repo, "feat: add y");
    write(repo, journalFile, journalEdited(2, "0000_a", "0001_b", "0002_y"));
    commitAll(repo, "feat: change y");
    expect(runGate(repo)).toEqual([
      expect.objectContaining({ kind: "journal", index: 2, tag: "0002_y", sha: added }),
    ]);
  });

  it("holds a migration that both sides added under one name to main's copy", () => {
    expect(runGate(mergeSameNameMigration("one").repo)).toEqual([]);
    const { repo, xSha } = mergeSameNameMigration("two");
    expect(runGate(repo)).toEqual([
      expect.objectContaining({ kind: "file", path: "migrations/d1/0002_x.sql", sha: xSha }),
    ]);
  });

  describe("a migration that a merge commit adds", () => {
    it("is guarded on the branch that holds the merge", () => {
      const { repo, mergeSha } = mergeThatAddsAMigration();
      expect(runGate(repo)).toEqual([]);
      write(repo, "migrations/d1/0001_b.sql", "create table b (id text);");
      expect(runGate(repo)).toEqual([
        expect.objectContaining({ kind: "file", path: "migrations/d1/0001_b.sql", sha: mergeSha }),
      ]);
    });

    it("is guarded on main after the branch lands", () => {
      const { repo } = mergeThatAddsAMigration();
      git(repo, "checkout", "--quiet", "main");
      git(repo, "merge", "--quiet", "--no-ff", "--message", "land", "feat");
      const landing = git(repo, "rev-parse", "HEAD").trim();
      write(repo, "migrations/d1/0001_b.sql", "create table b (id text);");
      expect(runGate(repo)).toEqual([
        expect.objectContaining({ kind: "file", path: "migrations/d1/0001_b.sql", sha: landing }),
      ]);
    });
  });

  it("refuses the replayed edit when both commits are on a branch off main", () => {
    const repo = newRepo();
    write(repo, "README.md", "base");
    commitAll(repo, "base");
    git(repo, "checkout", "--quiet", "-b", "feat");
    const install = (folder: "before" | "after"): void => {
      const text = (name: string): string => readFileSync(join(fixtures, folder, name), "utf8");
      write(repo, "migrations/d1/0002_send_api.sql", text("0002_send_api.sql"));
      write(repo, "migrations/d1/meta/0002_snapshot.json", text("0002_snapshot.json"));
      write(repo, journalFile, text("_journal.json"));
    };
    install("before");
    commitAll(repo, "before the edit");
    install("after");
    commitAll(repo, "the edit");
    const result = cli(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("FAIL (2 refused)");
  });
});

/**
 * A stack of two PRs. PR 1 is feat1 into main, and PR 2 is feat2 into feat1. feat1 adds 0002_p. feat2
 * branches from it and adds 0003_y. Then a review fix on feat1 adds 0003_x, a new migration because
 * the gate forbids editing 0002_p. feat2 merges feat1, which is how the stack is kept current without
 * a force push, with the journal resolved to `resolved`. The repo is left on the feat2 tip, and
 * origin/feat1 names the tip of feat1, as the remote would.
 */
const stackedBranches = (resolved: readonly string[]): string => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  write(repo, "migrations/d1/0002_p.sql", "create table p (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p"));
  commitAll(repo, "feat1: add p");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  write(repo, "migrations/d1/0003_y.sql", "create table y (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y"));
  commitAll(repo, "feat2: add y");
  git(repo, "checkout", "--quiet", "feat1");
  write(repo, "migrations/d1/0003_x.sql", "create table x (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_x"));
  commitAll(repo, "feat1: review fix adds x");
  git(repo, "update-ref", "refs/remotes/origin/feat1", "feat1");
  git(repo, "checkout", "--quiet", "feat2");
  startMerge(repo, "--no-ff", "feat1");
  write(repo, journalFile, journal(...resolved));
  commitAll(repo, "feat2: merge feat1");
  return repo;
};

/**
 * Where PR 2 is judged and where its stack ends up. A PR into feat1 runs with origin/feat1 as the base,
 * on its merge ref and at the feat2 tip. After `gh stack merge --squash`, main holds a squash of each
 * PR, and a push to main runs with the default base.
 */
const stackPlaces: Record<
  string,
  { base?: string; land: (repo: string, resolved: readonly string[]) => void }
> = {
  "PR 2's merge ref": {
    base: "origin/feat1",
    land: (repo) => {
      git(repo, "checkout", "--quiet", "--detach", "feat1");
      git(repo, "merge", "--quiet", "--no-ff", "--message", "merge ref", "feat2");
    },
  },
  "the feat2 tip": { base: "origin/feat1", land: () => undefined },
  "main after both PRs are squashed onto it": {
    land: (repo, resolved) => {
      git(repo, "checkout", "--quiet", "main");
      git(repo, "merge", "--quiet", "--squash", "feat1");
      commitAll(repo, "feat1 (#1)");
      startMerge(repo, "--squash", "feat2");
      write(repo, journalFile, journal(...resolved));
      commitAll(repo, "feat2 (#2)");
    },
  },
};

/**
 * A stack of two PRs while main moves. feat1 adds 0002_p, and feat2 is cut from it. Then a third PR
 * lands 0002_z on main. feat1 merges main and resolves its journal to [a, b, z, p], main's entry
 * first, as the README says. feat2 merges feat1, with the journal resolved to `resolved`. feat2
 * adds 0003_y before the merge when `feat2AddsY` is set, and otherwise holds no migration of its
 * own. The repo is left on the feat2 tip, and origin/feat1 names the tip of feat1.
 */
const stackedAfterMainMoved = (feat2AddsY: boolean, resolved: readonly string[]): string => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  write(repo, "migrations/d1/0002_p.sql", "create table p (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p"));
  commitAll(repo, "feat1: add p");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  if (feat2AddsY) {
    write(repo, "migrations/d1/0003_y.sql", "create table y (id integer);");
    write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y"));
  } else {
    write(repo, "notes.txt", "no migration here");
  }
  commitAll(repo, "feat2: work");
  git(repo, "checkout", "--quiet", "main");
  write(repo, "migrations/d1/0002_z.sql", "create table z (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_z"));
  commitAll(repo, "main: add z");
  git(repo, "checkout", "--quiet", "feat1");
  startMerge(repo, "--no-ff", "main");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_z", "0002_p"));
  commitAll(repo, "feat1: merge main");
  git(repo, "update-ref", "refs/remotes/origin/feat1", "feat1");
  git(repo, "checkout", "--quiet", "feat2");
  startMerge(repo, "--no-ff", "feat1");
  write(repo, journalFile, journal(...resolved));
  commitAll(repo, "feat2: merge feat1");
  return repo;
};

describe("a stacked PR, whose base is another branch", () => {
  for (const [place, { base, land }] of Object.entries(stackPlaces)) {
    it(`passes [a, b, p, x, y] on ${place}`, () => {
      const resolved = ["0000_a", "0001_b", "0002_p", "0003_x", "0003_y"];
      const repo = stackedBranches(resolved);
      land(repo, resolved);
      const result = gate(repo, base);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("migration-gate: ok");
    });

    it(`refuses [a, b, p, y, x], which moves 0003_x, on ${place}`, () => {
      const resolved = ["0000_a", "0001_b", "0002_p", "0003_y", "0003_x"];
      const repo = stackedBranches(resolved);
      land(repo, resolved);
      const result = gate(repo, base);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("entry 3 (0003_x) moved to index 4");
    });

    it(`refuses [a, b, p, y], which drops 0003_x, on ${place}`, () => {
      const resolved = ["0000_a", "0001_b", "0002_p", "0003_y"];
      const repo = stackedBranches(resolved);
      land(repo, resolved);
      const result = gate(repo, base);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("entry 3 (0003_x) was changed");
    });
  }

  describe("after the base branch merged a migration that main gained", () => {
    // [a, b, z, p] keeps main's 0002_z in place, so it is the journal that main accepts once both
    // PRs are squashed onto it. Every journal that moves 0002_z is refused there, and so it must be
    // refused at the feat2 tip and on PR 2's merge ref, whatever feat1's merge did to 0002_p.
    const passing = [
      { feat2AddsY: false, resolved: ["0000_a", "0001_b", "0002_z", "0002_p"] },
      { feat2AddsY: true, resolved: ["0000_a", "0001_b", "0002_z", "0002_p", "0003_y"] },
    ];
    const refused = [
      { feat2AddsY: false, resolved: ["0000_a", "0001_b", "0002_p", "0002_z"], movedTo: 3 },
      {
        feat2AddsY: true,
        resolved: ["0000_a", "0001_b", "0002_p", "0002_z", "0003_y"],
        movedTo: 3,
      },
      {
        feat2AddsY: true,
        resolved: ["0000_a", "0001_b", "0002_p", "0003_y", "0002_z"],
        movedTo: 4,
      },
    ];
    for (const [place, { base, land }] of Object.entries(stackPlaces)) {
      for (const { feat2AddsY, resolved } of passing) {
        const letters = resolved.map((tag) => tag.slice("0000_".length)).join(", ");
        const own = feat2AddsY ? "0003_y in feat2" : "no migration in feat2";
        it(`passes [${letters}] with ${own}, on ${place}`, () => {
          const repo = stackedAfterMainMoved(feat2AddsY, resolved);
          land(repo, resolved);
          const result = gate(repo, base);
          expect(result.status).toBe(0);
          expect(result.stdout).toContain("migration-gate: ok");
        });
      }
      for (const { feat2AddsY, resolved, movedTo } of refused) {
        const letters = resolved.map((tag) => tag.slice("0000_".length)).join(", ");
        const own = feat2AddsY ? "0003_y in feat2" : "no migration in feat2";
        it(`refuses [${letters}] with ${own}, which moves main's 0002_z, on ${place}`, () => {
          const repo = stackedAfterMainMoved(feat2AddsY, resolved);
          land(repo, resolved);
          const result = gate(repo, base);
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain(`entry 2 (0002_z) moved to index ${movedTo}`);
        });
      }
    }
  });

  it("fails on a base that is not a commit", () => {
    const result = gate(
      stackedBranches(["0000_a", "0001_b", "0002_p", "0003_x", "0003_y"]),
      "nope",
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("base nope is not a commit");
  });
});

/**
 * A stack of three PRs: feat1 into main, feat2 into feat1, feat3 into feat2. feat1 adds 0002_p, feat2
 * is cut from it and adds 0003_y, and feat3 is cut from feat2 and adds 0004_w when `feat3AddsW` is
 * set. A review fix on feat1 then adds 0003_x. feat2 merges feat1 and resolves its journal to
 * [a, b, p, x, y], feat1's entry first, and feat3 merges feat2 with the journal resolved to
 * `resolved`. origin/feat2 names the tip of feat2, and the repo is left on the feat3 tip.
 */
const threeDeepStack = (feat3AddsW: boolean, resolved: readonly string[]): string => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  write(repo, "migrations/d1/0002_p.sql", "create table p (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p"));
  commitAll(repo, "feat1: add p");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  write(repo, "migrations/d1/0003_y.sql", "create table y (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y"));
  commitAll(repo, "feat2: add y");
  git(repo, "checkout", "--quiet", "-b", "feat3");
  if (feat3AddsW) {
    write(repo, "migrations/d1/0004_w.sql", "create table w (id integer);");
    write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y", "0004_w"));
  } else {
    write(repo, "notes.txt", "no migration here");
  }
  commitAll(repo, "feat3: work");
  git(repo, "checkout", "--quiet", "feat1");
  write(repo, "migrations/d1/0003_x.sql", "create table x (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_x"));
  commitAll(repo, "feat1: review fix adds x");
  git(repo, "checkout", "--quiet", "feat2");
  startMerge(repo, "--no-ff", "feat1");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_x", "0003_y"));
  commitAll(repo, "feat2: merge feat1");
  git(repo, "update-ref", "refs/remotes/origin/feat2", "feat2");
  git(repo, "checkout", "--quiet", "feat3");
  startMerge(repo, "--no-ff", "feat2");
  write(repo, journalFile, journal(...resolved));
  commitAll(repo, "feat3: merge feat2");
  return repo;
};

/** What the gate refuses, one entry per problem and with no sha, so two histories can be compared. */
const verdictOf = (repo: string, base?: string): string[] =>
  runGate(repo, "migrations/d1", base).map((problem) =>
    problem.kind === "journal"
      ? `entry ${problem.index} ${problem.tag} ${problem.change} ${problem.movedTo ?? ""}`.trim()
      : problem.kind,
  );

/** The verdict of main once the trees of `refs` are squashed onto it, in order, with nothing above main to judge by. */
const verdictOnMainAfterSquash = (repo: string, refs: readonly string[]): string[] => {
  git(repo, "checkout", "--quiet", "main");
  for (const ref of refs) {
    git(repo, "read-tree", "--reset", "-u", ref);
    commitAll(repo, `${ref} (squash)`);
  }
  return verdictOf(repo);
};

const stackTagOf = (letter: string): string =>
  ({ p: "0002_p", x: "0003_x", y: "0003_y", w: "0004_w" })[letter] ?? letter;

describe("a stack three deep, whose bottom branch gains a migration in review", () => {
  // Main reads the stack as three squash commits, feat1's journal first. So 0003_x, which feat1 holds,
  // owns index 3, and feat2's 0003_y comes after it. PR 3 must say what main says, on its merge ref
  // and at the feat3 tip, with feat2 as the base.
  const xMoved = "entry 3 0003_x moved 4";
  const yMoved = "entry 4 0003_y moved 3";
  const rows = [
    { feat3AddsW: true, resolved: ["p", "x", "y", "w"], refused: [] },
    { feat3AddsW: true, resolved: ["p", "y", "x", "w"], refused: [xMoved, yMoved] },
    { feat3AddsW: true, resolved: ["p", "x", "w", "y"], refused: ["entry 4 0003_y moved 5"] },
    { feat3AddsW: false, resolved: ["p", "x", "y"], refused: [] },
    { feat3AddsW: false, resolved: ["p", "y", "x"], refused: [xMoved, yMoved] },
  ];
  for (const { feat3AddsW, resolved: letters, refused } of rows) {
    const resolved = ["0000_a", "0001_b", ...letters.map((letter) => stackTagOf(letter))];
    const own = feat3AddsW ? "0004_w in feat3" : "no migration in feat3";
    it(`gives [${["a", "b", ...letters].join(", ")}] with ${own} the verdict main gives after the stack lands`, () => {
      const repo = threeDeepStack(feat3AddsW, resolved);
      const atTip = verdictOf(repo, "origin/feat2");
      git(repo, "checkout", "--quiet", "--detach", "feat2");
      git(repo, "merge", "--quiet", "--no-ff", "--message", "merge ref", "feat3");
      const atMergeRef = verdictOf(repo, "origin/feat2");
      const onMain = verdictOnMainAfterSquash(repo, ["feat1", "feat2", "feat3"]);
      expect(onMain).toEqual(refused);
      expect(atMergeRef).toEqual(onMain);
      expect(atTip).toEqual(onMain);
    });
  }
});

/**
 * Opens PR `n` as GitHub does, at refs/pull/<n>/merge: a merge of `head` into `into`. A merge that conflicts
 * takes the journal `resolved`, and with none it is not made, as CI does not run a PR it cannot merge. Returns
 * whether the merge ref was made, and leaves the repo detached on it.
 */
const openMergeRef = (
  repo: string,
  n: number,
  into: string,
  head: string,
  resolved?: string,
): boolean => {
  git(repo, "checkout", "--quiet", "--detach", into);
  startMerge(repo, "--no-ff", head);
  if (resolved !== undefined) {
    write(repo, journalFile, resolved);
  } else if (git(repo, "diff", "--name-only", "--diff-filter=U") !== "") {
    git(repo, "merge", "--abort");
    return false;
  }
  commitAll(repo, `merge ref of PR ${n}`);
  git(repo, "update-ref", `refs/pull/${n}/merge`, "HEAD");
  return true;
};

/**
 * A stack three deep whose middle branch is restacked after a review fix, in the two ways that put the
 * fix's commit on either side of a merge. feat1 adds 0002_p. feat2 makes a work commit and then adds
 * 0003_y, and feat3 is cut from it and adds 0004_w. A review fix on feat1 adds 0003_x. Then feat2 takes it:
 *
 * - pull: a second clone of feat2, still at the work commit, merges feat1 and then runs `git pull`, which
 *   merges origin/feat2. The new feat2 fast-forwards origin/feat2, and its last parent is feat2's own
 *   0003_y commit, not feat1's.
 * - inverted: feat2 is rebuilt as `git checkout feat1; git merge feat2`, so the first parent of the new
 *   feat2 is feat1's 0003_x commit.
 *
 * feat2's journal is [a, b, p, x, y] either way. feat3 either stays as it is, so PR 3's merge ref
 * resolves [a, b, p, x, y, w] (right), or merges feat2 and keeps its own side of the journal conflict,
 * [a, b, p, y, w] (ours). origin/feat1 and origin/feat2 name the tips that were pushed. Each PR's merge
 * ref is at refs/pull/<n>/merge, as GitHub has it, and the repo is left detached on PR 3's.
 */
const restackedStack = (shape: "pull" | "inverted", feat3: "right" | "ours"): string => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  write(repo, "migrations/d1/0002_p.sql", "create table p (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p"));
  commitAll(repo, "feat1: add p");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  write(repo, "notes.txt", "work");
  const work = commitAll(repo, "feat2: work");
  write(repo, "migrations/d1/0003_y.sql", "create table y (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y"));
  commitAll(repo, "feat2: add y");
  git(repo, "checkout", "--quiet", "-b", "feat3");
  write(repo, "migrations/d1/0004_w.sql", "create table w (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y", "0004_w"));
  commitAll(repo, "feat3: add w");
  git(repo, "checkout", "--quiet", "feat1");
  write(repo, "migrations/d1/0003_x.sql", "create table x (id integer);");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_x"));
  commitAll(repo, "feat1: review fix adds x");
  const resolvedFeat2 = journal("0000_a", "0001_b", "0002_p", "0003_x", "0003_y");
  if (shape === "pull") {
    const clone = join(newRepo(), "clone");
    git(repo, "clone", "--quiet", repo, clone);
    git(clone, "checkout", "--quiet", "-B", "feat2", work);
    git(clone, "merge", "--quiet", "--no-ff", "--message", "merge feat1", "origin/feat1");
    try {
      git(clone, "-c", "pull.rebase=false", "pull", "--quiet", "--no-edit", "origin", "feat2");
    } catch {
      // The journal conflicts, and the resolution is written next.
    }
    write(clone, journalFile, resolvedFeat2);
    commitAll(clone, "merge origin/feat2");
    git(clone, "push", "--quiet", "origin", "feat2");
  } else {
    git(repo, "checkout", "--quiet", "--detach", "feat1");
    startMerge(repo, "--no-ff", "feat2");
    write(repo, journalFile, resolvedFeat2);
    commitAll(repo, "merge feat2 into feat1");
    git(repo, "branch", "--force", "feat2", "HEAD");
  }
  git(repo, "update-ref", "refs/remotes/origin/feat1", "feat1");
  git(repo, "update-ref", "refs/remotes/origin/feat2", "feat2");
  if (feat3 === "ours") {
    git(repo, "checkout", "--quiet", "feat3");
    startMerge(repo, "--no-ff", "feat2");
    write(repo, journalFile, journal("0000_a", "0001_b", "0002_p", "0003_y", "0004_w"));
    commitAll(repo, "feat3: merge feat2, keeping feat3's journal");
  }
  openMergeRef(repo, 1, "main", "feat1");
  openMergeRef(repo, 2, "feat1", "feat2");
  openMergeRef(
    repo,
    3,
    "feat2",
    "feat3",
    feat3 === "right"
      ? journal("0000_a", "0001_b", "0002_p", "0003_x", "0003_y", "0004_w")
      : undefined,
  );
  return repo;
};

describe("a stack three deep whose middle branch is restacked, which puts the review fix on either side of a merge", () => {
  // Main reads the stack as three squash commits, the trees of the PRs' merge refs, feat1's journal first.
  // So 0003_x owns index 3. [a, b, p, x, y, w] keeps it there. [a, b, p, y, w] drops it, and 0003_y moves
  // off index 4. PR 3's merge ref must say what main says, whichever parent of feat2's tip is which.
  const rows = [
    { shape: "pull", feat3: "right", refused: [] },
    { shape: "pull", feat3: "ours", refused: ["entry 3 0003_x changed", "entry 4 0003_y moved 3"] },
    { shape: "inverted", feat3: "right", refused: [] },
    {
      shape: "inverted",
      feat3: "ours",
      refused: ["entry 3 0003_x changed", "entry 4 0003_y moved 3"],
    },
  ] as const;
  for (const { shape, feat3, refused } of rows) {
    it(`gives PR 3's merge ref, when feat2 was restacked by ${shape === "pull" ? "git pull" : "merging feat2 into feat1"} and feat3 resolves ${feat3}, the verdict main gives`, () => {
      const repo = restackedStack(shape, feat3);
      const atMergeRef = verdictOf(repo, "origin/feat2");
      const onMain = verdictOnMainAfterSquash(repo, [
        "refs/pull/1/merge",
        "refs/pull/2/merge",
        "refs/pull/3/merge",
      ]);
      expect(onMain).toEqual(refused);
      expect(atMergeRef).toEqual(onMain);
    });
  }
});

/**
 * The journal with one entry per line, as a migration tool writes it. Git merges two edits of different lines,
 * so branches that both insert entries merge as they do in a real repository, and not as one conflict.
 */
const journalLines = (...tags: string[]): string =>
  `${JSON.stringify(JSON.parse(journal(...tags)), null, 2)}\n`;

/** Adds a migration and the journal that lists `tags` in one commit, on the branch that is checked out. */
const addMigration = (
  repo: string,
  tag: string,
  tags: readonly string[],
  message: string,
): void => {
  write(repo, `migrations/d1/${tag}.sql`, `create table t${tag} (id integer);`);
  write(repo, journalFile, journalLines(...tags));
  commitAll(repo, message);
};

const publishBranches = (repo: string): void => {
  for (const branch of ["feat1", "feat2", "feat3"]) {
    git(repo, "update-ref", `refs/remotes/origin/${branch}`, branch);
  }
};

/**
 * What the gate says at each PR's merge ref of a stack three deep, with the base CI gives it, and then on main
 * once the PRs that can land are squashed onto it, bottom first. A PR whose merge ref was not made has no verdict.
 */
const judgeStack = (repo: string): { atMergeRefs: string[][]; onMain: string[] } => {
  const refs = [1, 2, 3].map((n) => `refs/pull/${n}/merge`);
  const made = refs.map((ref) => git(repo, "for-each-ref", ref) !== "");
  const atMergeRefs = refs.flatMap((ref, k) => {
    if (made[k] !== true) {
      return [];
    }
    git(repo, "checkout", "--quiet", "--detach", ref);
    return [verdictOf(repo, k === 0 ? undefined : `origin/feat${k}`)];
  });
  const landable = made.includes(false) ? refs.slice(0, made.indexOf(false)) : refs;
  return { atMergeRefs, onMain: verdictOnMainAfterSquash(repo, landable) };
};

const [tagA, tagB, m, p, y, z] = [
  "0000_a",
  "0001_b",
  "0002_m",
  "0002_p",
  "0003_y",
  "0004_z",
] as const;

/**
 * A stack three deep that takes a commit main gained while it was open, which is the round-8 finding. main
 * holds [a, b]. feat1 adds 0002_p, feat2 is cut from it and adds 0003_y, and feat3 is cut from feat2 and adds
 * 0004_z. Then main gains 0002_m, and feat1 merges it and resolves [a, b, m, p]. feat2 takes 0002_m from
 * feat1 in one of two ways, and resolves [a, b, m, p, y]:
 *
 * - merge: feat2 merges feat1.
 * - cherry: feat2 cherry-picks main's commit, so it holds neither feat1's tip nor main's commit, only a copy.
 *
 * feat3 then merges feat2 and either resolves [a, b, m, p, y, z] (right) or keeps its own side of the journal
 * conflict, [a, b, p, y, z], as `git checkout --ours` gives (ours). Each PR's merge ref is at
 * refs/pull/<n>/merge, with PR 1 into main, PR 2 into feat1 and PR 3 into feat2.
 */
const takenStack = (link: "merge" | "cherry", feat3: "right" | "ours"): string => {
  const repo = newRepo();
  write(repo, journalFile, journalLines(tagA, tagB));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  addMigration(repo, p, [tagA, tagB, p], "feat1: add p");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  addMigration(repo, y, [tagA, tagB, p, y], "feat2: add y");
  git(repo, "checkout", "--quiet", "-b", "feat3");
  addMigration(repo, z, [tagA, tagB, p, y, z], "feat3: add z");
  git(repo, "checkout", "--quiet", "main");
  addMigration(repo, m, [tagA, tagB, m], "main: add m");
  git(repo, "checkout", "--quiet", "feat1");
  startMerge(repo, "--no-ff", "main");
  write(repo, journalFile, journalLines(tagA, tagB, m, p));
  commitAll(repo, "feat1: merge main");
  git(repo, "checkout", "--quiet", "feat2");
  if (link === "merge") {
    startMerge(repo, "--no-ff", "feat1");
  } else {
    try {
      git(repo, "cherry-pick", "main");
    } catch {
      // The journal conflicts, and the resolution is written next.
    }
  }
  write(repo, journalFile, journalLines(tagA, tagB, m, p, y));
  commitAll(repo, link === "merge" ? "feat2: merge feat1" : "feat2: cherry-pick m");
  git(repo, "checkout", "--quiet", "feat3");
  startMerge(repo, "--no-ff", "feat2");
  write(
    repo,
    journalFile,
    feat3 === "right" ? journalLines(tagA, tagB, m, p, y, z) : journalLines(tagA, tagB, p, y, z),
  );
  commitAll(repo, "feat3: merge feat2");
  publishBranches(repo);
  openMergeRef(repo, 1, "main", "feat1");
  openMergeRef(repo, 2, "feat1", "feat2");
  openMergeRef(repo, 3, "feat2", "feat3");
  return repo;
};

describe("a stack three deep whose middle branch took main's commit, by merge or by cherry-pick", () => {
  // PR 1 and PR 2 are green in all four stacks. main reads the stack as three squash commits, so it keeps
  // 0002_m at index 2 and refuses a PR 3 that drops it. The gate gives PR 3's merge ref that verdict, apart
  // from the cherry-pick that feat3 resolves right. There the gate refuses what main takes, as it did before.
  const mOwnsTwo = ["entry 2 0002_m changed", "entry 3 0002_p moved 2", "entry 4 0003_y moved 3"];
  const rows = [
    { link: "merge", feat3: "right", pr3: [], onMain: [] },
    { link: "merge", feat3: "ours", pr3: mOwnsTwo, onMain: mOwnsTwo },
    {
      link: "cherry",
      feat3: "right",
      pr3: ["entry 2 0002_p moved 3", "entry 3 0003_y moved 4", "entry 4 0004_z moved 5"],
      onMain: [],
    },
    { link: "cherry", feat3: "ours", pr3: ["base-journal"], onMain: mOwnsTwo },
  ] as const;
  for (const { link, feat3, pr3, onMain } of rows) {
    it(`gives PR 3, when feat2 took 0002_m by ${link} and feat3 resolves ${feat3}, ${pr3.length === 0 ? "a pass" : "a refusal"}, and main gives ${onMain.length === 0 ? "a pass" : "a refusal"}`, () => {
      const verdicts = judgeStack(takenStack(link, feat3));
      expect(verdicts.atMergeRefs).toEqual([[], [], pr3]);
      expect(verdicts.onMain).toEqual(onMain);
    });
  }

  it("names feat2's tip, the entries it does not keep and both causes, when PR 3 is refused for it", () => {
    const repo = takenStack("cherry", "ours");
    const feat2Tip = git(repo, "rev-parse", "origin/feat2").trim();
    git(repo, "checkout", "--quiet", "--detach", "refs/pull/3/merge");
    const result = cli(repo, "--base", "origin/feat2");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("FAIL (1 refused)");
    expect(result.stderr).toContain(`in the branch at ${short(feat2Tip)}`);
    expect(result.stderr).toContain("does not keep entry 2 (0002_p), entry 3 (0003_y)");
    expect(result.stderr).toContain(
      "that branch's own pull request refuses it, so fix that pull request first",
    );
    expect(result.stderr).toContain(
      "took commits by cherry-pick, so merge the branch they came from into it",
    );
    expect(result.stderr).not.toMatch(/rebase/iu);
  });
});

/**
 * A stack three deep that is restacked by rebase, so every branch is rebuilt on its new base and no ref is left
 * at an old tip. feat1 adds 0002_p, feat2 adds 0003_y and feat3 adds 0004_z. Then, as `mode` says:
 *
 * - onto-lower: main gains 0002_m, feat1 is rebased onto main, feat2 onto feat1 and feat3 onto feat2.
 * - onto-main: main gains 0002_m, feat1 is rebased onto main, feat2 onto main, which replays 0002_p, and feat3
 *   onto feat2. PR 2's merge ref conflicts, so CI does not run it.
 * - fix: feat1 gains a review fix, 0003_x, and feat2 is rebased onto feat1 and feat3 onto feat2.
 */
const rebasedStack = (mode: "onto-lower" | "onto-main" | "fix"): string => {
  const repo = newRepo();
  write(repo, journalFile, journalLines(tagA, tagB));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  addMigration(repo, p, [tagA, tagB, p], "feat1: add p");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  addMigration(repo, y, [tagA, tagB, p, y], "feat2: add y");
  git(repo, "checkout", "--quiet", "-b", "feat3");
  addMigration(repo, z, [tagA, tagB, p, y, z], "feat3: add z");
  if (mode === "fix") {
    git(repo, "checkout", "--quiet", "feat1");
    addMigration(repo, "0003_x", [tagA, tagB, p, "0003_x"], "feat1: review fix adds x");
    git(repo, "checkout", "--quiet", "-B", "feat2", "feat1");
    addMigration(repo, y, [tagA, tagB, p, "0003_x", y], "feat2: add y (rebased)");
    git(repo, "checkout", "--quiet", "-B", "feat3", "feat2");
    addMigration(repo, z, [tagA, tagB, p, "0003_x", y, z], "feat3: add z (rebased)");
  } else {
    git(repo, "checkout", "--quiet", "main");
    addMigration(repo, m, [tagA, tagB, m], "main: add m");
    git(repo, "checkout", "--quiet", "-B", "feat1", "main");
    addMigration(repo, p, [tagA, tagB, m, p], "feat1: add p (rebased)");
    if (mode === "onto-lower") {
      git(repo, "checkout", "--quiet", "-B", "feat2", "feat1");
    } else {
      git(repo, "checkout", "--quiet", "-B", "feat2", "main");
      addMigration(repo, p, [tagA, tagB, m, p], "feat1: add p (replayed in feat2)");
    }
    addMigration(repo, y, [tagA, tagB, m, p, y], "feat2: add y (rebased)");
    git(repo, "checkout", "--quiet", "-B", "feat3", "feat2");
    addMigration(repo, z, [tagA, tagB, m, p, y, z], "feat3: add z (rebased)");
  }
  publishBranches(repo);
  openMergeRef(repo, 1, "main", "feat1");
  openMergeRef(repo, 2, "feat1", "feat2");
  openMergeRef(repo, 3, "feat2", "feat3");
  return repo;
};

/**
 * A stack three deep whose bottom branch has no migration and lags main, while the branch above it takes main
 * from main itself. main holds [a, b, m]. feat1 makes a work commit, feat2 is cut from it and adds 0003_y, and
 * main gains 0003_n. feat2 merges main, resolving [a, b, m, n, y], and feat3 is cut from it and adds 0005_z.
 */
const laggingStack = (): string => {
  const repo = newRepo();
  write(repo, journalFile, journalLines(tagA, tagB, m));
  commitAll(repo, "base");
  git(repo, "checkout", "--quiet", "-b", "feat1");
  write(repo, "notes.txt", "work");
  commitAll(repo, "feat1: work");
  git(repo, "checkout", "--quiet", "-b", "feat2");
  addMigration(repo, y, [tagA, tagB, m, y], "feat2: add y");
  git(repo, "checkout", "--quiet", "main");
  addMigration(repo, "0003_n", [tagA, tagB, m, "0003_n"], "main: add n");
  git(repo, "checkout", "--quiet", "feat2");
  startMerge(repo, "--no-ff", "main");
  write(repo, journalFile, journalLines(tagA, tagB, m, "0003_n", y));
  commitAll(repo, "feat2: merge main");
  git(repo, "checkout", "--quiet", "-b", "feat3");
  addMigration(repo, "0005_z", [tagA, tagB, m, "0003_n", y, "0005_z"], "feat3: add z");
  publishBranches(repo);
  openMergeRef(repo, 1, "main", "feat1");
  openMergeRef(repo, 2, "feat1", "feat2");
  openMergeRef(repo, 3, "feat2", "feat3");
  return repo;
};

describe("a stack three deep that is kept right, which the check on the branches below must not refuse", () => {
  const stacks = [
    { name: "rebased onto the lower branch", build: () => rebasedStack("onto-lower"), made: 3 },
    {
      name: "rebased onto main, so PR 2 does not merge",
      build: () => rebasedStack("onto-main"),
      made: 2,
    },
    { name: "rebased after a review fix", build: () => rebasedStack("fix"), made: 3 },
    { name: "with a lower branch that lags main", build: laggingStack, made: 3 },
  ];
  for (const { name, build, made } of stacks) {
    it(`passes every merge ref CI runs, and main after they land, in a stack ${name}`, () => {
      const verdicts = judgeStack(build());
      expect(verdicts.atMergeRefs).toEqual(Array.from({ length: made }, () => []));
      expect(verdicts.onMain).toEqual([]);
    });
  }
});

/**
 * lower adds 0002_x, and base adds 0002_y and merges lower. feat is cut from base and adds nothing.
 * Main squashes lower, then base, then feat, so lower's entry owns index 2 and base's comes after it.
 * The gate reads the lower line of base's merge first, though it is not base's first parent.
 */
const repoWithBaseMergedLower = (resolved: readonly string[]): string => {
  const repo = newRepo();
  write(repo, journalFile, journal("0000_a", "0001_b"));
  commitAll(repo, "base commit");
  git(repo, "checkout", "--quiet", "-b", "lower");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_x"));
  commitAll(repo, "lower: add x");
  git(repo, "checkout", "--quiet", "-b", "base", "main");
  write(repo, journalFile, journal("0000_a", "0001_b", "0002_y"));
  commitAll(repo, "base: add y");
  startMerge(repo, "--no-ff", "lower");
  write(repo, journalFile, journal(...resolved));
  commitAll(repo, "base: merge lower");
  git(repo, "update-ref", "refs/remotes/origin/base", "base");
  git(repo, "checkout", "--quiet", "-b", "feat");
  write(repo, "notes.txt", "no migration here");
  commitAll(repo, "feat: work");
  return repo;
};

describe("the order a base branch is read in", () => {
  it("passes [a, b, x, y], which keeps lower's entry at its index", () => {
    const repo = repoWithBaseMergedLower(["0000_a", "0001_b", "0002_x", "0002_y"]);
    const atTip = verdictOf(repo, "origin/base");
    expect(atTip).toEqual([]);
    expect(verdictOnMainAfterSquash(repo, ["lower", "base", "feat"])).toEqual(atTip);
  });

  it("refuses [a, b, y, x], which moves lower's entry, naming 0002_x", () => {
    const repo = repoWithBaseMergedLower(["0000_a", "0001_b", "0002_y", "0002_x"]);
    const atTip = verdictOf(repo, "origin/base");
    expect(atTip).toEqual(["entry 2 0002_x moved 3"]);
    expect(verdictOnMainAfterSquash(repo, ["lower", "base", "feat"])).toEqual(atTip);
  });
});

const history = (overrides: Partial<History>): History => ({
  files: [],
  journalPath: "migrations/d1/meta/_journal.json",
  journalVersions: [],
  currentJournal: [],
  baseBranch: undefined,
  ...overrides,
});

describe("the decision", () => {
  it("passes with nothing committed", () => {
    expect(evaluate(history({}))).toEqual([]);
  });

  it("refuses a file whose current content differs from its added content", () => {
    const problems = evaluate(
      history({
        files: [
          { path: "migrations/d1/0000_a.sql", sha: "abc1234def", added: "one", current: "two" },
        ],
      }),
    );
    expect(problems).toEqual([
      { kind: "file", path: "migrations/d1/0000_a.sql", sha: "abc1234def", now: "edited" },
    ]);
  });

  it("passes when every index equals the first commit that held it, however the versions between differ", () => {
    const [a, b, c] = [{ tag: "a" }, { tag: "b" }, { tag: "c" }];
    const editedC = { tag: "c", when: 2 };
    expect(
      evaluate(
        history({
          journalVersions: [
            { sha: "1111111", entries: [a, b] },
            { sha: "2222222", entries: [a, b, c] },
            { sha: "3333333", entries: [a, b, editedC] },
          ],
          currentJournal: [a, b, c],
        }),
      ),
    ).toEqual([]);
  });

  it("passes the last accepted journal plus appended entries after a refused insert", () => {
    const [a, b, c, d, x] = [{ tag: "a" }, { tag: "b" }, { tag: "c" }, { tag: "d" }, { tag: "x" }];
    expect(
      evaluate(
        history({
          journalVersions: [
            { sha: "1111111", entries: [a, b, c, d] },
            { sha: "2222222", entries: [a, b, x, c, d] },
          ],
          currentJournal: [a, b, c, d, x],
        }),
      ),
    ).toEqual([]);
  });

  it("holds nothing from a commit that was refused, not even the entries it appended", () => {
    const [a, b, c] = [{ tag: "a" }, { tag: "b" }, { tag: "c" }];
    expect(
      evaluate(
        history({
          journalVersions: [
            { sha: "1111111", entries: [a, b] },
            { sha: "2222222", entries: [a, { tag: "b", when: 9 }, c] },
          ],
          currentJournal: [a, b],
        }),
      ),
    ).toEqual([]);
  });

  it("names the accepted commit that set an index, not a refused one that held it first", () => {
    const [a, b, c] = [{ tag: "a" }, { tag: "b" }, { tag: "c" }];
    expect(
      evaluate(
        history({
          journalVersions: [
            { sha: "1111111", entries: [a, b] },
            { sha: "2222222", entries: [a, { tag: "x" }, c] },
            { sha: "3333333", entries: [a, b, c] },
          ],
          currentJournal: [a, b],
        }),
      ),
    ).toEqual([
      {
        kind: "journal",
        path: "migrations/d1/meta/_journal.json",
        sha: "3333333",
        index: 2,
        tag: "c",
        change: "lost",
        movedTo: undefined,
      },
    ]);
  });

  it("names the first commit that held a lost or changed index", () => {
    const [a, b, c] = [{ tag: "a" }, { tag: "b" }, { tag: "c" }];
    expect(
      evaluate(
        history({
          journalVersions: [
            { sha: "1111111", entries: [a, b] },
            { sha: "2222222", entries: [a, b, c] },
          ],
          currentJournal: [a, { tag: "b", when: 9 }],
        }),
      ),
    ).toEqual([
      {
        kind: "journal",
        path: "migrations/d1/meta/_journal.json",
        sha: "1111111",
        index: 1,
        tag: "b",
        change: "changed",
        movedTo: undefined,
      },
      {
        kind: "journal",
        path: "migrations/d1/meta/_journal.json",
        sha: "2222222",
        index: 2,
        tag: "c",
        change: "lost",
        movedTo: undefined,
      },
    ]);
  });

  it("reports one problem for a lost entry seen in many committed versions", () => {
    const entries = [{ tag: "a" }, { tag: "b" }];
    const problems = evaluate(
      history({
        journalVersions: [
          { sha: "1111111", entries },
          { sha: "2222222", entries },
        ],
        currentJournal: [{ tag: "a" }],
      }),
    );
    expect(problems).toHaveLength(1);
  });
});
