import { randomBytes } from "node:crypto";
import { execGit } from "./daemon-git.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { fromGit } from "./reported-path.js";

/**
 * The one reader for git questions a gate, a hold or a check asks (#322, #307, part of #317): what
 * a branch changes, where it left the base, what a path is at a commit, the commits it adds, what
 * the project tracks. A git failure is never read as "nothing": every answer is either `ok` with
 * what git said, or not, with why and what to do about it, and the failed answer has no `out` to
 * mistake for an empty one. A bad revision, a lock another git holds, a damaged object, git missing,
 * a timeout or a signal each come back as a failure with their own advice. Names come back as git
 * stores them (`-z`, no C-quoting), and paths are passed as literal names, never as patterns.
 *
 * Gate and decision code reads git only through here (test/git/gate-read-guard.test.ts).
 */

declare const gateRead: unique symbol;
/** How a git read failed: git missing, too slow, stopped by a signal, too much output, refused by Orchid, no repository, a lock held, or git's own error (a bad revision, a damaged object). */
export type FailureKind = "missing" | "timeout" | "signal" | "too-big" | "refused" | "no-repo" | "lock" | "error";

/** An answer from git, or why there is none. Branded: only this module makes one. */
export type GateRead<T> = ({ ok: true; out: T } | { ok: false; why: string; fix: string; kind: FailureKind }) & { readonly [gateRead]: true };

/**
 * An answer worked out from gate reads, by code outside this module: the same two shapes, unbranded.
 * A GateRead is one; a caller passes a failed read on as it is.
 */
export type Checked<T> = { ok: true; out: T } | { ok: false; why: string; fix: string; kind?: FailureKind };

const ok = <T>(out: T) => ({ ok: true, out }) as GateRead<T>;
const failed = <T>(why: string, fix: string, kind: FailureKind = "error") => ({ ok: false, why, fix, kind }) as GateRead<T>;
/** A failure carried over to an answer of another type. */
const pass = <T>(r: { why: string; fix: string; kind: FailureKind }) => failed<T>(r.why, r.fix, r.kind);

/** What to do when git's objects can't be read: a dropped object, or a branch fetched in part. */
export const REFETCH = "Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.";

/** The most of one file, or of one listing, Orchid reads into memory. */
export const GATE_READ_LIMIT = 64 * 1024 * 1024;

/** How long one gate read may take before it counts as failed (a lock that never clears, a hung disk). */
export const GATE_READ_TIMEOUT_MS = 5 * 60_000;
let timeoutMs = GATE_READ_TIMEOUT_MS;

/** For tests: a shorter timeout for gate reads, until the returned function puts it back. */
export function setGateReadTimeout(ms: number): () => void {
  const was = timeoutMs;
  timeoutMs = ms;
  return () => {
    timeoutMs = was;
  };
}

/** Every gate read: names unquoted, pathspecs literal. */
const READ = ["-c", "core.quotePath=false", "--literal-pathspecs"];

/** Why one git run failed, by cause, and what to do about it. */
interface Failure {
  kind: FailureKind;
  /** What happened, after the caller's own words for what failed: empty for a plain error, where those words say it. */
  cause: string;
  fix: string;
}

/** One git run: its output, its exit status when that is one the caller reads as an answer, or why it failed. */
type Run = { ok: true; out: string; status: number } | ({ ok: false } & Failure);

/** Why a git run failed: by how it ended and what it printed on stderr. */
export function failureOf(err: unknown): Failure {
  const e = err as NodeJS.ErrnoException & { status?: number | null; signal?: NodeJS.Signals | null; stderr?: string | Buffer };
  const stderr = String(e.stderr ?? "").split(GIT_OUTPUT).map((l) => l.trim()).find(Boolean) ?? "";
  if (e.code === "ENOENT") return { kind: "missing", cause: "git is not installed, or not on PATH", fix: "Install git, or put its folder on PATH for Orchid (then restart the daemon); Orchid tries again on its own." };
  if (e.code === "ETIMEDOUT") return { kind: "timeout", cause: `git took longer than ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}`, fix: "Check for a git that is stuck or a slow disk (another git holding a lock, a network folder); Orchid tries again on its own." };
  if (e.code === "ENOBUFS") return { kind: "too-big", cause: "git printed more than Orchid reads (64 MB)", fix: "Make the branch smaller (split it into PRs), or check it by hand; Orchid tries again on its own." };
  if (e.signal) return { kind: "signal", cause: `git was stopped (${e.signal})`, fix: "Something stopped git (the system ran low on memory, or a person or program ended it); Orchid tries again on its own." };
  if (e.status === undefined || e.status === null) return { kind: "refused", cause: `Orchid refused to run git (${String(e.message ?? err).split(GIT_OUTPUT)[0]})`, fix: "Fix what the refusal names; Orchid tries again on its own." };
  if (/\.lock\b/.test(stderr)) return { kind: "lock", cause: `another git holds a lock (${stderr})`, fix: "Wait for the other git to finish; if none is running, remove the .lock file it names. Orchid tries again on its own." };
  if (/not a git repository/i.test(stderr)) return { kind: "no-repo", cause: `there is no git repository there (${stderr})`, fix: "Run Orchid in the project's checkout, or recreate the worktree; Orchid tries again on its own." };
  return { kind: "error", cause: "", fix: REFETCH };
}

/** Run a read. `answers` lists exit statuses besides 0 that are answers, not failures (merge-base --is-ancestor's 1). */
function run(root: string, args: string[], answers: number[] = [], literal = true): Run {
  try {
    const out = execGit([...(literal ? READ : READ.filter((a) => a !== "--literal-pathspecs")), "-C", root, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: GATE_READ_LIMIT, timeout: timeoutMs, killSignal: "SIGKILL" });
    return { ok: true, out, status: 0 };
  } catch (err) {
    const e = err as { status?: number | null; signal?: string | null; code?: string; stdout?: string };
    if (typeof e.status === "number" && answers.includes(e.status) && !e.signal && !e.code) return { ok: true, out: String(e.stdout ?? ""), status: e.status };
    return { ok: false, ...failureOf(err) };
  }
}

/** The failed answer for a run: the caller's words for what failed, then the cause when it is not a plain git error. */
const fail = <T>(r: Failure, what: string) => failed<T>(r.cause ? `${what}: ${r.cause}` : what, r.fix, r.kind);

const short = (rev: string) => (/^[0-9a-f]{40}/.test(rev) ? rev.slice(0, 7) : rev);
/** The `to` side of a comparison, in words: the checkout, this branch (HEAD) or a commit. */
const side = (to: string | null) => (to === null ? "this checkout" : to === "HEAD" ? "this branch" : short(to));

/** The working tree, as the `to` side of a comparison: what the checkout holds now, committed or not. */
export const WORKTREE = null;

/**
 * The files that differ between `from` and `to`, no renames, by name as git stores it. With
 * `diff-tree`, not `diff`: Orchid's `git diff` runs with `--ignore-submodules=all` (NO_PROGRAMS in
 * src/git/safe.ts), which leaves a submodule link out of even a commit-to-commit listing, so a
 * branch adding one at `.claude` would list nothing. `diff-tree` compares the two trees' entries
 * only, never a submodule's insides, and lists every gitlink it changes.
 */
export function changedFiles(root: string, from: string, to: string): GateRead<string[]> {
  const r = run(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to, "--"]);
  if (!r.ok) return fail(r, `git could not list the files ${short(to)} changes since ${short(from)}`);
  return ok(r.out.split("\0").filter(Boolean));
}

/**
 * The files that differ between `from` and `to` (a commit, or WORKTREE for the checkout as it is),
 * no renames, keeping only the kinds of change `filter` names (`git diff --diff-filter`: A added,
 * M modified, D deleted, T type changed; lower case leaves a kind out). Against the working tree,
 * only files whose text differs: a file git's index merely thinks touched (a new mtime) is not
 * listed. For the quality gates and checks; a hold uses changedFiles.
 */
export function changes(root: string, from: string, to: string | typeof WORKTREE, filter?: string): GateRead<string[]> {
  const only = filter ? [`--diff-filter=${filter}`] : [];
  const r =
    to === WORKTREE
      ? // numstat compares the text, so a stat-only change drops out; -z leaves the name unquoted.
        run(root, ["diff-index", "-z", "--numstat", "--no-renames", ...only, from, "--"])
      : run(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", ...only, from, to, "--"]);
  if (!r.ok) return fail(r, `git could not list the files ${side(to)} changes since ${short(from)}`);
  const fields = r.out.split("\0");
  if (to !== WORKTREE) return ok(fields.filter(Boolean));
  // `<added>\t<deleted>\t<name>`, NUL-ended: the name is everything after the second tab.
  return ok(fields.filter(Boolean).map((f) => f.split("\t").slice(2).join("\t")));
}

/** A line a branch adds: its 1-based number in the new file, and the line as git printed it (CR and all; fileLines in src/text/lines.ts reads it as the file's lines). */
export interface AddedLine {
  line: number;
  raw: string;
}

/** A name in a patch header, as git prints it: C-quoted (`"b/a\tb"`) when it has a byte git escapes. */
function headerName(raw: string, prefix: string): string | undefined {
  if (!raw.startsWith('"')) return raw.startsWith(prefix) ? raw.slice(prefix.length) : undefined;
  const body = raw.slice(1, raw.lastIndexOf('"'));
  const bytes: number[] = [];
  const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const n = body[i + 1] ?? "";
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(esc[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  const name = Buffer.from(bytes).toString("utf8");
  return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
}

/**
 * The lines `to` (a commit, or WORKTREE) adds or changes since `from`, per file, as they read in the
 * new file; only `files` when given. A deleted file has none. `line` is the new file's line number.
 */
export function addedLines(root: string, from: string, to: string | typeof WORKTREE, files: string[] = []): GateRead<Map<string, AddedLine[]>> {
  const args = ["-p", "--unified=0", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];
  const r = to === WORKTREE ? run(root, ["diff-index", ...args, from, "--", ...files]) : run(root, ["diff-tree", "-r", ...args, from, to, "--", ...files]);
  if (!r.ok) return fail(r, `git could not show what ${side(to)} changes since ${short(from)}`);
  const out = new Map<string, AddedLine[]>();
  let file: string | undefined;
  let lineNo = 0;
  for (const l of r.out.split(GIT_OUTPUT)) {
    if (l.startsWith("diff --git ")) {
      file = undefined;
      continue;
    }
    if (l.startsWith("+++ ")) {
      file = headerName(l.slice(4), "b/");
      if (file !== undefined && !out.has(file)) out.set(file, []);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (file === undefined || l.startsWith("--- ")) continue;
    if (l.startsWith("+")) {
      out.get(file)!.push({ line: lineNo, raw: l.slice(1) });
      lineNo++;
    }
  }
  return ok(out);
}

/**
 * Whether `a` and `b` hold the same tree, by the tree objects' ids: every entry, a submodule link
 * included. The one way a decision asks "same files?" (a release takeover, a hold): Orchid's
 * `git diff` runs with `--ignore-submodules=all`, so `git diff --quiet` calls a tree plus a
 * gitlink at `.claude` equal (#317; guard in test/git/gate-read-guard.test.ts).
 */
export function sameTree(root: string, a: string, b: string): GateRead<boolean> {
  const tree = (rev: string) => run(root, ["rev-parse", "--verify", "--end-of-options", `${rev}^{tree}`]);
  const [ta, tb] = [tree(a), tree(b)];
  if (!ta.ok) return fail(ta, `git could not read the trees of ${short(a)} and ${short(b)}`);
  if (!tb.ok) return fail(tb, `git could not read the trees of ${short(a)} and ${short(b)}`);
  const [ida, idb] = [ta.out.split(GIT_OUTPUT)[0], tb.out.split(GIT_OUTPUT)[0]];
  if (!ida || !idb) return failed(`git could not read the trees of ${short(a)} and ${short(b)}`, REFETCH);
  return ok(ida === idb);
}

/**
 * The commit `rev` names, or undefined only when git confirms there is no such ref or revision
 * (`rev-parse --verify --quiet` exits 1 and prints nothing). A ref to an object git can't read, a
 * ref to something not a commit, or any other failure is not ok.
 */
export function commitAt(root: string, rev: string): GateRead<string | undefined> {
  const named = run(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev], [1]);
  if (!named.ok) return fail(named, `git could not read ${short(rev)}`);
  if (named.status === 1) return named.out.trim() ? failed(`git could not read ${short(rev)}`, REFETCH) : ok(undefined);
  const commit = run(root, ["rev-parse", "--verify", "--end-of-options", `${named.out.split(GIT_OUTPUT)[0]}^{commit}`]);
  if (!commit.ok) return fail(commit, `git could not read the commit ${short(rev)} names`);
  const sha = commit.out.split(GIT_OUTPUT)[0] ?? "";
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? ok(sha) : failed(`git could not read the commit ${short(rev)} names`, REFETCH);
}

/**
 * Where `head` left the base: the merge base with the first of `refs` that exists. Undefined when
 * none exists, or `head` shares no history with any (merge-base exits 1). A ref that exists but
 * can't be read, or a merge base git can't work out (exit 128, a timeout, git missing), is not ok:
 * a gate that compares with the base can't tell what the branch changed.
 */
export function mergeBase(root: string, refs: string[], head = "HEAD"): GateRead<string | undefined> {
  for (const ref of refs) {
    const at = commitAt(root, ref);
    if (!at.ok) return pass(at);
    if (at.out === undefined) continue;
    const r = run(root, ["merge-base", "--end-of-options", head, at.out], [1]);
    if (!r.ok) return fail(r, `git could not find where ${short(head)} left ${ref.replace(/^refs\/(heads|remotes)\//, "")}`);
    if (r.status === 1) continue;
    const sha = r.out.split(GIT_OUTPUT)[0] ?? "";
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return failed(`git could not find where ${short(head)} left ${ref}`, REFETCH);
    return ok(sha);
  }
  return ok(undefined);
}

/** Whether `a` is `b` or in its history: merge-base --is-ancestor's 0 or 1. Any other end is not ok. */
export function isAncestor(root: string, a: string, b: string): GateRead<boolean> {
  const r = run(root, ["merge-base", "--is-ancestor", "--end-of-options", a, b], [1]);
  if (!r.ok) return fail(r, `git could not tell whether ${short(a)} is on ${short(b)}`);
  return ok(r.status === 0);
}

/** The commits on `head`'s first-parent line that `base` doesn't have, newest first. */
export function firstParentOnly(root: string, head: string, base: string): GateRead<string[]> {
  const r = run(root, ["rev-list", "--first-parent", "--end-of-options", head, `^${base}`, "--"]);
  if (!r.ok) return fail(r, `git could not list the commits ${short(head)} adds to ${short(base)}`);
  return ok(r.out.split(GIT_OUTPUT).filter(Boolean));
}

/** The checkout's top folder, in the spelling of the paths Orchid builds (fromGit). */
export function topLevel(root: string): GateRead<string> {
  const r = run(root, ["rev-parse", "--show-toplevel"]);
  const top = r.ok ? fromGit(r.out.split(GIT_OUTPUT)[0] ?? "") : "";
  if (!r.ok) return fail(r, "git could not find this checkout's top folder");
  return top ? ok(top) : failed("git could not find this checkout's top folder", "Run Orchid in the project's checkout; Orchid tries again on its own.");
}

/**
 * The text of the change from `from` to `to` in `paths`: the patch (full blob ids, binary as data,
 * so it binds the exact contents) or the stat, read with diff-tree like changedFiles.
 */
export function treeDiff(root: string, from: string, to: string, paths: string[], form: "patch" | "stat"): GateRead<string> {
  const how = form === "patch" ? ["-p", "--full-index", "--binary", "--no-ext-diff", "--no-textconv"] : ["--stat"];
  const r = run(root, ["diff-tree", "-r", ...how, "--no-renames", from, to, "--", ...paths]);
  if (!r.ok) return fail(r, `git could not show what ${side(to)} changes in ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", ..." : ""}`);
  return ok(r.out);
}

/** The full name of the branch HEAD is on in `root` (`refs/heads/...`, never shortened, which a tag of the same name would make ambiguous), or undefined when HEAD is detached (symbolic-ref exits 1). */
export function currentBranch(root: string): GateRead<string | undefined> {
  const r = run(root, ["symbolic-ref", "--quiet", "HEAD"], [1]);
  if (!r.ok) return fail(r, "git could not tell which branch this checkout is on");
  return ok(r.status === 1 ? undefined : r.out.split(GIT_OUTPUT)[0] || undefined);
}

/** What the symbolic ref `ref` points at, or undefined when it is not a symbolic ref (symbolic-ref exits 1). */
export function symbolicTarget(root: string, ref: string): GateRead<string | undefined> {
  const r = run(root, ["symbolic-ref", "--quiet", "--end-of-options", ref], [1]);
  if (!r.ok) return fail(r, `git could not tell whether ${ref} is a symbolic ref`);
  return ok(r.status === 1 ? undefined : r.out.split(GIT_OUTPUT)[0] || undefined);
}

/** Whether the tracked files in `root` are as HEAD has them (untracked files aside). */
export function trackedClean(root: string): GateRead<boolean> {
  const r = run(root, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  if (!r.ok) return fail(r, "git could not tell whether this checkout has changes");
  return ok(r.out === "");
}

/** The URL of the remote `name`, or undefined when there is no such remote (`remote get-url` exits 2). */
export function remoteUrl(root: string, name: string): GateRead<string | undefined> {
  const r = run(root, ["remote", "get-url", "--", name], [2]);
  if (!r.ok) return fail(r, `git could not read the remote ${name}`);
  return ok(r.status === 2 ? undefined : r.out.split(GIT_OUTPUT)[0] || undefined);
}

/** The files under `rel` (a file or a folder; "." for all) in `rev`'s tree, by name as git stores them. */
export function treeFiles(root: string, rev: string, rel: string): GateRead<string[]> {
  const r = run(root, ["ls-tree", "-r", "-z", "--name-only", "--end-of-options", rev, "--", rel]);
  if (!r.ok) return fail(r, `git could not list ${rel} at ${short(rev)}`);
  return ok(r.out.split("\0").filter(Boolean));
}

/** The remote-tracking branches whose history holds `sha`. */
export function remoteBranchesWith(root: string, sha: string): GateRead<string[]> {
  const r = run(root, ["for-each-ref", "--format=%(refname)", "--contains", sha, "refs/remotes/"]);
  if (!r.ok) return fail(r, `git could not tell which remote branches hold ${short(sha)}`);
  return ok(r.out.split(GIT_OUTPUT).filter(Boolean));
}

/** A commit in a range: its id, its committer time (seconds), its whole message, and (when asked) the files it changes. */
export interface Commit {
  sha: string;
  time: number;
  body: string;
  files: string[];
}

/**
 * The commits in `from..to` (all of `to`'s history when `from` is undefined), newest first, each
 * with its message; with `files`, the names it changes (merges list none); with `paths`, only
 * commits that change one of them, read as globs only when `glob` says so. Read with -z and a
 * marker no commit can know in advance, so a message or a file name can't make one commit read as
 * two, or hide one.
 */
export function commits(root: string, from: string | undefined, to: string, o: { files?: boolean; noMerges?: boolean; max?: number; since?: string; paths?: string[]; glob?: boolean } = {}): GateRead<Commit[]> {
  const mark = `@orchid-${randomBytes(12).toString("hex")}@`;
  const args = [
    ...(o.glob ? ["--glob-pathspecs"] : []),
    "log",
    "-z",
    "--no-color",
    "--no-decorate",
    `--format=${mark}%H%x00%ct%x00%B%x00`,
    ...(o.files ? ["--name-only", "--no-renames"] : []),
    ...(o.noMerges ? ["--no-merges"] : []),
    ...(o.max ? [`--max-count=${o.max}`] : []),
    ...(o.since ? [`--since=${o.since}`] : []),
    "--end-of-options",
    from ? `${from}..${to}` : to,
    "--",
    ...(o.paths ?? []),
  ];
  const r = run(root, args, [], !o.glob);
  const range = from ? ` since ${short(from)}` : "";
  if (!r.ok) return fail(r, `git could not read the commits ${side(to)} adds${range}`);
  const out: Commit[] = [];
  for (const chunk of r.out.split(mark).slice(1)) {
    const [sha = "", time = "", body, ...rest] = chunk.split("\0");
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) || !/^\d+$/.test(time) || body === undefined) return failed(`git's list of the commits ${side(to)} adds${range} could not be read`, REFETCH);
    out.push({ sha, time: Number(time), body, files: rest.map((f) => f.replace(/^\n/, "")).filter(Boolean) });
  }
  return ok(out);
}

/** The files git tracks in the checkout at `root` (`ls-files`), by name as git stores them. */
export function trackedFiles(root: string, ...pathspecs: string[]): GateRead<string[]> {
  const r = run(root, ["ls-files", "-z", "--", ...pathspecs]);
  if (!r.ok) return fail(r, "git could not list the files this checkout tracks");
  return ok(r.out.split("\0").filter(Boolean));
}

/** What a path is at a commit: no entry, a regular file (with its text), or another kind of entry. */
export type Entry = { kind: "absent" } | { kind: "file"; text: string } | { kind: "other"; what: string };

const KINDS: Record<string, string> = { "160000": "a submodule link", "040000": "a folder", "120000": "a symlink" };

/**
 * The entry at `file` in `rev`: absent only when git lists `rev` and confirms no such entry; a
 * regular file (mode 100644 or 100755) with its text; any other mode (a submodule link, a folder,
 * a symlink) by what it is, unread. Not ok when git can't list or show it, or it is too big to read.
 * `side` says whether `rev` is the branch or the base it would land on: the advice for a file too
 * big to read differs, since the branch can't shrink the base's copy.
 */
export function blobAt(root: string, rev: string, file: string, side: "branch" | "base" = "branch"): GateRead<Entry> {
  const listed = run(root, ["ls-tree", "-z", "-l", `${rev}^{commit}`, "--", file]);
  if (!listed.ok) return fail(listed, `git could not list ${short(rev)}`);
  // `<mode> SP <type> SP <object> SP+ <size>\t<name>`, NUL-ended: only the exact name counts.
  const line = listed.out.split("\0").find((l) => l.slice(l.indexOf("\t") + 1) === file);
  if (!line) return ok({ kind: "absent" });
  const [mode, , oid, size] = line.slice(0, line.indexOf("\t")).split(/ +/);
  if (mode !== "100644" && mode !== "100755") return ok({ kind: "other", what: KINDS[mode ?? ""] ?? `an entry of mode ${mode}` });
  if (Number(size) > GATE_READ_LIMIT) {
    const fix =
      side === "base"
        ? `${file} is that big on the base, so the branch can't change it: make it smaller on the base, or merge the PR yourself with \`orchid stream merge\`.`
        : `Take ${file} out of the branch or make it smaller; Orchid tries again on its own.`;
    return failed(`${file} at ${short(rev)} is larger than Orchid reads (64 MB)`, fix);
  }
  // By the object id just listed: the name is never parsed again.
  const text = run(root, ["cat-file", "blob", oid!]);
  if (!text.ok) return fail(text, `git could not show ${file} at ${short(rev)}`);
  return ok({ kind: "file", text: text.out });
}
