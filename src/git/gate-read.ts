import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { runGit } from "./daemon-git.js";
import type { Checked, Failure, FailureKind } from "./process.js";
import { gitsStarted, REFETCH } from "./process.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { fromGit } from "./reported-path.js";
import { EXCLUDE_ORCHID } from "./own-state.js";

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
export type { Checked, FailureKind } from "./process.js";
export { failureOf, REFETCH } from "./process.js";

/** An answer from git, or why there is none. Branded: only this module makes one. */
export type GateRead<T> = ({ ok: true; out: T } | { ok: false; why: string; fix: string; kind: FailureKind }) & { readonly [gateRead]: true };

const ok = <T>(out: T) => ({ ok: true, out }) as GateRead<T>;
const failed = <T>(why: string, fix: string, kind: FailureKind = "error") => ({ ok: false, why, fix, kind }) as GateRead<T>;
/** A failure carried over to an answer of another type. */
const pass = <T>(r: { why: string; fix: string; kind: FailureKind }) => failed<T>(r.why, r.fix, r.kind);

/** The most of one file, or of one listing, Orchid reads into memory. */
export const GATE_READ_LIMIT = 64 * 1024 * 1024;

/** How long one gate read may take before it counts as failed (a lock that never clears, a hung disk). */
export const GATE_READ_TIMEOUT_MS = 5 * 60_000;
/** The timeout gate reads use: a setting (tests shorten it), not a remembered answer. */
const settings: { timeoutMs: number } = { timeoutMs: GATE_READ_TIMEOUT_MS };

/** For tests: a shorter timeout for gate reads, until the returned function puts it back. */
export function setGateReadTimeout(ms: number): () => void {
  const was = settings.timeoutMs;
  settings.timeoutMs = ms;
  return () => {
    settings.timeoutMs = was;
  };
}

/** Every gate read: names unquoted, pathspecs literal. */
const READ = ["-c", "core.quotePath=false", "--literal-pathspecs"];

/** One git run: its output, its exit status when that is one the caller reads as an answer, or why it failed. */
type Run = { ok: true; out: string; status: number } | ({ ok: false } & Failure);

/**
 * Run a read, through the one git runner (runGit, src/git/daemon-git.ts). `answers` lists exit
 * statuses besides 0 that can be answers, not failures (merge-base --is-ancestor's 1). One counts
 * only when git printed nothing on stderr but advice (`hint:`) and the lines `quiet` matches: a
 * status that comes with a warning ("ignoring broken ref") is a failure, never the clean "no" (#322
 * review). Callers prove the "no" further where git can't (refAbsent, notShallow).
 */
function run(root: string, args: string[], answers: number[] = [], literal = true, quiet?: RegExp, input?: string): Run {
  const key = JSON.stringify([root, args, answers, literal, quiet?.source, input]);
  // Any git started since the last read here may have been a write: nothing read before it is used again.
  if (shared && shared.gits !== gitsStarted()) shared.reads.clear();
  const known = shared?.reads.get(key);
  if (known) return known;
  const r = runGit([...(literal ? READ : READ.filter((a) => a !== "--literal-pathspecs")), "-C", root, ...args], { cwd: root, maxBuffer: GATE_READ_LIMIT, timeout: settings.timeoutMs, answers, quiet, input });
  if (shared) {
    // Only answers are shared: a failure (a lock, a timeout) is asked again.
    if (r.ok) shared.reads.set(key, r);
    shared.gits = gitsStarted();
  }
  return r.ok ? r : { ok: false, kind: r.kind, cause: r.cause, fix: r.fix };
}

/** The reads of the sharedReads call running now, and the git count after the last of them. */
let shared: { reads: Map<string, Run>; gits: number } | undefined;

/**
 * Run `fn` with each read answered by git once (#662): the done gates each work out the branch's
 * base and changes, and the same read asked again inside `fn` gets the first answer. Kept for this
 * call only, and dropped as soon as any other git starts (a commit, a merge, a fetch, a checkout
 * may move what was read): a read after a write is asked of git again. A call inside another shares
 * the outer one's reads.
 */
export function sharedReads<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
  if (shared) return fn();
  shared = { reads: new Map(), gits: gitsStarted() };
  try {
    const out = fn();
    // Synchronous only: the call would end at the first await, and the reads after it would not be shared.
    if (typeof (out as { then?: unknown } | null)?.then === "function") throw new Error("sharedReads takes a synchronous function: reads after an await would not be shared.");
    return out;
  } finally {
    shared = undefined;
  }
}

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const unproven = <T>(what: string) => failed<T>(`${what}, and Orchid can't confirm it is really absent`, "Check the ref with `git for-each-ref` and `git fsck` (a damaged or unreadable ref file, or a broken packed-refs); Orchid tries again on its own.");

/**
 * Whether the full ref name `ref` is truly absent: git's own "no such ref" (rev-parse exit 1) is
 * taken only when Orchid knows how this repository stores refs (`rev-parse --show-ref-format`) and
 * has read that store itself. git reads a ref it can't read as missing, and an agent can write the
 * refs folder. For "files": no loose file at the ref's path (garbage, unreadable or a folder), no
 * packed-refs line for it, and packed-refs readable. For "reftable": tables.list and every table it
 * names readable. Any other format, or for-each-ref listing the ref or failing, is not ok.
 */
function refAbsent(root: string, ref: string): GateRead<true> {
  const listed = run(root, ["for-each-ref", "--format=%(refname)", "--end-of-options", ref]);
  if (!listed.ok) return fail(listed, `git could not list ${ref}`);
  if (listed.out.trim()) return unproven(`${ref} is listed but can't be read`);
  const format = run(root, ["rev-parse", "--show-ref-format"]);
  if (!format.ok) return fail(format, "git could not say how this repository stores its refs");
  const kind = format.out.trim();
  if (kind === "files") return filesAbsent(root, ref);
  if (kind === "reftable") return reftableReadable(root, ref);
  return unproven(`${ref} is in a ref store Orchid doesn't know ("${kind}")`);
}

/** The path git keeps `name` at (rev-parse --git-path), absolute. */
function gitPath(root: string, name: string): GateRead<string> {
  const where = run(root, ["rev-parse", "--git-path", name]);
  if (!where.ok) return fail(where, `git could not find where ${name} is kept`);
  return ok(path.resolve(root, where.out.split(GIT_OUTPUT)[0] ?? ""));
}

/** lstat's answer: the entry, undefined when nothing is there, or the error that stopped the look. */
function entryAt(file: string): { kind: "none" } | { kind: "file" | "folder" | "other" } | { kind: "error"; message: string } {
  try {
    const st = lstatSync(file);
    return { kind: st.isFile() ? "file" : st.isDirectory() ? "folder" : "other" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "none" } : { kind: "error", message: (err as Error).message };
  }
}

/** The "files" ref store: nothing of `ref` loose or packed, and both places readable. */
function filesAbsent(root: string, ref: string): GateRead<true> {
  const loose = gitPath(root, ref);
  if (!loose.ok) return pass(loose);
  const at = entryAt(loose.out);
  if (at.kind === "error") return unproven(`${ref} can't be looked for (${at.message})`);
  if (at.kind === "folder") return unproven(`${ref} is a folder in the refs store, where git expects a ref file`);
  if (at.kind !== "none") return unproven(`${ref} has a file git can't read`);
  const packedAt = gitPath(root, "packed-refs");
  if (!packedAt.ok) return pass(packedAt);
  const p = entryAt(packedAt.out);
  if (p.kind === "none") return ok(true);
  if (p.kind !== "file") return unproven(`packed-refs can't be read (${p.kind === "error" ? p.message : `it is not a file`})`);
  let packed: string;
  try {
    packed = readRegularFile(packedAt.out, PROJECT_FILE_MAX);
  } catch (err) {
    return unproven(`packed-refs can't be read (${(err as Error).message})`);
  }
  if (packed.split(GIT_OUTPUT).some((l) => !l.startsWith("#") && !l.startsWith("^") && l.slice(l.indexOf(" ") + 1).replace(/\r$/, "") === ref)) return unproven(`${ref} is in packed-refs but can't be read`);
  return ok(true);
}

/**
 * The "reftable" ref store: each stack (the repository's, and a linked worktree's own) has a
 * readable tables.list, and every table it names is readable. Then git's "no such ref" is its read
 * of every table, not of the ones it could open.
 */
function reftableReadable(root: string, ref: string): GateRead<true> {
  const dirs: string[] = [];
  for (const which of ["--git-common-dir", "--git-dir"]) {
    const r = run(root, ["rev-parse", "--path-format=absolute", which]);
    if (!r.ok) return fail(r, "git could not find this repository's folder");
    dirs.push(path.join(fromGit(r.out.split(GIT_OUTPUT)[0] ?? ""), "reftable"));
  }
  const [common, own] = dirs as [string, string];
  const stacks = [common, ...(own !== common && entryAt(own).kind !== "none" ? [own] : [])];
  for (const stack of stacks) {
    let list: string;
    try {
      list = readRegularFile(path.join(stack, "tables.list"), PROJECT_FILE_MAX);
    } catch (err) {
      return unproven(`${ref} can't be looked for: the ref table list ${path.join(stack, "tables.list")} can't be read (${(err as Error).message})`);
    }
    for (const table of list.split(GIT_OUTPUT).map((l) => l.trim()).filter(Boolean)) {
      const file = path.join(stack, table);
      if (table.includes("/") || table.includes("\\") || entryAt(file).kind !== "file") return unproven(`${ref} can't be looked for: the ref table ${file} is missing or not a file`);
      try {
        closeSync(openSync(file, "r"));
      } catch (err) {
        return unproven(`${ref} can't be looked for: the ref table ${file} can't be read (${(err as Error).message})`);
      }
    }
  }
  return ok(true);
}

/** Not ok in a shallow repository, where history is cut and "no common ancestor" or "not on it" is not proven. */
function notShallow(root: string): GateRead<true> {
  const r = run(root, ["rev-parse", "--is-shallow-repository"]);
  if (!r.ok) return fail(r, "git could not tell whether this repository's history is complete");
  if (r.out.trim() === "false") return ok(true);
  return failed("this repository is a shallow clone, so git can't see all of its history", "Fetch the full history (`git fetch --unshallow`); Orchid tries again on its own.");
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

/** The tree `rev` (a full commit id) holds, read from the commit itself (replace refs and grafts are off for Orchid's git). */
export function treeOf(root: string, rev: string): GateRead<string> {
  const r = run(root, ["rev-parse", "--verify", "--end-of-options", `${rev}^{tree}`]);
  if (!r.ok) return fail(r, `git could not read the tree of ${short(rev)}`);
  const id = r.out.split(GIT_OUTPUT)[0] ?? "";
  return FULL_SHA.test(id) ? ok(id) : failed(`git could not read the tree of ${short(rev)}`, REFETCH);
}

/**
 * The commit `rev` names, or undefined only when its absence is proven: a full ref name (or HEAD
 * on an unborn branch) git can't resolve and that nothing on disk holds (refAbsent), or `X^1` of a
 * root commit. A full commit id whose object is missing is not ok here (a damaged repository);
 * hasObject asks whether one was ever fetched. Any other revision git can't resolve, a ref to an object git can't read, a ref to
 * something not a commit, or any other failure is not ok.
 */
export function commitAt(root: string, rev: string): GateRead<string | undefined> {
  const named = run(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev], [1]);
  if (!named.ok) return fail(named, `git could not read ${short(rev)}`);
  if (named.status === 1) {
    if (named.out.trim()) return failed(`git could not read ${short(rev)}`, REFETCH);
    return absent(root, rev);
  }
  const commit = run(root, ["rev-parse", "--verify", "--end-of-options", `${named.out.split(GIT_OUTPUT)[0]}^{commit}`]);
  if (!commit.ok) return fail(commit, `git could not read the commit ${short(rev)} names`);
  const sha = commit.out.split(GIT_OUTPUT)[0] ?? "";
  return FULL_SHA.test(sha) ? ok(sha) : failed(`git could not read the commit ${short(rev)} names`, REFETCH);
}

/** `rev` resolved to nothing: undefined when that is proven, else not ok. */
function absent(root: string, rev: string): GateRead<string | undefined> {
  if (rev.startsWith("refs/")) {
    const gone = refAbsent(root, rev);
    return gone.ok ? ok(undefined) : pass(gone);
  }
  if (rev === "HEAD") {
    // An unborn branch: HEAD names a branch that is proven absent.
    const target = run(root, ["symbolic-ref", "--quiet", "HEAD"]);
    if (!target.ok) return fail(target, "git could not read HEAD");
    const ref = target.out.split(GIT_OUTPUT)[0] ?? "";
    const gone = ref.startsWith("refs/") ? refAbsent(root, ref) : unproven<true>("HEAD names nothing");
    return gone.ok ? ok(undefined) : pass(gone);
  }
  const parent = /^(.+)\^1$/.exec(rev);
  if (parent) {
    // The parent of a root commit: the commit itself is read, and has no parent.
    const line = run(root, ["rev-list", "--parents", "-n", "1", "--end-of-options", `${parent[1]}^{commit}`, "--"]);
    if (!line.ok) return fail(line, `git could not read ${short(parent[1]!)}`);
    const ids = line.out.trim().split(" ");
    return ids.length === 1 && FULL_SHA.test(ids[0]!) ? ok(undefined) : failed(`git could not read ${short(rev)}`, REFETCH);
  }
  return unproven(`git could not find ${short(rev)}`);
}

/** Whether this repository holds the object `id` (a full id): cat-file -e's 0, or its silent 1. */
export function hasObject(root: string, id: string): GateRead<boolean> {
  if (!FULL_SHA.test(id)) return failed(`${short(id)} is not a full commit id`, REFETCH);
  const r = run(root, ["cat-file", "-e", "--end-of-options", id], [1]);
  if (!r.ok) return fail(r, `git could not tell whether it has ${short(id)}`);
  return ok(r.status === 0);
}

/**
 * Where `head` left the base: the merge base with the first of `refs` that exists. Undefined when
 * none exists (proven, commitAt), or `head` shares no history with any (merge-base exits 1 in a
 * repository whose history is whole). A ref that exists but can't be read, a shallow clone, or a
 * merge base git can't work out (exit 128, a timeout, git missing) is not ok: a gate that compares
 * with the base can't tell what the branch changed.
 */
export function mergeBase(root: string, refs: string[], head = "HEAD"): GateRead<string | undefined> {
  for (const ref of refs) {
    const at = commitAt(root, ref);
    if (!at.ok) return pass(at);
    if (at.out === undefined) continue;
    const r = run(root, ["merge-base", "--end-of-options", head, at.out], [1]);
    if (!r.ok) return fail(r, `git could not find where ${short(head)} left ${ref.replace(/^refs\/(heads|remotes)\//, "")}`);
    if (r.status === 1) {
      const whole = notShallow(root);
      if (!whole.ok) return pass(whole);
      continue;
    }
    const sha = r.out.split(GIT_OUTPUT)[0] ?? "";
    if (!FULL_SHA.test(sha)) return failed(`git could not find where ${short(head)} left ${ref}`, REFETCH);
    return ok(sha);
  }
  return ok(undefined);
}

/** Whether `a` is `b` or in its history: merge-base --is-ancestor's 0 or 1. Any other end is not ok. */
export function isAncestor(root: string, a: string, b: string): GateRead<boolean> {
  const r = run(root, ["merge-base", "--is-ancestor", "--end-of-options", a, b], [1]);
  if (!r.ok) return fail(r, `git could not tell whether ${short(a)} is on ${short(b)}`);
  if (r.status === 1) {
    // "Not on it" is proven only where the history is whole.
    const whole = notShallow(root);
    if (!whole.ok) return pass(whole);
  }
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

/**
 * A branch of `root` that has commits, local first, then a remote's (never a remote's HEAD), or
 * undefined when the repository has none (a new one). For HEAD on a branch with no commits: a
 * commit there would start an unrelated history when one exists (#489).
 */
export function branchWithCommits(root: string): GateRead<string | undefined> {
  const r = run(root, ["for-each-ref", "--count=20", "--format=%(refname)", "refs/heads", "refs/remotes"]);
  if (!r.ok) return fail(r, "git could not list this repository's branches");
  return ok(r.out.split(GIT_OUTPUT).find((ref) => ref && !ref.endsWith("/HEAD")));
}

/**
 * Whether git can commit in `root` as things are (#489): `git var` works out the author and the
 * committer the way a commit does (config, the environment, then the machine's user and host
 * name), so it fails exactly where a commit would. False only on git's own identity error; any
 * other failure is not ok.
 */
export function canCommit(root: string): GateRead<boolean> {
  for (const who of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const r = run(root, ["var", who]);
    if (!r.ok && r.kind === "no-identity") return ok(false);
    if (!r.ok) return fail(r, "git could not tell who a commit here would be by");
  }
  return ok(true);
}

/** Whether the tracked files in `root` are as HEAD has them (untracked files aside). */
export function trackedClean(root: string): GateRead<boolean> {
  const r = run(root, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  if (!r.ok) return fail(r, "git could not tell whether this checkout has changes");
  return ok(r.out === "");
}

/**
 * Whether the checkout at `root` has no uncommitted change to a tracked or untracked (not ignored)
 * file outside Orchid's own `.orchid/` folder.
 */
export function treeClean(root: string): GateRead<boolean> {
  const r = run(root, ["status", "--porcelain", "-z", "--", ":(top)", EXCLUDE_ORCHID], [], false);
  if (!r.ok) return fail(r, "git could not tell whether this checkout has uncommitted changes");
  return ok(r.out === "");
}

/**
 * The ignored files named `.env` or `.env.*` at any depth in the checkout at `place` (#622): what
 * Orchid never removes with a clone, as git there (the place's mirror) ignores them.
 */
export function ignoredSecrets(place: string): GateRead<string[]> {
  const r = run(place, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"]);
  if (!r.ok) return fail(r, `git could not list the ignored files in ${place}`);
  return ok(r.out.split("\0").filter((f) => /^\.env(\..*)?$/.test(f.split("/").at(-1) ?? "")));
}

/** The URL of the remote `name`, or undefined when there is no such remote (`remote get-url` exits 2). */
export function remoteUrl(root: string, name: string): GateRead<string | undefined> {
  const r = run(root, ["remote", "get-url", "--", name], [2], true, /^error: No such remote /);
  if (!r.ok) return fail(r, `git could not read the remote ${name}`);
  return ok(r.status === 2 ? undefined : r.out.split(GIT_OUTPUT)[0] || undefined);
}

/** The files under `rel` (a file or a folder; "." for all) in `rev`'s tree, by name as git stores them. */
export function treeFiles(root: string, rev: string, rel: string): GateRead<string[]> {
  const r = run(root, ["ls-tree", "-r", "-z", "--name-only", "--end-of-options", rev, "--", rel]);
  if (!r.ok) return fail(r, `git could not list ${rel} at ${short(rev)}`);
  return ok(r.out.split("\0").filter(Boolean));
}

/** The parents of the commit `rev`, first parent first: none for a root commit. */
export function parentsOf(root: string, rev: string): GateRead<string[]> {
  const r = run(root, ["rev-list", "--parents", "-n", "1", "--end-of-options", `${rev}^{commit}`, "--"]);
  if (!r.ok) return fail(r, `git could not read the parents of ${short(rev)}`);
  const ids = (r.out.split(GIT_OUTPUT)[0] ?? "").trim().split(" ");
  if (!ids.every((id) => FULL_SHA.test(id))) return failed(`git could not read the parents of ${short(rev)}`, REFETCH);
  return ok(ids.slice(1));
}

/** The remote-tracking branches whose history holds `sha`. */
export function remoteBranchesWith(root: string, sha: string): GateRead<string[]> {
  const r = run(root, ["for-each-ref", "--format=%(refname)", "--contains", sha, "refs/remotes/"]);
  if (!r.ok) return fail(r, `git could not tell which remote branches hold ${short(sha)}`);
  return ok(r.out.split(GIT_OUTPUT).filter(Boolean));
}

/** A commit in a range: its id, its parents' ids, its committer time (seconds), its whole message, and (when asked) the files it changes. */
export interface Commit {
  sha: string;
  parents: string[];
  time: number;
  body: string;
  files: string[];
}

/**
 * The commits in `from..to` (all of `to`'s history when `from` is undefined), newest first, each
 * with its message; with `files`, the names it changes (merges list none, or with `mergeFiles` the
 * ones that differ from every parent: a conflict resolved by hand). Read with -z and a
 * marker no commit can know in advance, so a message or a file name can't make one commit read as
 * two, or hide one.
 */
export function commits(root: string, from: string | undefined, to: string, o: { files?: boolean; mergeFiles?: boolean; noMerges?: boolean; max?: number; since?: string } = {}): GateRead<Commit[]> {
  const mark = `@orchid-${randomBytes(12).toString("hex")}@`;
  const args = [
    "log",
    "-z",
    "--no-color",
    "--no-decorate",
    `--format=${mark}%H%x00%P%x00%ct%x00%B%x00`,
    ...(o.files ? ["--name-only", "--no-renames"] : []),
    ...(o.mergeFiles ? ["--diff-merges=combined"] : []),
    ...(o.noMerges ? ["--no-merges"] : []),
    ...(o.max ? [`--max-count=${o.max}`] : []),
    ...(o.since ? [`--since=${o.since}`] : []),
    "--end-of-options",
    from ? `${from}..${to}` : to,
    "--",
  ];
  const r = run(root, args);
  const range = from ? ` since ${short(from)}` : "";
  if (!r.ok) return fail(r, `git could not read the commits ${side(to)} adds${range}`);
  const out: Commit[] = [];
  for (const chunk of r.out.split(mark).slice(1)) {
    const [sha = "", parents = "", time = "", body, ...rest] = chunk.split("\0");
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) || !/^\d+$/.test(time) || body === undefined) return failed(`git's list of the commits ${side(to)} adds${range} could not be read`, REFETCH);
    out.push({ sha, parents: parents.split(" ").filter(Boolean), time: Number(time), body, files: rest.map((f) => f.replace(/^\n/, "")).filter(Boolean) });
  }
  return ok(out);
}

/** The files git tracks in the checkout at `root` (`ls-files`), by name as git stores them. */
export function trackedFiles(root: string, ...pathspecs: string[]): GateRead<string[]> {
  const r = run(root, ["ls-files", "-z", "--", ...pathspecs]);
  if (!r.ok) return fail(r, "git could not list the files this checkout tracks");
  return ok(r.out.split("\0").filter(Boolean));
}

/** The object id and size of those of `files` that are files at the commit `rev`, from one git however many there are. A name with a line break can't be asked about, so it is never among them. */
export function blobIds(root: string, rev: string, files: readonly string[]): GateRead<Map<string, { oid: string; size: number }>> {
  const asked = files.filter((f) => !/[\r\n]/.test(f));
  const r = run(root, ["cat-file", "--batch-check"], [], true, undefined, asked.map((f) => `${rev}:${f}\n`).join(""));
  if (!r.ok) return fail(r, `git could not list ${short(rev)}`);
  const lines = r.out.split(GIT_OUTPUT);
  if (asked.some((_, i) => !lines[i])) return failed(`git's list of files at ${short(rev)} could not be read`, REFETCH);
  return ok(new Map(asked.flatMap((f, i) => {
    const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(lines[i]!);
    return m ? [[f, { oid: m[1]!, size: Number(m[2]) }] as const] : [];
  })));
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

/** git's empty tree in each object format: always known to git, never written. */
const EMPTY_TREES: Record<string, string> = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** The empty tree's id in this repository's object format (`rev-parse --show-object-format`). Not ok for a format Orchid doesn't know. */
export function emptyTree(root: string): GateRead<string> {
  const r = run(root, ["rev-parse", "--show-object-format"]);
  if (!r.ok) return fail(r, "git could not say how this repository names its objects");
  const format = r.out.trim();
  const tree = EMPTY_TREES[format];
  return tree ? ok(tree) : failed(`this repository names its objects with ${format}, which Orchid doesn't know`, "Orchid judges conflicts by the files PRs share here.");
}

/**
 * The paths where merging `a` and `b` conflicts, by name, empty when they merge cleanly
 * (`merge-tree --write-tree`, #429). It writes the merged tree's objects, never a ref, the index
 * or the checkout. Attributes come from the empty tree `empty` (emptyTree; `--attr-source`, git 2.40), so the
 * checkout's .gitattributes can't pick a merge driver or change the result; `$GIT_DIR/info/attributes`
 * and core.attributesFile, the owner's, still apply. Every driver config defines is switched off
 * for this merge (noDrivers): a path one would merge conflicts, and the program never runs. The
 * caller refuses a pair whose drivers it can see first (mergeInputs), and counts a path a head's
 * own attributes keep from a text merge as a conflict. Not ok when git can't merge them (an unknown commit, a lock, a
 * timeout) or is too old for `--write-tree` (2.38) or `--attr-source` (2.40), which git refuses
 * with exit 129: the caller can't tell clean from conflicting then.
 */
export function mergeConflicts(root: string, a: string, b: string, empty: string): GateRead<string[]> {
  const merged = mergedTree(root, a, b, empty);
  return merged.ok ? ok(merged.out.conflicts) : pass(merged);
}

/** mergeConflicts' merge, with the merged tree's id too: a local landing compares it with a sync merge (onlyMainMerged). */
export function mergedTree(root: string, a: string, b: string, empty: string): GateRead<{ tree: string; conflicts: string[] }> {
  // Read right before the merge, by the merge itself: no caller can merge without the overrides.
  const drivers = mergeDrivers(root);
  if (!drivers.ok) return pass(drivers);
  const off = noDrivers(drivers.out);
  if (!off.ok) return pass(off);
  // Exit 1 is the answer "they conflict"; anything else but 0 is a failure.
  const r = run(root, [...off.out, `--attr-source=${empty}`, "merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", "--end-of-options", a, b], [1]);
  if (!r.ok) return fail(r, `git could not merge ${short(a)} with ${short(b)}`);
  // `<tree>\0` then, on a conflict, each conflicted path `\0`-ended.
  const [tree = "", ...paths] = r.out.split("\0");
  if (!FULL_SHA.test(tree) || (r.status === 1) !== paths.some(Boolean)) return failed(`git's merge of ${short(a)} with ${short(b)} said something Orchid can't read`, REFETCH);
  return ok({ tree, conflicts: [...new Set(paths.filter(Boolean))] });
}

/**
 * The files `from..to` changes that git would hand to a filter program its config defines
 * (`filter.<name>.smudge` or `.process`) when it checks `to` out, as `<file> (<filter>)`. The branch's
 * own .gitattributes picks the filter, so checking agents' work out could run the owner's program.
 */
export function filteredFiles(root: string, from: string, to: string): GateRead<string[]> {
  const r = run(root, ["config", "-z", "--name-only", "--get-regexp", String.raw`^filter\..*\.(smudge|process)$`], [1]);
  if (!r.ok) return fail(r, "git could not list the filters its config names");
  const defined = new Set(r.out.split("\0").filter(Boolean).map((k) => k.slice("filter.".length, k.lastIndexOf("."))));
  if (!defined.size) return ok([]);
  const files = changedFiles(root, from, to);
  if (!files.ok) return pass(files);
  const picked = attrOf(root, ["check-attr", `--source=${to}`], files.out, "filter", `${short(to)} changes`);
  if (!picked.ok) return pass(picked);
  return ok(files.out.flatMap((f, i) => (defined.has(picked.out[i]!) ? [`${f} (${picked.out[i]})`] : [])));
}

/** What every configured merge driver runs in a merge Orchid makes: a shell builtin that exits 1 and touches nothing. */
export const NO_DRIVER = "exit 1";

/**
 * `-c merge.<name>.driver=exit 1` for every driver config defines (mergeDrivers: every scope, the
 * name as written), so a merge Orchid makes to find conflicts never runs the owner's program,
 * whatever name merge-ort merges a file under (#486 review): a file a driver would have merged
 * comes out conflicted, never clean. Command-line config wins over every file. A driver
 * `merge.default` or `merge.<name>.recursive` names is one of these by name; one config doesn't
 * define falls back to a built-in merge. Git for Windows runs drivers through its bundled sh too.
 * Not ok for a name `-c` can't carry (`=` or a line break in it): the caller can't merge safely.
 */
function noDrivers(config: MergeConfig): GateRead<string[]> {
  const bad = config.drivers.find((d) => /[=\n\r\0]/.test(d));
  if (bad !== undefined) return failed(`git config defines a merge driver named ${JSON.stringify(bad)}, which Orchid can't switch off for its own merges`, "Orchid judges these PRs by the files they share.");
  return ok(config.drivers.flatMap((d) => ["-c", `merge.${d}.driver=${NO_DRIVER}`]));
}

/** The merge drivers git config defines, by name, and `merge.default`, the one a path with no `merge` attribute uses. */
export interface MergeConfig {
  drivers: string[];
  default?: string;
}

/**
 * The merge drivers git config defines (`merge.<driver>.driver`, from any config file git reads
 * here, the owner's global one too): each is a program a merge would run for a path an attribute
 * gives it (mergeInputs). Also `merge.default`. Empty when there are none (config's exit 1).
 */
export function mergeDrivers(root: string): GateRead<MergeConfig> {
  const r = run(root, ["config", "-z", "--get-regexp", String.raw`^merge\.`], [1]);
  if (!r.ok) return fail(r, "git could not list the merge drivers its config names");
  const drivers = new Set<string>();
  let fallback: string | undefined;
  // `-z`: each entry is `key\nvalue\0`. The section and key come lower-cased, the driver's name as written.
  for (const entry of r.out.split("\0").filter(Boolean)) {
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    if (key === "merge.default") fallback = nl < 0 ? "" : entry.slice(nl + 1);
    else if (key.startsWith("merge.") && key.endsWith(".driver") && key.length > "merge..driver".length) drivers.add(key.slice("merge.".length, -".driver".length));
  }
  return ok({ drivers: [...drivers].sort(), ...(fallback !== undefined ? { default: fallback } : {}) });
}

/** What merging two heads reads besides their trees (mergeInputs). */
export interface MergeInputs {
  /** Configured merge drivers the merge would run: never merge while there is one. */
  picked: string[];
  /** Paths both sides change that a head's own attributes keep from a text merge (binary, `-merge`, a driver): a conflict however merge-tree answers. */
  unmergeable: string[];
}

/** Built-in `merge` values that merge as text, as check-attr prints them. `union` only ever conflicts less. */
const TEXT_MERGE = new Set(["set", "unspecified", "text", "union"]);

/** One side's changes since a merge base, with renames (`-M`, no limit, as merge-ort finds them). */
interface SideChanges {
  names: Set<string>;
  /** Each changed file by its base path, with its name on this side. */
  files: Map<string, string>;
  /** Renamed folders, old prefix to new, from each rename's path minus the trailing parts it keeps. */
  folders: [string, string][];
}

function sideChanges(root: string, base: string, head: string): GateRead<SideChanges> {
  const r = run(root, ["diff-tree", "-r", "-z", "--name-status", "-M", "-l0", base, head, "--"]);
  if (!r.ok) return fail(r, `git could not list what ${short(head)} changes since ${short(base)}`);
  const f = r.out.split("\0");
  const out: SideChanges = { names: new Set(), files: new Map(), folders: [] };
  let i = 0;
  while (i < f.length && f[i] !== "") {
    const status = f[i]!;
    if (/^[RC]\d*$/.test(status)) {
      const from = f[i + 1];
      const to = f[i + 2];
      if (!from || !to) return failed(`git's list of what ${short(head)} changes said something Orchid can't read`, REFETCH);
      out.names.add(from).add(to);
      out.files.set(from, to);
      const x = from.split("/");
      const y = to.split("/");
      // The folders, without the name and the trailing folders both keep: a file renamed within one
      // folder renames no folder, and merge-ort never renames the top folder (one may move to the top).
      x.pop();
      y.pop();
      while (x.length && y.length && x[x.length - 1] === y[y.length - 1]) {
        x.pop();
        y.pop();
      }
      if (x.length) out.folders.push([x.join("/"), y.join("/")]);
      i += 3;
    } else if (/^[AMDT]$/.test(status) && f[i + 1]) {
      out.names.add(f[i + 1]!);
      out.files.set(f[i + 1]!, f[i + 1]!);
      i += 2;
    } else return failed(`git's list of what ${short(head)} changes said something Orchid can't read`, REFETCH);
  }
  return ok(out);
}

/** `paths` as merge-ort may also name them: moved into a folder the other side renamed (directory renames). */
function moved(paths: Iterable<string>, folders: [string, string][]): string[] {
  const out: string[] = [];
  for (const p of paths) for (const [from, to] of folders) if (p.startsWith(`${from}/`)) out.push(to === "" ? p.slice(from.length + 1) : `${to}${p.slice(from.length)}`);
  return out;
}

/** The attribute `attr` of each of `paths`, read with `source` (`--attr-source=<tree>` or `--source=<head>`). */
function attrOf(root: string, source: string[], paths: string[], attr: string, what: string): GateRead<string[]> {
  const r = run(root, [...source, "-z", "--stdin", attr], [], true, undefined, paths.map((p) => `${p}\0`).join(""));
  if (!r.ok) return fail(r, `git could not read the ${attr} attribute of the files ${what}`);
  // `-z`: `<path>\0<attr>\0<value>\0` for each path asked, in order.
  const fields = r.out.split("\0");
  const readable = fields.length === paths.length * 3 + 1 && fields[fields.length - 1] === "" && paths.every((p, i) => fields[i * 3] === p && fields[i * 3 + 1] === attr);
  if (!readable) return failed(`git's ${attr} attributes of the files ${what} said something Orchid can't read`, REFETCH);
  return ok(paths.map((_, i) => fields[i * 3 + 2]!));
}

/**
 * What merging `a` and `b` reads besides their trees, from the same sources the merge reads (#473,
 * #486 review): which configured merge drivers (`config`, from mergeDrivers) it would run, and which
 * paths both change that a head's own attributes keep from a text merge.
 *
 * Paths: everything either side changes since the merge base, with renames (both names), and each
 * of those moved into a folder the other side renamed, the way merge-ort's directory renames do.
 * merge-ort merges content under the base's name (a rename on both sides), the merged name, or a
 * moved name, so every one is asked. Drivers: an attribute read as mergeConflicts reads it
 * (`--attr-source` the empty tree `empty`: `$GIT_DIR/info/attributes`, core.attributesFile, macros,
 * by git's own check-attr) names a configured one, or is unspecified where `merge.default` names
 * one (ll-merge.c; a configured driver wins over a built-in of its name, and check-attr prints
 * `merge=set` as "set", so a driver named set, unset or unspecified counts whenever printed). With
 * more than one merge base git also merges the bases, on other files: that is not ok while a driver
 * is configured, never "none".
 *
 * Unmergeable: mergeConflicts ignores the checkout's attributes, but a real merge reads the
 * branch's own `.gitattributes`, where `binary`, `-merge` or a driver stop a text merge. So each
 * file both sides change, under every name above, is asked with each head's attributes
 * (`check-attr --source`); one that isn't a text merge on either is a conflict, never clean.
 */
export function mergeInputs(root: string, a: string, b: string, empty: string, config: MergeConfig): GateRead<MergeInputs> {
  const what = `${short(a)} and ${short(b)} change`;
  const bases = run(root, ["merge-base", "--all", "--end-of-options", a, b]);
  if (!bases.ok) return fail(bases, `git could not find where ${short(a)} and ${short(b)} meet`);
  const list = bases.out.split(GIT_OUTPUT).filter(Boolean);
  if (!list.length) return failed(`${short(a)} and ${short(b)} share no history`, "Orchid judges these PRs by the files they share.");
  if (config.drivers.length && list.length !== 1) return failed(`${short(a)} and ${short(b)} have more than one merge base, so a merge would also merge files neither changes`, "Orchid judges these PRs by the files they share.");
  const every = new Set<string>();
  const both = new Set<string>();
  for (const base of list) {
    const sa = sideChanges(root, base, a);
    if (!sa.ok) return pass(sa);
    const sb = sideChanges(root, base, b);
    if (!sb.ok) return pass(sb);
    for (const p of [...sa.out.names, ...sb.out.names, ...moved(sb.out.names, sa.out.folders), ...moved(sa.out.names, sb.out.folders)]) every.add(p);
    // A file both sides change, by its base name: each of its names, moved too.
    for (const [from, onA] of sa.out.files) {
      const onB = sb.out.files.get(from);
      if (onB === undefined) continue;
      for (const p of [from, onA, onB, ...moved([onB], sa.out.folders), ...moved([onA], sb.out.folders)]) both.add(p);
    }
  }
  const configured = new Set(config.drivers);
  const picked = new Set<string>();
  const paths = [...every].sort();
  if (configured.size && paths.length) {
    const values = attrOf(root, [`--attr-source=${empty}`, "check-attr"], paths, "merge", what);
    if (!values.ok) return pass(values);
    for (const value of values.out) for (const name of [value, ...(value === "unspecified" && config.default !== undefined ? [config.default] : [])]) if (configured.has(name)) picked.add(name);
  }
  const unmergeable = new Set<string>();
  const shared = [...both].sort();
  if (shared.length) {
    for (const head of [a, b]) {
      const values = attrOf(root, ["check-attr", `--source=${head}`], shared, "merge", what);
      if (!values.ok) return pass(values);
      values.out.forEach((v, i) => {
        if (!TEXT_MERGE.has(v)) unmergeable.add(shared[i]!);
      });
    }
  }
  return ok({ picked: [...picked].sort(), unmergeable: [...unmergeable].sort() });
}

/** The local branches (`refs/heads/...`, in full). */
export function localBranches(root: string): GateRead<string[]> {
  const r = run(root, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
  if (!r.ok) return fail(r, "git could not list the local branches");
  return ok(r.out.split(GIT_OUTPUT).filter(Boolean));
}

/**
 * The oldest entry of `ref`'s reflog ("commit (initial): ...", "branch: Created from HEAD"), or
 * undefined when it has none (an unborn branch, reflogs off or expired). The base branch resolver
 * reads which branch the first commit was made on from it (src/git/base-branch.ts).
 */
export function firstReflogEntry(root: string, ref: string): GateRead<string | undefined> {
  const r = run(root, ["log", "--walk-reflogs", "--format=%gs", "--end-of-options", ref, "--"]);
  if (!r.ok) return fail(r, `git could not read the reflog of ${ref}`);
  return ok(r.out.split(GIT_OUTPUT).filter(Boolean).at(-1));
}
