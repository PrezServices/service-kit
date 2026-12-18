#!/usr/bin/env python3
"""Gate-loosening detector (PRE-404).

Agents loosen the verification gate instead of fixing code. This script looks at
every commit that is about to be pushed (reachable from the given shas and on no
refs/remotes/<remote>/* ref) and blocks the ones that loosen the gate, unless the
commit carries the trailer `Gate-Change-Approved-By: andres`.

A commit loosens the gate when its own diff:
  timeout      raises a test/hook timeout, or adds one (test files, test configs, and
               --testTimeout style flags in package.json)
  skip         adds a skipped, only-run or todo test
  suppression  adds a lint or type suppression
  test-tiers   weakens test-tiers.json (removed entries, critical downgraded, a
               number raised) or changes its schema
  gate-script  edits .githooks/*, verify-gate.py, gate_loosening.py, the Makefile
               `verify` target or recipe, or the package.json `verify` script

Usage: gate_loosening.py [--remote origin] [--repo DIR] <sha>...
Exit 0 clean or approved, 1 blocked (one finding per line on stderr), 2 internal
error (callers must fail closed).

Stdlib only; runs on the system python3 (3.9).
"""
import argparse
import json
import os
import re
import subprocess
import sys
from collections import namedtuple

TRAILER_KEY = "Gate-Change-Approved-By"
APPROVER = "andres"
LINE_CAP = 200
MAX_TIERS_FINDINGS = 50

MARK_START, MARK_SEP, MARK_END = "\x01", "\x02", "\x03"
LOG_FORMAT = "%x01%H%x02%(trailers:key=" + TRAILER_KEY + ",valueonly,unfold)%x03"

Finding = namedtuple("Finding", "path line cat text")


class Hunk(object):
    def __init__(self, new_start):
        self.new_start = new_start
        self.removed = []  # text of each removed line
        self.added = []  # (new line number, text)


class FileDiff(object):
    def __init__(self, path):
        self.path = path
        self.old_path = path
        self.status = "modified"  # added | deleted | renamed | modified
        self.hunks = []

    def first_line(self):
        for h in self.hunks:
            return max(h.new_start, 1)
        return 1

    def changed_lines(self):
        for h in self.hunks:
            for tx in h.removed:
                yield tx
            for _, tx in h.added:
                yield tx


class CommitDiff(object):
    def __init__(self, sha, trailers):
        self.sha = sha
        self.trailers = trailers
        self.files = []


# ---------------------------------------------------------------- git plumbing

def run_git(repo, args):
    p = subprocess.run(["git", "-C", repo] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def read_blob(repo, rev, path):
    """Text of `path` at `rev`, or None when it does not exist there."""
    rc, out, _ = run_git(repo, ["cat-file", "blob", "%s:%s" % (rev, path)])
    return out if rc == 0 else None


def read_log(repo, remote, shas):
    args = [
        "-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "log.showSignature=false",
        "log", "-p", "-U0", "-M", "--no-color", "--no-ext-diff", "--no-textconv",
        "--src-prefix=a/", "--dst-prefix=b/",
        "--format=" + LOG_FORMAT,
    ] + list(shas) + ["--not", "--remotes=" + remote, "--"]
    rc, out, err = run_git(repo, args)
    if rc != 0:
        raise RuntimeError("git log failed: " + err.strip())
    return out


# --------------------------------------------------------------------- parsing

HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def unquote_path(p):
    p = p.rstrip("\t")
    if len(p) >= 2 and p[0] == '"' and p[-1] == '"':
        p = p[1:-1].encode("utf-8", "replace").decode("unicode_escape", "replace")
    return p


def strip_prefix(p, prefix):
    p = unquote_path(p)
    if p == "/dev/null":
        return None
    return p[len(prefix):] if p.startswith(prefix) else p


def header_path(rest):
    """Path from `diff --git a/X b/X`. Renames and quoted names are corrected by the lines that follow."""
    half = (len(rest) - 5) // 2
    x = rest[2:2 + half]
    return x if rest == "a/" + x + " b/" + x else rest


def parse_log(text):
    lines = text.split("\n")
    n = len(lines)
    commits = []
    i = 0
    while i < n:
        line = lines[i]
        if not line.startswith(MARK_START):
            i += 1
            continue
        head = line
        while MARK_END not in head and i + 1 < n:
            i += 1
            head += "\n" + lines[i]
        i += 1
        body = head[1:head.index(MARK_END)]
        sha, _, trailer_text = body.partition(MARK_SEP)
        trailers = [t for t in trailer_text.split("\n") if t.strip()]
        commit = CommitDiff(sha.strip(), trailers)
        commits.append(commit)
        cur = None
        while i < n and not lines[i].startswith(MARK_START):
            line = lines[i]
            if line.startswith("diff --git "):
                cur = FileDiff(header_path(line[len("diff --git "):]))
                commit.files.append(cur)
                i += 1
                while i < n and not (lines[i].startswith("diff --git ") or lines[i].startswith("@@ ")
                                     or lines[i].startswith(MARK_START)):
                    h = lines[i]
                    if h.startswith("rename from "):
                        cur.old_path = unquote_path(h[len("rename from "):])
                        cur.status = "renamed"
                    elif h.startswith("rename to "):
                        cur.path = unquote_path(h[len("rename to "):])
                        cur.status = "renamed"
                    elif h.startswith("new file mode"):
                        cur.status = "added"
                    elif h.startswith("deleted file mode"):
                        cur.status = "deleted"
                    elif h.startswith("--- "):
                        old = strip_prefix(h[4:], "a/")
                        if old is not None:
                            cur.old_path = old
                    elif h.startswith("+++ "):
                        new = strip_prefix(h[4:], "b/")
                        if new is None:
                            cur.status = "deleted"
                            cur.path = cur.old_path
                        else:
                            cur.path = new
                    i += 1
            elif line.startswith("@@ ") and cur is not None:
                m = HUNK_RE.match(line)
                i += 1
                if not m:
                    continue
                oc = int(m.group(2)) if m.group(2) is not None else 1
                nc = int(m.group(4)) if m.group(4) is not None else 1
                hunk = Hunk(int(m.group(3)))
                new_no = hunk.new_start
                old_left, new_left = oc, nc
                while (old_left > 0 or new_left > 0) and i < n:
                    ln = lines[i]
                    c = ln[:1]
                    text = ln[1:].rstrip("\r")
                    if c == "-":
                        hunk.removed.append(text)
                        old_left -= 1
                    elif c == "+":
                        hunk.added.append((new_no, text))
                        new_no += 1
                        new_left -= 1
                    elif c == "\\":
                        pass
                    else:
                        break
                    i += 1
                while i < n and lines[i].startswith("\\"):
                    i += 1
                cur.hunks.append(hunk)
            else:
                i += 1
    return commits


# ----------------------------------------------------------- file classifiers

JS_EXT = frozenset([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", ".astro"])
PY_EXT = frozenset([".py", ".pyi"])
RS_EXT = frozenset([".rs"])
GO_EXT = frozenset([".go"])
DOC_EXT = frozenset([".md", ".mdx", ".markdown"])


def basename(path):
    return path.rsplit("/", 1)[-1]


def ext(path):
    b = basename(path)
    i = b.rfind(".")
    return b[i:].lower() if i > 0 else ""


TEST_CONFIG_PREFIXES = ("vitest.config.", "vitest.workspace.", "jest.config.", "playwright.config.", ".mocharc")
TEST_CONFIG_NAMES = frozenset(["pytest.ini", "pyproject.toml", "setup.cfg"])
TEST_DIRS = frozenset(["test", "tests", "__tests__"])
SNAPSHOT_DIRS = frozenset(["__snapshots__"])


def is_test_path(path):
    parts = path.split("/")
    b = parts[-1]
    if ".github/workflows/" in path:
        return False
    if ext(path) in DOC_EXT or ext(path) == ".snap" or any(p in SNAPSHOT_DIRS for p in parts[:-1]):
        return False
    if b in TEST_CONFIG_NAMES or b.startswith(TEST_CONFIG_PREFIXES):
        return True
    if ".test." in b or ".spec." in b or b == "conftest.py":
        return True
    if (b.startswith("test_") and b.endswith(".py")) or b.endswith("_test.py") or b.endswith("_test.go"):
        return True
    return any(p in TEST_DIRS for p in parts[:-1])


def is_gate_script(path):
    return path.startswith(".githooks/") or "/.githooks/" in path or basename(path) in ("verify-gate.py", "gate_loosening.py")


def is_makefile(path):
    b = basename(path)
    return b in ("Makefile", "makefile", "GNUmakefile") or b.endswith(".mk")


# ------------------------------------------------- skips and suppressions (2, 5)

def _rx(p):
    return re.compile(p)


# (category, regex, extensions it applies to)
PATTERNS = [
    ("skip", _rx(r"(?<![\w$.])(?:it|test|describe|suite|context|bench)(?:\.(?:concurrent|sequential))*"
                 r"\.(?:skip|only|todo|skipIf|runIf|fixme)\b"), JS_EXT),
    ("skip", _rx(r"(?<![\w$.])(?:xit|xtest|xdescribe|fit|fdescribe)\s*\("), JS_EXT),
    ("skip", _rx(r"(?<![\w.])pytest\.mark\.(?:skip|skipif|xfail)\b"), PY_EXT),
    ("skip", _rx(r"(?<![\w.])pytest\.(?:skip|xfail)\("), PY_EXT),
    ("skip", _rx(r"@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b"), PY_EXT),
    ("skip", _rx(r"\bself\.skipTest\("), PY_EXT),
    ("skip", _rx(r"#\[\s*ignore\b"), RS_EXT),
    ("skip", _rx(r"\b[tb]\.Skip(?:f|Now)?\("), GO_EXT),
    ("suppression", _rx(r"\beslint-disable"), JS_EXT),
    ("suppression", _rx(r"@ts-ignore\b"), JS_EXT),
    ("suppression", _rx(r"@ts-expect-error\b"), JS_EXT),
    ("suppression", _rx(r"@ts-nocheck\b"), JS_EXT),
    ("suppression", _rx(r"\bbiome-ignore\b"), JS_EXT),
    ("suppression", _rx(r"\boxlint-disable"), JS_EXT),
    ("suppression", _rx(r"#!?\[\s*allow\s*\("), RS_EXT),
    ("suppression", _rx(r"//\s*nolint\b"), GO_EXT),
    ("suppression", _rx(r"#\s*type:\s*ignore\b"), PY_EXT),
    ("suppression", _rx(r"#\s*noqa\b"), PY_EXT),
    ("suppression", _rx(r"\bpyright:\s*ignore\b"), PY_EXT),
]


def count(rx, text):
    return sum(1 for _ in rx.finditer(text))


def pattern_findings(f):
    if ext(f.path) in DOC_EXT:
        return []
    e = ext(f.path)
    added = [(ln, tx) for h in f.hunks for ln, tx in h.added]
    removed = [tx for h in f.hunks for tx in h.removed]
    out = []
    for cat, rx, exts in PATTERNS:
        if e not in exts:
            continue
        hits = [(ln, tx) for ln, tx in added if rx.search(tx)]
        if not hits:
            continue
        if sum(count(rx, tx) for _, tx in hits) > sum(count(rx, tx) for tx in removed):
            out.extend(Finding(f.path, ln, cat, tx) for ln, tx in hits)
    return out


# ------------------------------------------------------------------ timeouts (1)

_NUM = r"\d[\d_]*(?:\.\d+)?"
_VALUE = (r"(?:(?P<inf>Infinity|Number\.POSITIVE_INFINITY)|[\"']?(?P<expr>" + _NUM + r"(?:\s*\*\s*" + _NUM +
          r")*)\s*(?:(?P<unit>ms|s|m|h)(?![\w]))?[\"']?)")

TIMEOUT_REGEXES = [
    (_rx(r"(?<![\w$-])(?P<key>testTimeout|hookTimeout|teardownTimeout|timeout_minutes|timeout|time_limit)(?![\w-])"
         r"[\"']?\s*[:=]\s*" + _VALUE), None),
    (_rx(r"(?<![\w$])(?P<key>jest\.setTimeout|test\.setTimeout|this\.timeout|pytest\.mark\.timeout|"
         r"setDefaultTimeout|setDefaultNavigationTimeout)\(\s*" + _VALUE), None),
    (_rx(r"(?<![\w-])(?P<key>--(?:(?:test|hook|teardown)-?)?[tT]imeout)(?:=|\s+)" + _VALUE), None),
    (_rx(r"^\s*\}\s*,\s*" + _VALUE + r"\s*\)"), "close-arg"),
    (_rx(r"^\s*(?:it|test|describe|beforeAll|beforeEach|afterAll|afterEach)(?:\.\w+)*\s*\(.*,\s*" + _VALUE +
         r"\s*\)\s*;?\s*$"), "test-arg"),
]
UNIT_MS = {"ms": 1.0, "s": 1000.0, "m": 60000.0, "h": 3600000.0}
POSITIONAL = ("close-arg",)  # a closer `}, 0)` is as often a reduce seed as a test timeout
CLOSE_ARG_OK_MS = 5000.0  # a newly added `}, N)` at or below this is not read as a test timeout
# regex indexes by file kind: 0 key=value, 1 setters and pytest.mark.timeout, 2 CLI flags, 3-4 positional
ONLY_FLAGS = (2,)  # package.json: scripts carry --testTimeout and friends
ONLY_MARK = (1,)  # plain Python: subprocess.run(timeout=) and the like are not test limits


def _value(m, positional=False):
    if m.group("inf"):
        return float("inf")
    v = 1.0
    for part in m.group("expr").split("*"):
        v *= float(part.replace("_", "").strip())
    if m.group("unit"):
        v *= UNIT_MS[m.group("unit")]
    if v == 0 and not positional:
        return float("inf")  # 0 disables the timeout in jest, vitest, mocha, pytest-timeout
    return v  # a positional 0 is as often an index or a delay


def timeout_values(text, only=None):
    out = []
    for idx, (rx, fixed) in enumerate(TIMEOUT_REGEXES):
        if only is not None and idx not in only:
            continue
        for m in rx.finditer(text):
            try:
                key = fixed or m.group("key")
                out.append((key, _value(m, fixed in POSITIONAL)))
            except ValueError:
                continue
    return out


def timeout_scope(path):
    """Which timeout regexes apply to this file: None for all, or a tuple of indexes. False: none."""
    if is_test_path(path):
        if ext(path) in PY_EXT and basename(path) != "conftest.py":
            return ONLY_MARK
        return None
    if basename(path) == "package.json":
        return ONLY_FLAGS
    return False


def timeout_findings(f):
    only = timeout_scope(f.path)
    if only is False:
        return []
    removed, added, order = {}, {}, []
    for h in f.hunks:
        for tx in h.removed:
            for key, val in timeout_values(tx, only):
                removed.setdefault(key, []).append(val)
        for ln, tx in h.added:
            for key, val in timeout_values(tx, only):
                if key not in added:
                    added[key] = []
                    order.append(key)
                added[key].append((val, ln, tx))
    out = []
    for key in order:
        rem = list(removed.get(key, []))
        rest = []
        for val, ln, tx in added[key]:
            if val in rem:  # unchanged or moved
                rem.remove(val)
            else:
                rest.append((val, ln, tx))
        for i, (val, ln, tx) in enumerate(rest):
            if i >= len(rem):
                if key == "close-arg" and val <= CLOSE_ARG_OK_MS:
                    continue
                out.append(Finding(f.path, ln, "timeout", tx))
            elif val > rem[i] or (key == "close-arg" and val == 0):  # 0 replacing a closer value disables the timeout
                out.append(Finding(f.path, ln, "timeout", tx))
    return out


# ------------------------------------------------------------- test-tiers (3)

IDENT_KEYS = ("id", "name", "path", "file")


def _is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _ident(entry):
    if isinstance(entry, dict):
        for k in IDENT_KEYS:
            if isinstance(entry.get(k), (str, int)) and not isinstance(entry.get(k), bool):
                return (k, entry[k])
    return ("json", json.dumps(entry, sort_keys=True))


def _label(ident):
    return "%s=%s" % (ident[0], ident[1]) if ident[0] != "json" else ident[1]


def walk_tiers(old, new, path, out):
    here = path or "<root>"
    if isinstance(old, dict):
        if not isinstance(new, dict):
            out.append("%s replaced by a non-object" % here)
            return
        for k, v in old.items():
            sub = (path + "." if path else "") + str(k)
            if k not in new:
                out.append("removed key %s" % sub)
            else:
                walk_tiers(v, new[k], sub, out)
    elif isinstance(old, list):
        if not isinstance(new, list):
            out.append("%s replaced by a non-list" % here)
            return
        pool = {}
        for e in new:
            pool.setdefault(_ident(e), []).append(e)
        for e in old:
            ident = _ident(e)
            matches = pool.get(ident)
            if not matches:
                out.append("removed entry %s[%s]" % (here, _label(ident)))
                continue
            other = matches.pop(0)
            if isinstance(e, dict):
                walk_tiers(e, other, "%s[%s]" % (here, _label(ident)), out)
    elif isinstance(old, str):
        if old == "critical" and new != "critical":
            out.append("%s downgraded from critical to %s" % (here, json.dumps(new)))
    elif _is_num(old):
        if _is_num(new):
            if new > old:
                out.append("%s raised from %s to %s" % (here, old, new))
        else:
            out.append("%s changed from %s to %s" % (here, old, json.dumps(new)))


def tiers_findings(repo, sha, f):
    name = basename(f.path)
    old_name = basename(f.old_path)
    out = []
    if basename(f.path) == "test-tiers.schema.json" or old_name == "test-tiers.schema.json":
        return [Finding(f.path, f.first_line(), "test-tiers", "test-tiers.schema.json changed (%s)" % f.status)]
    if name != "test-tiers.json" and old_name != "test-tiers.json":
        return []
    line = f.first_line()
    if f.status == "deleted" or name != "test-tiers.json":
        return [Finding(f.old_path, line, "test-tiers", "test-tiers.json deleted or renamed away")]
    new_text = read_blob(repo, sha, f.path)
    try:
        new = json.loads(new_text)
    except (TypeError, ValueError):
        return [Finding(f.path, line, "test-tiers", "test-tiers.json is not valid JSON")]
    old_text = None if f.status == "added" else read_blob(repo, sha + "^", f.old_path)
    if old_text is None:
        return []
    try:
        old = json.loads(old_text)
    except ValueError:
        return []
    msgs = []
    walk_tiers(old, new, "", msgs)
    return [Finding(f.path, line, "test-tiers", m) for m in msgs[:MAX_TIERS_FINDINGS]]


# ---------------------------------------------------------------- gate scripts (4)

TARGET_RE = re.compile(r"^([^\s:#=][^:#=]*?)\s*::?(?![=:])")
PKG_VERIFY_RE = re.compile(r"\"verify(?::[^\"]*)?\"\s*:")


def is_verify_target(line):
    m = TARGET_RE.match(line)
    return bool(m) and "verify" in m.group(1).split()


def verify_ranges(text):
    """(first, last) 1-based line numbers of every verify target with its recipe."""
    lines = text.split("\n")
    ranges = []
    for idx, line in enumerate(lines):
        if not is_verify_target(line):
            continue
        end = idx
        j = idx + 1
        while j < len(lines):
            cur = lines[j]
            if cur.startswith("\t") or lines[j - 1].endswith("\\"):
                end = j
            elif cur.strip() != "":
                break
            j += 1
        ranges.append((idx + 1, end + 1))
    return ranges


def makefile_findings(repo, sha, f):
    ranges = []
    if f.status != "deleted":
        text = read_blob(repo, sha, f.path)
        if text is not None:
            ranges = verify_ranges(text)
    out = []
    for h in f.hunks:
        in_range = any(a <= max(h.new_start, 1) <= b for a, b in ranges)
        for ln, tx in h.added:
            if any(a <= ln <= b for a, b in ranges):
                out.append(Finding(f.path, ln, "gate-script", tx))
        for tx in h.removed:
            if is_verify_target(tx) or (tx.startswith("\t") and in_range):
                out.append(Finding(f.path, max(h.new_start, 1), "gate-script", "removed: " + tx))
    return out


def package_findings(f):
    out = []
    for h in f.hunks:
        for ln, tx in h.added:
            if PKG_VERIFY_RE.search(tx):
                out.append(Finding(f.path, ln, "gate-script", tx))
        for tx in h.removed:
            if PKG_VERIFY_RE.search(tx):
                out.append(Finding(f.path, max(h.new_start, 1), "gate-script", "removed: " + tx))
    return out


def script_findings(f):
    gate = is_gate_script(f.path) or is_gate_script(f.old_path)
    if not gate:
        return []
    first = next(iter(f.changed_lines()), None)
    return [Finding(f.path, f.first_line(), "gate-script",
                    first if first is not None else "gate script %s (mode or rename change)" % f.status)]


# ------------------------------------------------------------------- the verdict

def judge(repo, commit):
    out = []
    for f in commit.files:
        out.extend(script_findings(f))
        if is_makefile(f.path) or is_makefile(f.old_path):
            out.extend(makefile_findings(repo, commit.sha, f))
        if basename(f.path) == "package.json":
            out.extend(package_findings(f))
        out.extend(tiers_findings(repo, commit.sha, f))
        out.extend(pattern_findings(f))
        out.extend(timeout_findings(f))
    seen, uniq = set(), []
    for fd in sorted(out, key=lambda x: (x.path, x.line)):
        k = (fd.path, fd.line, fd.cat, fd.text)
        if k not in seen:
            seen.add(k)
            uniq.append(fd)
    return uniq


def approved(commit):
    return any(t.strip().lower() == APPROVER for t in commit.trailers)


def format_finding(sha, fd):
    text = fd.text.strip()
    if len(text) > LINE_CAP:
        text = text[:LINE_CAP] + "..."
    return "%s %s:%d %s: %s" % (sha[:12], fd.path, fd.line, fd.cat, text)


FOOTER = (
    "gate-loosening: this push is blocked because the commit(s) above loosen the verification gate.\n"
    "Fix the code instead of the gate. If the change is really needed, ask Andres; only after he\n"
    "approves it, add `%s: %s` to the commit (git commit --amend --trailer '%s: %s')."
    % (TRAILER_KEY, APPROVER, TRAILER_KEY, APPROVER)
)


def check(repo, remote, shas):
    """Return (exit code, lines to print on stderr)."""
    commits = parse_log(read_log(repo, remote, shas))
    lines, blocked = [], False
    for c in commits:
        findings = judge(repo, c)
        if not findings:
            continue
        if approved(c):
            lines.append("gate-loosening: %s has %d finding(s), approved by %s: %s"
                         % (c.sha[:12], len(findings), TRAILER_KEY, APPROVER))
            continue
        blocked = True
        lines.extend(format_finding(c.sha, fd) for fd in findings)
    if blocked:
        lines.append(FOOTER)
    return (1 if blocked else 0), lines


def main(argv):
    ap = argparse.ArgumentParser(description="Block pushes whose commits loosen the verification gate.")
    ap.add_argument("--remote", default="origin", help="commits already on refs/remotes/<remote>/* are skipped")
    ap.add_argument("--repo", default=".", help="repository directory (default: current)")
    ap.add_argument("shas", nargs="+", help="commits or refs to check, with their unpushed ancestors")
    args = ap.parse_args(argv)
    if any(s.startswith("-") for s in args.shas):
        sys.stderr.write("gate_loosening: refusing an argument that looks like an option\n")
        return 2
    try:
        code, lines = check(args.repo, args.remote, args.shas)
    except Exception as e:  # fail closed: callers treat 2 as blocked
        sys.stderr.write("gate_loosening: internal error: %s\n" % e)
        return 2
    if lines:
        sys.stderr.buffer.write(("\n".join(lines) + "\n").encode("utf-8", "replace"))
        sys.stderr.flush()
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
