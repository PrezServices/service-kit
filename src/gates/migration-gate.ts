import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

export const usage = `usage: service-kit migration-gate [--dir <path>] [--base <ref>]

Refuses a migration change that git history already holds. It works from the service's folder, which
is the repo root, or a package folder in a monorepo. It reads full history, so a shallow clone fails. CI checks out with
fetch-depth: 0.

Commits are read in layers, oldest first. The first layer is the first-parent history of the trunk up
to the commit where HEAD left it. A merge into the trunk is one commit, which holds what it merged.
Then come the branches of a stack, lowest first, and last what only HEAD holds. A branch of the stack
is a local or remote-tracking branch whose tip the base branch holds and the trunk does not, and the
base branch itself is the last of them. Each layer holds what its tip holds beyond the layers before
it, and whichever layer comes first owns what it holds. So what the trunk committed is never
overruled by a branch that was cut before it, merging the trunk into a branch cannot move it, and a
stacked branch is judged as main will judge it after the stack lands: squashing a stack onto the
trunk replays the branch tips lowest first, and so does the gate. Between branches that hold one
another, which parent of a merge is which decides nothing. Inside a layer a commit comes after its
parents, and a merge reads the line it brought in before the line it was merged into.

The gate finds the branches of a stack by their tips, so it reads what git records and no more:
  - A fix cherry-picked into the branch above leaves no tip below it, so HEAD's layers cannot show that
    the branch below it lost or moved an entry. When HEAD's own check is clean, the gate reads the
    branch HEAD is stacked on in that branch's own layers, and refuses HEAD when that branch's journal
    does not keep what its own history put there, which is how the trunk reads the stack once it lands.
    A branch that took the fix by cherry-pick and then resolved its journal right is still refused
    where the trunk accepts it. Only the branch directly below HEAD is read, so a pull request above
    one that the gate refuses can still pass what the trunk refuses.
  - A lower branch that moved after a merge made the other way round has no ref at its old tip.
  - A branch outside the stack that sits inside the base branch's history is read as a layer, and so
    is a local branch that lags behind its remote-tracking branch, which CI does not see.
  - A branch's own commits stay strict, so a journal that one commit lengthened and a later one cut
    or reordered is refused where the squash would accept it.
  - Where the gate and the trunk both refuse, the gate can name a part of the trunk's entries, or more.

The trunk is origin/main, otherwise main, otherwise --base. The base branch is --base <ref>, which
is the branch a pull request targets, otherwise the trunk. A pull request into main needs no --base.
A stacked one, into another branch, needs it, and CI sets it. With no trunk and no base, the first
parents of HEAD are the trunk, and the gate cannot tell which side of a merge is the branch.

Guarded files, under --dir (default: migrations/d1):
  *.sql
  meta/*_snapshot.json
      Refused when the file's current content differs from its content in the first commit that
      added it. Current means the working tree, and a missing file counts as different. The message
      names the file and the short sha of that commit. A merge commit adds the files that its first
      parent lacks, so a file that first appears in a merge is held from there. Only the current
      state is compared with the added state, so an edit that was later reverted passes.
  meta/_journal.json
      Append-only. A commit counts only when its journal keeps every entry that the commits before
      it set, so a refused commit sets nothing. For each index of the entries array that a counted
      commit held, the current entry at that index must equal the entry in the first counted commit
      that held it. A lost, changed or moved entry is refused by index and tag, and appending
      passes. Like the files above, only the current state is compared with the held state, so an
      edit, or an insert, that was later restored passes.

No migrations passes. Exit status is 0 when nothing is refused, 1 when something is, 2 for a bad
argument.
`;

interface GuardedFile {
  readonly path: string;
  readonly sha: string;
  readonly added: string;
  readonly current: string | undefined;
}

interface JournalVersion {
  readonly sha: string;
  readonly entries: readonly unknown[];
}

interface HeldEntry {
  readonly sha: string;
  readonly entry: unknown;
}

export interface History {
  readonly files: readonly GuardedFile[];
  readonly journalPath: string;
  readonly journalVersions: readonly JournalVersion[];
  readonly currentJournal: readonly unknown[] | "unreadable";
  /** The branch HEAD is stacked on: its journal, and the journal versions of its own layers. */
  readonly baseBranch:
    | {
        readonly sha: string;
        readonly entries: readonly unknown[];
        readonly versions: readonly JournalVersion[];
      }
    | undefined;
}

type Problem =
  | { readonly kind: "not-a-repository"; readonly cwd: string }
  | { readonly kind: "shallow" }
  | { readonly kind: "unknown-base"; readonly base: string }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly sha: string;
      readonly now: "edited" | "missing";
    }
  | {
      readonly kind: "journal";
      readonly path: string;
      readonly sha: string;
      readonly index: number;
      readonly tag: string;
      readonly change: "lost" | "changed" | "moved";
      readonly movedTo: number | undefined;
    }
  | { readonly kind: "journal-unreadable"; readonly path: string }
  | {
      readonly kind: "base-journal";
      readonly path: string;
      readonly tip: string;
      readonly found: readonly Extract<Problem, { kind: "journal" }>[];
    };

const shortSha = (sha: string): string => sha.slice(0, 7);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const tagOf = (entry: unknown): string =>
  isRecord(entry) && typeof entry["tag"] === "string" ? entry["tag"] : JSON.stringify(entry);

const parseJournal = (text: string): readonly unknown[] | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
      return undefined;
    }
    const entries: unknown = parsed["entries"];
    return Array.isArray(entries) ? entries : undefined;
  } catch {
    return undefined;
  }
};

const holdsAt = (held: HeldEntry, index: number, entries: readonly unknown[]): boolean =>
  index < entries.length && isDeepStrictEqual(held.entry, entries[index]);

/**
 * The entry at each index in the first counted commit that held it, oldest commit first. A commit
 * counts when its journal keeps every entry set so far. A commit that does not, such as one that
 * inserted an entry, sets nothing, so restoring it later leaves the earlier entries where they were.
 */
const baselineOf = (versions: readonly JournalVersion[]): HeldEntry[] => {
  const baseline: HeldEntry[] = [];
  for (const { sha, entries } of versions) {
    if (baseline.every((held, index) => holdsAt(held, index, entries))) {
      for (const [index, entry] of entries.entries()) {
        if (index >= baseline.length) {
          baseline.push({ sha, entry });
        }
      }
    }
  }
  return baseline;
};

const journalProblem = (
  path: string,
  held: HeldEntry,
  index: number,
  current: readonly unknown[],
): Extract<Problem, { kind: "journal" }> | undefined => {
  if (holdsAt(held, index, current)) {
    return undefined;
  }
  const tag = tagOf(held.entry);
  const tagAt = current.findIndex((candidate) => tagOf(candidate) === tag);
  const moved = tagAt !== -1 && tagAt !== index;
  const change = index >= current.length ? "lost" : moved ? "moved" : "changed";
  return {
    kind: "journal",
    path,
    sha: held.sha,
    index,
    tag,
    change,
    movedTo: change === "moved" ? tagAt : undefined,
  };
};

/** The decision, with no I/O. `history` holds every fact the gate needs from git and the disk. */
export const evaluate = (history: History): Problem[] => {
  const problems: Problem[] = [];
  for (const file of history.files) {
    if (file.current !== file.added) {
      problems.push({
        kind: "file",
        path: file.path,
        sha: file.sha,
        now: file.current === undefined ? "missing" : "edited",
      });
    }
  }
  if (history.journalVersions.length === 0) {
    return problems;
  }
  if (history.currentJournal === "unreadable") {
    return [...problems, { kind: "journal-unreadable", path: history.journalPath }];
  }
  for (const [index, held] of baselineOf(history.journalVersions).entries()) {
    const problem = journalProblem(history.journalPath, held, index, history.currentJournal);
    if (problem !== undefined) {
      problems.push(problem);
    }
  }
  if (problems.length > 0 || history.baseBranch === undefined) {
    return problems;
  }
  // HEAD's own layers hold. The branch below it must hold in its own layers too, or this pull request
  // is read as that branch reads it, which is not as main will read the stack.
  const { sha, entries, versions } = history.baseBranch;
  const found = baselineOf(versions).flatMap(
    (held, index) => journalProblem(history.journalPath, held, index, entries) ?? [],
  );
  return found.length === 0
    ? problems
    : [{ kind: "base-journal", path: history.journalPath, tip: sha, found }];
};

const describeProblem = (problem: Problem): string => {
  if (problem.kind === "not-a-repository") {
    return `${problem.cwd} is not inside a git repository, and the gate reads git history`;
  }
  if (problem.kind === "shallow") {
    return "this is a shallow clone, and the gate needs full history (fetch with depth 0, or in CI use actions/checkout with fetch-depth: 0)";
  }
  if (problem.kind === "unknown-base") {
    return `base ${problem.base} is not a commit, so the gate cannot tell the trunk from the branch`;
  }
  if (problem.kind === "file") {
    return `${problem.path} is ${problem.now === "missing" ? "missing" : "changed"}, but it was added in ${shortSha(problem.sha)} and a migration never changes after that. Restore it, and put the change in a new migration.`;
  }
  if (problem.kind === "journal") {
    const what = {
      lost: "is gone",
      changed: "was changed",
      moved: `moved to index ${problem.movedTo}`,
    }[problem.change];
    return `${problem.path} entry ${problem.index} (${problem.tag}) ${what}, but it was committed in ${shortSha(problem.sha)} and the journal only grows. Restore it.`;
  }
  if (problem.kind === "base-journal") {
    const entries = problem.found.map(({ index, tag }) => `entry ${index} (${tag})`).join(", ");
    return `${problem.path} in the branch at ${shortSha(problem.tip)}, which this pull request is stacked on, does not keep ${entries} where that branch's own history put it, so main will refuse this pull request once the stack lands. Either that branch's own pull request refuses it, so fix that pull request first, or that branch took commits by cherry-pick, so merge the branch they came from into it instead, then merge it into this one.`;
  }
  return `${problem.path} is committed but is not JSON with an entries array now. Restore it.`;
};

const git = (cwd: string, args: readonly string[], input?: string): string =>
  execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });

const tryGit = (cwd: string, args: readonly string[]): string | undefined => {
  try {
    return git(cwd, args);
  } catch {
    return undefined;
  }
};

const isGuarded = (path: string, prefix: string): boolean => {
  if (!path.startsWith(prefix)) {
    return false;
  }
  const rest = path.slice(prefix.length);
  const flatSql = !rest.includes("/") && rest.endsWith(".sql");
  const snapshot =
    rest.startsWith("meta/") &&
    !rest.slice("meta/".length).includes("/") &&
    rest.endsWith("_snapshot.json");
  return flatSql || snapshot;
};

const readCurrent = (cwd: string, path: string): string | undefined => {
  const absolute = join(cwd, path);
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
};

/** The trunks to try, in order. */
const defaultTrunks = ["origin/main", "main"];

const commitOf = (cwd: string, ref: string): string | undefined =>
  tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim();

/** Where HEAD left a branch, or HEAD when there is no branch to leave. */
const forkPoint = (cwd: string, branch: string | undefined): string =>
  (branch === undefined ? undefined : tryGit(cwd, ["merge-base", "HEAD", branch])?.trim()) ??
  "HEAD";

/**
 * What `tip` holds and `held` does not, one commit before the next that builds on it. At a merge, the
 * line it brought in, which is its last parent's, is read before the line it was merged into. Between
 * layers the branch tips settle the order, and parents decide nothing. Inside a layer they are all there
 * is: a lower branch that moved on after the base branch merged it has no tip at the merged commit, so
 * the merge's last parent stands for it. git has no flag for this. Its topological order shows a
 * merge's last parent first, so `--reverse` turns that around.
 */
const parentsFirst = (cwd: string, tip: string, held: readonly string[]): string[] => {
  const parentsOf = new Map<string, string[]>();
  for (const line of git(cwd, [
    "rev-list",
    "--parents",
    tip,
    ...held.map((ref) => `^${ref}`),
  ]).split("\n")) {
    const [sha, ...parents] = line.split(" ");
    if (sha !== undefined && sha !== "") {
      parentsOf.set(sha, parents);
    }
  }
  const order: string[] = [];
  const read = new Set<string>();
  // A step is a commit, and whether its parents are read. The last parent is pushed last, so it is read first.
  const steps = [...parentsOf.keys()].toReversed().map((sha) => ({ sha, parentsRead: false }));
  for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
    if (read.has(step.sha)) {
      continue;
    }
    if (step.parentsRead) {
      read.add(step.sha);
      order.push(step.sha);
      continue;
    }
    steps.push({ sha: step.sha, parentsRead: true });
    for (const parent of parentsOf.get(step.sha) ?? []) {
      if (parentsOf.has(parent) && !read.has(parent)) {
        steps.push({ sha: parent, parentsRead: false });
      }
    }
  }
  return order;
};

/**
 * The branch tips of a stack, lowest first: every local and remote-tracking branch that the base branch
 * holds and the trunk does not, apart from the base branch itself. Squashing a stack onto the trunk
 * replays these tips in this order, so the gate reads them in it. Branches that cannot be told apart by
 * history, two tips of one line for example, come in the order the base branch's own history shows them.
 */
const lowerTips = (cwd: string, trunk: string, base: string): string[] => {
  const tips = new Set(
    git(cwd, [
      "for-each-ref",
      "--merged",
      base,
      "--no-merged",
      trunk,
      "--format=%(objectname)",
      "refs/heads/",
      "refs/remotes/",
    ])
      .split("\n")
      .filter((sha) => sha !== "" && sha !== base),
  );
  const position = new Map(parentsFirst(cwd, base, [trunk]).map((sha, at) => [sha, at] as const));
  return [...tips].toSorted((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
};

/**
 * `git log` in the order the gate trusts, oldest first, in layers. The trunk comes first, as the first
 * parents of the commit where HEAD left it. Then each tip in `layers` adds what it holds beyond the layers
 * before it: the branches of the stack from the lowest, then the base branch, and last HEAD. Whichever
 * layer comes first owns what it holds, so the trunk's commits cannot lose an index or a file to a branch
 * that was cut before them, and a stacked branch's merge of the trunk sits in its own layer, so it cannot
 * move the trunk's entries either. A merge is shown against its first parent, so a trunk merge is one
 * commit and a file that first appears in a merge commit counts as added there. The parents of a merge
 * decide nothing between layers. Branch tips do, as they do when the stack is squashed onto the trunk.
 * Within a layer, `parentsFirst` gives the order.
 */
const logOldestFirst = (
  cwd: string,
  trunk: string,
  layers: readonly string[],
  options: readonly string[],
  pathspec: string,
): string => {
  const log = (walk: readonly string[], input?: string): string =>
    git(
      cwd,
      ["log", "--no-renames", "--diff-merges=first-parent", ...options, ...walk, "--", pathspec],
      input,
    );
  let out = log(["--reverse", "--first-parent", trunk]);
  const held = [trunk];
  for (const tip of layers) {
    const shas = parentsFirst(cwd, tip, held);
    if (shas.length > 0) {
      out += log(["--no-walk=unsorted", "--full-history", "--stdin"], `${shas.join("\n")}\n`);
    }
    held.push(tip);
  }
  return out;
};

const firstAdds = (
  cwd: string,
  dir: string,
  prefix: string,
  trunk: string,
  layers: readonly string[],
): Map<string, string> => {
  const log = logOldestFirst(
    cwd,
    trunk,
    layers,
    ["--diff-filter=A", "--name-only", "--relative", "--format=commit %H"],
    dir === "" ? "." : dir,
  );
  const adds = new Map<string, string>();
  let sha = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("commit ")) {
      sha = line.slice("commit ".length);
    } else if (line !== "" && isGuarded(line, prefix) && !adds.has(line)) {
      adds.set(line, sha);
    }
  }
  return adds;
};

const journalVersions = (
  cwd: string,
  journalPath: string,
  trunk: string,
  layers: readonly string[],
): JournalVersion[] => {
  const shas = logOldestFirst(cwd, trunk, layers, ["--format=%H"], journalPath)
    .split("\n")
    .filter((sha) => sha !== "");
  const seen = new Set<string>();
  const versions: JournalVersion[] = [];
  for (const sha of shas) {
    const text = tryGit(cwd, ["show", `${sha}:./${journalPath}`]);
    if (text !== undefined && !seen.has(text)) {
      seen.add(text);
      versions.push({ sha, entries: parseJournal(text) ?? [] });
    }
  }
  return versions;
};

const readHistory = (
  cwd: string,
  dir: string,
  trunk: string | undefined,
  base: string | undefined,
): History => {
  const prefix = dir === "" ? "" : `${dir}/`;
  const journalPath = `${prefix}meta/_journal.json`;
  const hasCommits = tryGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== undefined;
  const currentText = readCurrent(cwd, journalPath);
  const current = currentText === undefined ? [] : parseJournal(currentText);
  const history = { journalPath, currentJournal: current ?? ("unreadable" as const) };
  if (!hasCommits) {
    return { ...history, files: [], journalVersions: [], baseBranch: undefined };
  }
  const trunkFork = forkPoint(cwd, trunk);
  const baseFork = base === trunk ? trunkFork : forkPoint(cwd, base);
  const layers =
    baseFork === trunkFork ? ["HEAD"] : [...lowerTips(cwd, trunkFork, baseFork), baseFork, "HEAD"];
  // The branch HEAD is stacked on, read in its own layers as its own pull request reads it. HEAD's layers
  // hide a branch that took commits from the branch below it by cherry-pick, which does not grow in them.
  const baseTip = baseFork === trunkFork ? undefined : baseFork;
  const baseForkOfTrunk =
    baseTip === undefined || trunk === undefined
      ? undefined
      : tryGit(cwd, ["merge-base", baseTip, trunk])?.trim();
  const baseBranch =
    baseTip === undefined || baseForkOfTrunk === undefined || baseForkOfTrunk === baseTip
      ? undefined
      : {
          sha: baseTip,
          entries: parseJournal(tryGit(cwd, ["show", `${baseTip}:./${journalPath}`]) ?? "") ?? [],
          versions: journalVersions(cwd, journalPath, baseForkOfTrunk, [
            ...lowerTips(cwd, baseForkOfTrunk, baseTip),
            baseTip,
          ]),
        };
  return {
    ...history,
    baseBranch,
    files: [...firstAdds(cwd, dir, prefix, trunkFork, layers)].map(([path, sha]) => ({
      path,
      sha,
      added: git(cwd, ["show", `${sha}:./${path}`]),
      current: readCurrent(cwd, path),
    })),
    journalVersions: journalVersions(cwd, journalPath, trunkFork, layers),
  };
};

export const runGate = (cwd: string, dir = "migrations/d1", base?: string): Problem[] => {
  const shallow = tryGit(cwd, ["rev-parse", "--is-shallow-repository"]);
  if (shallow === undefined) {
    return [{ kind: "not-a-repository", cwd }];
  }
  if (shallow.trim() === "true") {
    return [{ kind: "shallow" }];
  }
  if (base !== undefined && commitOf(cwd, base) === undefined) {
    return [{ kind: "unknown-base", base }];
  }
  const relativeDir = relative(cwd, resolve(cwd, dir)).split(sep).join("/");
  const trunk = defaultTrunks.find((ref) => commitOf(cwd, ref) !== undefined) ?? base;
  return evaluate(readHistory(cwd, relativeDir, trunk, base ?? trunk));
};

/** `service-kit migration-gate`: 0 when the migrations of the service at `root` are as git history holds them. */
export const run = (argv: readonly string[], root: string): number => {
  let dir = "migrations/d1";
  let base: string | undefined;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        dir: { type: "string" },
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
    dir = values.dir ?? dir;
    base = values.base;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return 2;
  }
  const problems = runGate(root, dir, base);
  for (const problem of problems) {
    process.stderr.write(`migration-gate: ${describeProblem(problem)}\n`);
  }
  if (problems.length > 0) {
    process.stderr.write(`migration-gate: FAIL (${problems.length} refused)\n`);
    return 1;
  }
  process.stdout.write("migration-gate: ok\n");
  return 0;
};
