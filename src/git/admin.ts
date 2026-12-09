import { randomBytes } from "node:crypto";
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { backupNow } from "../backup/snapshot.js";
import { makePlace, mirrorDir, PLACE_NAME, spawnGit } from "./daemon-git.js";
import { GIT_LINE } from "../text/lines.js";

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
export function snapshotBeforeRemaking(root: string): (place: string) => void {
  return (place) => {
    backupNow(root, place, { label: "before Orchid made it again" });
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
export function ensureOrchestratorPlace(root: string, base: string, remote: string, verified?: string): string {
  const dir = orchestratorPlace(root);
  try {
    makePlace(root, "worktrees", ORCHESTRATOR_DIR, { from: verified ?? baseStart(root, base, remote), own: true, snapshot: snapshotBeforeRemaking(root) });
  } catch {
    makePlace(root, "worktrees", ORCHESTRATOR_DIR, { from: "HEAD", own: true, snapshot: snapshotBeforeRemaking(root) });
  }
  // A clone has a .git folder; were it ever a .git file, the reason no exclude lines went in is said.
  const { excludeSkipped } = copyOwnerSessionFiles(root, dir);
  if (excludeSkipped) console.warn(`orchid: ${excludeSkipped}`);
  // Every Claude Code file the session reads exists, so the sandbox can keep each read-only (a
  // denied path that does not exist yet could be created).
  for (const [f, empty] of [["CLAUDE.md", ""], [".mcp.json", '{ "mcpServers": {} }\n']] as const) if (!existsSync(path.join(dir, f))) writeFileSync(path.join(dir, f), empty);
  return dir;
}

/** The owner's untracked Claude Code files a session in a place Orchid made reads from its cwd. */
export const OWNER_SESSION_FILES = [path.join(".claude", "settings.local.json"), "CLAUDE.local.md"];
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
 * An agent writes its place, so nothing there is trusted: each file is replaced (written beside it,
 * then renamed over it), never written through a link an agent left, and a folder on the way that
 * is a link is refused. Only these two files are copied, and their contents are never logged.
 *
 * Throws one message that names what to remove when the place is in the way. Returns why the git
 * exclude step was skipped, when it was: a `.git` file points at a git folder outside the place,
 * which Orchid does not write, so the caller records it.
 */
export function copyOwnerSessionFiles(root: string, dir: string): { excludeSkipped?: string } {
  try {
    return copyInto(root, dir);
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

function copyInto(root: string, dir: string): { excludeSkipped?: string } {
  realFolder(path.join(dir, ".claude"));
  for (const f of OWNER_SESSION_FILES) {
    const from = path.join(root, f);
    replaceFile(path.join(dir, f), (tmp) => (existsSync(from) ? copyFileSync(from, tmp, fsConstants.COPYFILE_EXCL) : writeFileSync(tmp, OWNER_FILE_EMPTY[f]!, { flag: "wx" })));
  }
  // Orchid's places are clones with a .git folder of their own. A .git file (a linked worktree or a
  // submodule) points at a git folder outside the place, which Orchid never writes: said, not silent.
  const dotGit = path.join(dir, ".git");
  const git = lstatSync(dotGit, { throwIfNoEntry: false });
  if (git?.isSymbolicLink()) throw new Error(`${dotGit} is a link; remove it, or make the place again.`);
  if (git?.isFile()) {
    const lines = OWNER_SESSION_FILES.map((f) => "/" + f.split(path.sep).join("/")).join(" and ");
    return { excludeSkipped: `${dotGit} is a file pointing at another git folder, which Orchid does not write, so git there is not told to ignore ${lines}. Add them to that repository's info/exclude, or a commit in ${dir} may take them.` };
  }
  if (!git?.isDirectory()) return {};
  const info = path.join(dir, ".git", "info");
  realFolder(info);
  const exclude = path.join(info, "exclude");
  // Read only a plain file of the place's own: never a link's or a hard link's target.
  const st = lstatSync(exclude, { throwIfNoEntry: false });
  const have = st?.isFile() && st.nlink === 1 ? readFileSync(exclude, "utf8") : "";
  const lines = new Set(have.split(GIT_LINE));
  const add = OWNER_SESSION_FILES.map((f) => "/" + f.split(path.sep).join("/")).filter((l) => !lines.has(l));
  if (!add.length && st?.isFile() && st.nlink === 1) return {};
  replaceFile(exclude, (tmp) => writeFileSync(tmp, `${have}${have && !have.endsWith("\n") ? "\n" : ""}${add.join("\n")}${add.length ? "\n" : ""}`, { flag: "wx" }));
  return {};
}

/** Make `dir` a folder if it is missing; refuse one that is a link or a file. */
function realFolder(dir: string): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error(`${dir} is a link; remove it.`);
  if (st && !st.isDirectory()) throw new Error(`${dir} is a file where a folder belongs; remove it.`);
  if (!st) mkdirSync(dir, { recursive: true });
}

/** Replace `file` with what `write` puts in a new file beside it: a link or hard link at `file` is replaced, not followed. */
function replaceFile(file: string, write: (tmp: string) => void): void {
  // A rename never replaces a folder: say so before writing anything.
  if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${file} is a folder; remove it.`);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.orchid-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    write(tmp);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Why `dir` cannot be a stream's worktree: it is, or lies inside, the main checkout, the
 * orchestrator's place, or the place of another stream in `others` (live streams). Links followed.
 */
export function placeTaken(root: string, dir: string, others: { id: string; worktree: string | null }[] = []): string | undefined {
  const d = realOr(dir);
  const within = (p: string) => {
    const r = realOr(p);
    return d === r || d.startsWith(r + path.sep);
  };
  if (within(root)) return `${dir} is in the main checkout ${root}`;
  if (within(orchestratorPlace(root))) return `${dir} is in the orchestrator's place`;
  const owner = others.find((s) => s.worktree && within(s.worktree));
  if (owner) return `${dir} is in stream ${owner.id}'s place`;
  return undefined;
}

/** The place name in `dir`, which must be `<project>-worktrees/<name>` and not taken (placeTaken); else why not. */
export function streamPlaceName(root: string, dir: string, others: { id: string; worktree: string | null }[] = []): { name: string } | { problem: string } {
  const name = path.basename(dir);
  const taken = placeTaken(root, dir, others);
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

/** The branch checked out in `dir` (git's own answer, through the hardened entry), or undefined when none is or git can't tell. */
export function checkedOutBranch(dir: string): string | undefined {
  const r = spawnGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: dir, encoding: "utf8" });
  const b = r.status === 0 ? String(r.stdout).trim() : "";
  return b || undefined;
}
