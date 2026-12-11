import type { Ledger } from "../ledger/ledger.js";
import { existsSync, lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularBytes, readRegularFile } from "../fs/regular-file.js";
import { replaceFile, safeFolder } from "../fs/daemon-write.js";
import path from "node:path";
import { placeOverlap } from "../authority/real-path.js";
import { backupNow } from "../backup/snapshot.js";
import { makePlace, mirrorDir, PLACE_NAME, spawnGit } from "./daemon-git.js";
import { GIT_LINE } from "../text/lines.js";
import { excludeLines, isPlaceholderLine, OWNER_SESSION_FILES } from "./owner-files.js";

/**
 * Agents' places under the sandbox (src/authority/sandbox.ts). Agents never write the main
 * repository: each stream, check and the orchestrator works in its own clone, which Orchid makes
 * (src/git/daemon-git.ts makePlace) beside the project. Work comes back only by the daemon
 * fetching from a daemon-owned mirror of the clone (bringBack).
 */

/** Where stream clones live: `<project>-worktrees/`, beside the project. */
export function worktreesRoot(root: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-worktrees`);
}

/**
 * The orchestrator's own place: a clone of the base branch at `<project>-worktrees/.orchestrator`.
 * Its session's cwd is here, not the main checkout, because Claude Code keeps a session's cwd
 * writable inside its sandbox. It counts as the main checkout for who-is-calling.
 */
export const ORCHESTRATOR_DIR = ".orchestrator";

export function orchestratorPlace(root: string): string {
  return path.join(worktreesRoot(root), ORCHESTRATOR_DIR);
}

function realOr(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Whether `dir` (a checkout's top level) is the main checkout or the orchestrator's place. */
export function isMainPlace(dir: string, root: string): boolean {
  const d = realOr(dir);
  return d === realOr(root) || d === realOr(orchestratorPlace(root));
}

/** The full ref a new place starts from: <remote>/<base> when the main repository has it, else <base>. */
export function baseStart(root: string, base: string, remote: string): string {
  return existsSync(path.join(root, ".git", "refs", "remotes", remote, base)) ? `refs/remotes/${remote}/${base}` : `refs/heads/${base}`;
}

/** Snapshot a place (files and tips) just before Orchid makes it again; throws when it cannot. */
export function snapshotBeforeRemaking(ledger: Ledger, root: string): (place: string) => void {
  return (place) => {
    backupNow(ledger, root, place, { label: "before Orchid made it again" });
  };
}

/** Claude Code's files the session reads from its cwd: agents may not change them there. */
export const SESSION_FILES = [".claude", ".mcp.json", "CLAUDE.md", "CLAUDE.local.md"];

/**
 * Make the orchestrator's place afresh, before its session starts (never while one runs: it is the
 * session's cwd). The owner's untracked Claude Code settings are copied in; the sandbox keeps the
 * place's Claude Code files read-only. `verified` is main's head as Orchid last verified it with the
 * forge (#89, src/authority/real-base.ts): the place starts there when given, not from refs here.
 */
export function ensureOrchestratorPlace(ledger: Ledger, root: string, base: string, remote: string, verified?: string): string {
  const dir = orchestratorPlace(root);
  try {
    makePlace(root, "worktrees", ORCHESTRATOR_DIR, { from: verified ?? baseStart(root, base, remote), own: true, snapshot: snapshotBeforeRemaking(ledger, root) });
  } catch {
    makePlace(root, "worktrees", ORCHESTRATOR_DIR, { from: "HEAD", own: true, snapshot: snapshotBeforeRemaking(ledger, root) });
  }
  // A clone has a .git folder; were it ever a .git file, the reason no exclude lines went in is said.
  const { excludeSkipped } = copyOwnerSessionFiles(root, dir, true);
  if (excludeSkipped) console.warn(`orchid: ${excludeSkipped}`);
  // Every Claude Code file the session reads exists, so the sandbox can keep each read-only (a
  // denied path that does not exist yet could be created).
  // Through the one no-follow writer (src/fs/daemon-write.ts): a link left at either name is replaced, never written through.
  for (const [f, empty] of [["CLAUDE.md", ""], [".mcp.json", '{ "mcpServers": {} }\n']] as const) if (!lstatSync(path.join(dir, f), { throwIfNoEntry: false })?.isFile()) replaceFile(path.join(dir, f), empty, dir);
  return dir;
}

export { OWNER_SESSION_FILES } from "./owner-files.js";
/** What a place holds when the owner has no such file: empty, so no stale copy outlives the owner's. */
const OWNER_FILE_EMPTY: Record<string, string> = { [OWNER_SESSION_FILES[0]!]: "{}\n", [OWNER_SESSION_FILES[1]!]: "" };

/**
 * Copy the owner's untracked Claude Code files into `dir`, a place Orchid made, before a session
 * starts there: the orchestrator's place, or a worker's (#106, #265). They carry the project's
 * turned-off skills (`skillOverrides`, `orchid skills off`) and local plugin settings, which a
 * session would otherwise lose. A file the owner does not have is written empty, so the place
 * never keeps an older copy and the sandbox has a file to keep read-only. The copies are excluded
 * from git in the place, so a worker's commit never takes them.
 *
 * An agent writes its place, so nothing there is trusted: each file goes through the one no-follow
 * writer (src/fs/daemon-write.ts), replaced (written beside it, then renamed over it), never written
 * through a link an agent left, and a folder on the way that is a link is refused, checked again
 * right before the rename (#273). Only these two files are copied, and their contents are never logged.
 *
 * Throws one message that names what to remove when the place is in the way. Returns why the git
 * exclude step was skipped, when it was: a `.git` file points at a git folder outside the place,
 * which Orchid does not write, so the caller records it.
 */
export function copyOwnerSessionFiles(root: string, dir: string, sandboxed = false): { excludeSkipped?: string } {
  try {
    copyInto(root, dir);
    return writeExclude(dir, sandboxed);
  } catch (err) {
    throw new Error(`Orchid could not copy the owner's local Claude Code files into ${dir}: ${placeProblem(err)}`);
  }
}

/** A file error as what to do about it: Orchid's own refusals already say; a few codes get a fix named. */
function placeProblem(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { dest?: string };
  const where = e.dest ?? e.path;
  if (where && (e.code === "EACCES" || e.code === "EPERM")) return `${where} cannot be written; give your user write access to it, or remove it.`;
  return e instanceof Error ? e.message : String(err);
}

function copyInto(root: string, dir: string): void {
  for (const f of OWNER_SESSION_FILES) {
    const from = path.join(root, f);
    // The owner's own file, in the main checkout (read-only to agents), read as it is, with its own permissions.
    if (existsSync(from)) replaceFile(path.join(dir, f), readRegularBytes(from, PROJECT_FILE_MAX), dir, { mode: statSync(from).mode & 0o777 });
    else replaceFile(path.join(dir, f), OWNER_FILE_EMPTY[f]!, dir);
  }
}

/** Tell git in the place what isn't the agent's work (excludeLines): when a session starts, and after it makes a file a placeholder stood for (#601). `sandboxed`: whether the session has placeholders; by default as at its start. */
export function writeExclude(dir: string, sandboxed?: boolean): { excludeSkipped?: string } {
  // Orchid's places are clones with a .git folder of their own. A .git file (a linked worktree or a
  // submodule) points at a git folder outside the place, which Orchid never writes: said, not silent.
  const dotGit = path.join(dir, ".git");
  const git = lstatSync(dotGit, { throwIfNoEntry: false });
  if (git?.isSymbolicLink()) throw new Error(`${dotGit} is a link; remove it, or make the place again.`);
  if (git?.isFile()) {
    const lines = excludeLines(dir, false).join(" and ");
    return { excludeSkipped: `${dotGit} is a file pointing at another git folder, which Orchid does not write, so git there is not told to ignore ${lines}. Add them to that repository's info/exclude, or a commit in ${dir} may take them.` };
  }
  if (!git?.isDirectory()) return {};
  const info = path.join(dir, ".git", "info");
  safeFolder(info, dir);
  const exclude = path.join(info, "exclude");
  // Read only a plain file of the place's own: never a link's or a hard link's target.
  const st = lstatSync(exclude, { throwIfNoEntry: false });
  const have = st?.isFile() && st.nlink === 1 ? readRegularFile(exclude, PROJECT_FILE_MAX) : "";
  const lines = have.split(GIT_LINE);
  const wanted = excludeLines(dir, sandboxed ?? lines.some(isPlaceholderLine));
  const kept = lines.filter((l) => wanted.includes(l) || !isPlaceholderLine(l));
  while (kept.at(-1) === "") kept.pop();
  const next = [...kept, ...wanted.filter((l) => !kept.includes(l)), ""].join("\n");
  if (next === have && st?.isFile() && st.nlink === 1) return {};
  replaceFile(exclude, next, dir);
  return {};
}

/**
 * Why `dir` cannot be a stream's worktree: it is, lies inside, or holds the main checkout or the
 * orchestrator's place (placeOverlap, links followed). Another stream's place is the rule's holder
 * half (src/ledger/stream-place.ts holderConflict), asked before this.
 */
export function placeTaken(root: string, dir: string): string | undefined {
  for (const [place, name] of [
    [root, `the main checkout ${root}`],
    [orchestratorPlace(root), "the orchestrator's place"],
  ] as const) {
    const overlap = placeOverlap(dir, place);
    if (overlap === "contains") return `${dir} holds ${name}`;
    if (overlap) return `${dir} is in ${name}`;
  }
  return undefined;
}

/** The place name in `dir`, which must be `<project>-worktrees/<name>` and not taken (placeTaken); else why not. */
export function streamPlaceName(root: string, dir: string): { name: string } | { problem: string } {
  const name = path.basename(dir);
  const taken = placeTaken(root, dir);
  if (taken) return { problem: taken };
  if (path.resolve(path.dirname(dir)) !== path.resolve(worktreesRoot(root)) || !PLACE_NAME.test(name)) return { problem: `a stream's worktree is ${worktreesRoot(root)}/<name>, with a name of letters, digits, ".", "-" and "_" (not starting with "-"); Orchid makes it` };
  return { name };
}

/** Make a stream's clone `<project>-worktrees/<name>` on `branch` (new, from `from`). */
export function addStreamWorktree(root: string, name: string, branch: string, from: string): string {
  return makePlace(root, "worktrees", name, { branch, from });
}

/**
 * Take back a stream clone this same call just made with addStreamWorktree, when what it was made
 * for was then refused: nothing has worked in it yet. Never for a place that existed before.
 */
export function removeFreshStreamWorktree(root: string, name: string): void {
  const dest = path.join(worktreesRoot(root), name);
  rmSync(dest, { recursive: true, force: true });
  rmSync(mirrorDir({ root, place: dest, area: "worktrees" }), { recursive: true, force: true });
}

