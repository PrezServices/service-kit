import { rmSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { runGate } from "../src/gates/migration-gate.ts";
import { commitAll, createRepo, git, removeRepo, startMerge, write } from "./support/git-repo.ts";

const guardedFiles = [
  "migrations/d1/0000_a.sql",
  "migrations/d1/0001_b.sql",
  "migrations/d1/meta/0000_snapshot.json",
];
const unguardedFiles = [
  "migrations/d1/README.md",
  "migrations/d1/meta/notes.json",
  "migrations/d1/archive/0003_d.sql",
];
const journalPath = "migrations/d1/meta/_journal.json";
const contents = ["alpha", "alpha\n", "beta"];

type JournalChange = "append" | "insert" | "drop" | "swap" | "edit" | "delete" | "restore";

type Op =
  | { readonly op: "write"; readonly file: string; readonly content: string }
  | { readonly op: "revert"; readonly file: string }
  | { readonly op: "delete"; readonly file: string }
  | { readonly op: "journal"; readonly change: JournalChange };

interface Entry {
  readonly idx: number;
  readonly when: number;
  readonly tag: string;
}

const journalChange: fc.Arbitrary<JournalChange> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<JournalChange>("append") },
  { weight: 2, arbitrary: fc.constant<JournalChange>("insert") },
  { weight: 2, arbitrary: fc.constant<JournalChange>("drop") },
  { weight: 1, arbitrary: fc.constant<JournalChange>("swap") },
  { weight: 1, arbitrary: fc.constant<JournalChange>("edit") },
  { weight: 1, arbitrary: fc.constant<JournalChange>("delete") },
  { weight: 2, arbitrary: fc.constant<JournalChange>("restore") },
);

const opArbitrary: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("write" as const),
      file: fc.constantFrom(...guardedFiles, ...unguardedFiles),
      content: fc.constantFrom(...contents),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("revert" as const),
      file: fc.constantFrom(...guardedFiles),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("delete" as const),
      file: fc.constantFrom(...guardedFiles, ...unguardedFiles),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant("journal" as const), change: journalChange }),
  },
);

interface History {
  readonly commits: readonly (readonly Op[])[];
  readonly uncommitted: readonly Op[];
}

const journalOp = (change: JournalChange): Op => ({ op: "journal", change });

const randomHistory: fc.Arbitrary<History> = fc.record({
  commits: fc.array(fc.array(opArbitrary, { maxLength: 4 }), { minLength: 1, maxLength: 6 }),
  uncommitted: fc.array(opArbitrary, { maxLength: 3 }),
});

/**
 * Journal entries are committed, damaged in later commits, and put back byte for byte, with only
 * appends afterwards. Each damaging commit starts from the first journal again, so none of them can
 * keep every entry in place and then add one, as an insert followed by a swap would. Every damaging
 * commit is refused and so sets nothing, which leaves the first journal as the baseline, so the gate
 * must pass. Damage that chains across commits is left to the random histories and the oracle.
 */
const restoredHistory: fc.Arbitrary<History> = fc
  .record({
    entries: fc.integer({ min: 1, max: 3 }),
    damage: fc.array(fc.constantFrom<JournalChange>("edit", "insert", "drop", "swap", "delete"), {
      minLength: 1,
      maxLength: 3,
    }),
    restoreCommitted: fc.boolean(),
    appendsAfter: fc.integer({ min: 0, max: 2 }),
  })
  .map(({ entries, damage, restoreCommitted, appendsAfter }) => {
    const appends = (count: number): Op[] =>
      Array.from({ length: count }, () => journalOp("append"));
    const restore = [journalOp("restore"), ...appends(appendsAfter)];
    return {
      commits: [
        appends(entries),
        ...damage.map((change) => [journalOp("restore"), journalOp(change)]),
        ...(restoreCommitted ? [restore] : []),
      ],
      uncommitted: restoreCommitted ? [] : restore,
    };
  });

const byPath = (a: string, b: string): number => a.localeCompare(b);

/** The journal after one change. `firstCommitted` is the first committed journal, which a restore puts back. */
const changedJournal = (
  journal: readonly Entry[] | undefined,
  change: JournalChange,
  counter: number,
  firstCommitted: readonly Entry[] | undefined,
): readonly Entry[] | undefined => {
  if (change === "delete") {
    return undefined;
  }
  if (change === "restore") {
    return firstCommitted ?? journal;
  }
  if (change === "append" || change === "insert") {
    const entries = journal ?? [];
    const when = (change === "append" ? 1000 : 3000) + counter;
    const added = { idx: entries.length, when, tag: `t${counter}` };
    const at = change === "append" ? entries.length : Math.floor(entries.length / 2);
    return [...entries.slice(0, at), added, ...entries.slice(at)];
  }
  if (journal === undefined) {
    return undefined;
  }
  const [first, second, ...rest] = journal;
  if (change === "drop") {
    return journal.slice(0, -1);
  }
  if (change === "swap" && first !== undefined && second !== undefined) {
    return [second, first, ...rest];
  }
  if (change === "edit" && first !== undefined) {
    return [{ ...first, when: 5000 + counter }, ...(second === undefined ? [] : [second]), ...rest];
  }
  return journal;
};

const putJournal = (repo: string, journal: readonly Entry[] | undefined): void => {
  if (journal === undefined) {
    rmSync(join(repo, journalPath), { force: true });
  } else {
    write(
      repo,
      journalPath,
      JSON.stringify({ version: "7", dialect: "sqlite", entries: journal }, null, 2),
    );
  }
};

/**
 * Written from the requirement, not from the gate: the journal only grows, so it is refused unless
 * it keeps every entry of the last accepted journal, in place. The journals are the committed
 * ones in the order of trust, the trunk's before the branch's. The first is accepted. A later one
 * is accepted when it keeps every entry of the last accepted one, and a refused one is skipped. A
 * missing current entry differs, and so does a deleted journal.
 */
const journalRefused = (
  committed: readonly (readonly Entry[])[],
  current: readonly Entry[] | undefined,
): boolean => {
  const keeps = (accepted: readonly Entry[], candidate: readonly Entry[]): boolean =>
    accepted.every((entry, index) => JSON.stringify(entry) === JSON.stringify(candidate[index]));
  let accepted: readonly Entry[] = [];
  for (const journal of committed) {
    if (keeps(accepted, journal)) {
      accepted = journal;
    }
  }
  return !keeps(accepted, current ?? []);
};

/** The oracle. It tracks the repo on its own, so the expected verdict never comes from git. */
const createModel = (repo: string) => {
  const files = new Map<string, string>();
  const firstAdded = new Map<string, { content: string; sha: string }>();
  const committedJournals: (readonly Entry[])[] = [];
  let journal: readonly Entry[] | undefined;
  let counter = 0;

  const changeJournal = (change: JournalChange): void => {
    counter += 1;
    journal = changedJournal(journal, change, counter, committedJournals[0]);
    putJournal(repo, journal);
  };

  return {
    firstAdded,
    apply(operation: Op): void {
      if (operation.op === "write") {
        files.set(operation.file, operation.content);
        write(repo, operation.file, operation.content);
      } else if (operation.op === "revert") {
        const added = firstAdded.get(operation.file);
        if (added !== undefined) {
          files.set(operation.file, added.content);
          write(repo, operation.file, added.content);
        }
      } else if (operation.op === "delete") {
        files.delete(operation.file);
        rmSync(join(repo, operation.file), { force: true });
      } else {
        changeJournal(operation.change);
      }
    },
    commit(message: string): void {
      const sha = commitAll(repo, message);
      for (const [path, content] of files) {
        if (!firstAdded.has(path)) {
          firstAdded.set(path, { content, sha });
        }
      }
      if (journal !== undefined) {
        committedJournals.push(journal);
      }
    },
    expectedRefusedFiles(): string[] {
      return [...firstAdded]
        .filter(([path, added]) => guardedFiles.includes(path) && files.get(path) !== added.content)
        .map(([path]) => path)
        .toSorted(byPath);
    },
    journalIsRefused(): boolean {
      return journalRefused(committedJournals, journal);
    },
  };
};

/** Replays one history in a real repo, runs the gate, and checks its verdict against the model. */
const replay = ({ commits, uncommitted }: History) => {
  const repo = createRepo();
  try {
    const model = createModel(repo);
    for (const [index, operations] of commits.entries()) {
      for (const operation of operations) {
        model.apply(operation);
      }
      model.commit(`commit ${index}`);
    }
    for (const operation of uncommitted) {
      model.apply(operation);
    }

    const problems = runGate(repo);

    const files = problems.filter((problem) => problem.kind === "file");
    expect(files.map((problem) => problem.path).toSorted(byPath)).toEqual(
      model.expectedRefusedFiles(),
    );
    for (const problem of files) {
      expect(problem.sha).toBe(model.firstAdded.get(problem.path)?.sha);
    }
    expect(problems.some((problem) => problem.kind === "journal")).toBe(model.journalIsRefused());
    expect(problems.every((problem) => problem.kind === "file" || problem.kind === "journal")).toBe(
      true,
    );
    return problems;
  } finally {
    removeRepo(repo);
  }
};

type Resolution = "main then branch" | "branch then main" | "branch only" | "main only";
type Landing = "tip" | "merge ref" | "merge commit" | "squash";

/**
 * Two lines of journal commits from one fork: the branch's and main's, which main deployed. The
 * branch merges main with the journal resolved one of four ways. Then the gate runs at the branch
 * tip, on the merge ref that CI builds for the PR, and on main after each way to land the branch.
 */
interface MergeHistory {
  readonly base: readonly (readonly JournalChange[])[];
  readonly branch: readonly (readonly JournalChange[])[];
  readonly main: readonly (readonly JournalChange[])[];
  readonly resolution: Resolution;
  readonly landing: Landing;
  readonly uncommitted: readonly JournalChange[];
}

const commitChanges = fc.array(journalChange, { maxLength: 2 });

const mergeHistory: fc.Arbitrary<MergeHistory> = fc.record({
  base: fc.array(commitChanges, { maxLength: 2 }),
  branch: fc.array(commitChanges, { minLength: 1, maxLength: 3 }),
  main: fc.array(commitChanges, { minLength: 1, maxLength: 3 }),
  resolution: fc.constantFrom<Resolution>(
    "main then branch",
    "branch then main",
    "branch only",
    "main only",
  ),
  landing: fc.constantFrom<Landing>("tip", "merge ref", "merge commit", "squash"),
  uncommitted: fc.array(journalChange, { maxLength: 1 }),
});

/** The journal a developer leaves after the merge: both sides' new entries in either order, or one side's journal as it is. */
const resolved = (
  resolution: Resolution,
  fork: readonly Entry[],
  main: readonly Entry[],
  branch: readonly Entry[],
): readonly Entry[] => {
  if (resolution === "main then branch") {
    return [...main, ...branch.slice(fork.length)];
  }
  if (resolution === "branch then main") {
    return [...fork, ...branch.slice(fork.length), ...main.slice(fork.length)];
  }
  return resolution === "branch only" ? branch : main;
};

/** Builds the history with real `git merge`, runs the gate where `landing` says, and checks it against the oracle. */
const replayMerge = ({ base, branch, main, resolution, landing, uncommitted }: MergeHistory) => {
  const repo = createRepo();
  try {
    let counter = 0;
    let firstCommitted: readonly Entry[] | undefined;
    interface Line {
      journal: readonly Entry[] | undefined;
      readonly committed: (readonly Entry[])[];
    }
    const commit = (line: Line, changes: readonly JournalChange[], message: string): void => {
      for (const change of changes) {
        counter += 1;
        line.journal = changedJournal(line.journal, change, counter, firstCommitted);
        putJournal(repo, line.journal);
      }
      commitAll(repo, message);
      if (line.journal !== undefined) {
        line.committed.push(line.journal);
      }
    };

    const trunk: Line = { journal: undefined, committed: [] };
    commit(trunk, ["append", "append"], "root");
    firstCommitted = trunk.committed[0];
    for (const [index, changes] of base.entries()) {
      commit(trunk, changes, `base ${index}`);
    }
    const fork = trunk.journal ?? [];

    git(repo, "checkout", "--quiet", "-b", "feat");
    const feature: Line = { journal: trunk.journal, committed: [] };
    for (const [index, changes] of branch.entries()) {
      commit(feature, changes, `feat ${index}`);
    }
    git(repo, "checkout", "--quiet", "main");
    for (const [index, changes] of main.entries()) {
      commit(trunk, changes, `main ${index}`);
    }
    git(repo, "checkout", "--quiet", "feat");
    startMerge(repo, "--no-ff", "main");
    const merged = resolved(resolution, fork, trunk.journal ?? [], feature.journal ?? []);
    feature.journal = merged;
    putJournal(repo, merged);
    commitAll(repo, "merge main into feat");
    feature.committed.push(merged);

    // The trunk is main's history, and the merge into feat is the branch's last commit. A landing
    // is one more trunk commit that holds the resolution, and the branch's commits are not seen.
    let trusted = [...trunk.committed, ...feature.committed];
    if (landing === "merge ref") {
      git(repo, "checkout", "--quiet", "--detach", "main");
      git(repo, "merge", "--quiet", "--no-ff", "--message", "merge ref", "feat");
    } else if (landing === "merge commit") {
      git(repo, "checkout", "--quiet", "main");
      git(repo, "merge", "--quiet", "--no-ff", "--message", "land", "feat");
      trusted = [...trunk.committed, merged];
    } else if (landing === "squash") {
      git(repo, "checkout", "--quiet", "main");
      git(repo, "merge", "--quiet", "--squash", "feat");
      commitAll(repo, "squash");
      trusted = [...trunk.committed, merged];
    }
    for (const change of uncommitted) {
      counter += 1;
      feature.journal = changedJournal(feature.journal, change, counter, firstCommitted);
      putJournal(repo, feature.journal);
    }

    const problems = runGate(repo);
    expect(problems.every((problem) => problem.kind === "journal")).toBe(true);
    expect(problems.length > 0).toBe(journalRefused(trusted, feature.journal));
    return problems;
  } finally {
    removeRepo(repo);
  }
};

const randomRuns = 80;
const restoredRuns = 40;
const mergeRuns = 30;
const verdictFloor = randomRuns / 20;
// Each run builds a repo and spawns git dozens of times, so a run costs CPU and the three tests took
// 51, 42 and 69 s at a load of 24 on 10 cores. A limit of 300 s is 4 to 7 times that.
const propertyTimeout = 300_000;

describe("the migration gate against a model of the repo", () => {
  it("refuses exactly when a committed migration changed", { timeout: propertyTimeout }, () => {
    let refused = 0;
    let passed = 0;
    fc.assert(
      fc.property(randomHistory, (history) => {
        if (replay(history).length > 0) {
          refused += 1;
        } else {
          passed += 1;
        }
      }),
      {
        numRuns: randomRuns,
        examples: [
          [
            {
              commits: [
                [{ op: "write", file: "migrations/d1/0000_a.sql", content: "alpha" }],
                [{ op: "delete", file: "migrations/d1/0000_a.sql" }],
                [{ op: "write", file: "migrations/d1/0000_a.sql", content: "beta" }],
              ],
              uncommitted: [],
            },
          ],
          [
            {
              commits: [[{ op: "write", file: "migrations/d1/0000_a.sql", content: "alpha" }]],
              uncommitted: [{ op: "write", file: "migrations/d1/0000_a.sql", content: "alpha\n" }],
            },
          ],
          [
            {
              commits: [
                [journalOp("append"), journalOp("append")],
                [journalOp("append")],
                [journalOp("restore")],
              ],
              uncommitted: [],
            },
          ],
          [
            {
              commits: [
                [journalOp("append"), journalOp("append"), journalOp("append")],
                [journalOp("insert")],
              ],
              uncommitted: [],
            },
          ],
          [
            // An insert that a swap turns into a plain append counts, so restoring the first journal
            // afterwards loses an entry that a counted commit held.
            {
              commits: [
                [journalOp("append")],
                [journalOp("insert")],
                [journalOp("swap")],
                [journalOp("edit")],
              ],
              uncommitted: [journalOp("restore")],
            },
          ],
        ],
      },
    );
    // Both verdicts must be reached, or the property would pass for a gate that always says one thing.
    // Only random histories are counted, because a restored history never refuses. A healthy
    // generator refuses about a third of them, so a floor of 5% of the runs is missed by less than
    // 1 run in 10^7, while a generator or a gate stuck on one verdict still fails.
    expect(refused).toBeGreaterThan(verdictFloor);
    expect(passed).toBeGreaterThan(verdictFloor);
  });

  it("passes a journal that was damaged and then put back", { timeout: propertyTimeout }, () => {
    fc.assert(
      fc.property(restoredHistory, (history) => {
        expect(replay(history)).toEqual([]);
      }),
      {
        numRuns: restoredRuns,
        examples: [
          [
            {
              commits: [
                [journalOp("append"), journalOp("append"), journalOp("append")],
                [journalOp("edit")],
                [journalOp("restore")],
              ],
              uncommitted: [],
            },
          ],
          [
            {
              commits: [
                [journalOp("append"), journalOp("append"), journalOp("append")],
                [journalOp("insert")],
                [journalOp("restore"), journalOp("append")],
              ],
              uncommitted: [],
            },
          ],
        ],
      },
    );
  });

  it("holds main's journal entries in place across a merge, wherever the branch lands", {
    timeout: propertyTimeout,
  }, () => {
    // The generator is not vacuous: the case that failed review passes when resolved as main's
    // entry first and is refused when it moves. `tests/migration-gate.test.ts` states every landing.
    const bothAppend: Omit<MergeHistory, "resolution"> = {
      base: [],
      branch: [["append"]],
      main: [["append"]],
      landing: "merge ref",
      uncommitted: [],
    };
    expect(replayMerge({ ...bothAppend, resolution: "main then branch" })).toEqual([]);
    expect(replayMerge({ ...bothAppend, resolution: "branch then main" })).toHaveLength(1);
    fc.assert(
      fc.property(mergeHistory, (history) => {
        replayMerge(history);
      }),
      { numRuns: mergeRuns },
    );
  });
});
