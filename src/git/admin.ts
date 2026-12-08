import { randomBytes } from "node:crypto";
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { backupNow } from "../backup/snapshot.js";
import { makePlace, PLACE_NAME } from "./daemon-git.js";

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
  copyOwnerSessionFiles(root, dir);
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
 */
export function copyOwnerSessionFiles(root: string, dir: string): void {
  realFolder(path.join(dir, ".claude"));
  for (const f of OWNER_SESSION_FILES) {
    const from = path.join(root, f);
    replaceFile(path.join(dir, f), (tmp) => (existsSync(from) ? copyFileSync(from, tmp, fsConstants.COPYFILE_EXCL) : writeFileSync(tmp, OWNER_FILE_EMPTY[f]!, { flag: "wx" })));
  }
  // Orchid's places are clones with a .git folder of their own; anything else is left alone.
  const git = lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });
  if (git?.isSymbolicLink()) throw new Error(`${path.join(dir, ".git")} is a link; Orchid writes nothing through it.`);
  if (!git?.isDirectory()) return;
  const info = path.join(dir, ".git", "info");
  realFolder(info);
  const exclude = path.join(info, "exclude");
  // Read only a plain file of the place's own: never a link's or a hard link's target.
  const st = lstatSync(exclude, { throwIfNoEntry: false });
  const have = st?.isFile() && st.nlink === 1 ? readFileSync(exclude, "utf8") : "";
  const lines = new Set(have.split(/\r?\n/));
  const add = OWNER_SESSION_FILES.map((f) => "/" + f.split(path.sep).join("/")).filter((l) => !lines.has(l));
  if (!add.length && st?.isFile() && st.nlink === 1) return;
  replaceFile(exclude, (tmp) => writeFileSync(tmp, `${have}${have && !have.endsWith("\n") ? "\n" : ""}${add.join("\n")}${add.length ? "\n" : ""}`, { flag: "wx" }));
}

/** Make `dir` a folder if it is missing; refuse one that is a link or a file. */
function realFolder(dir: string): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error(`${dir} is a link; Orchid writes nothing through it.`);
  if (st && !st.isDirectory()) throw new Error(`${dir} is not a folder; Orchid writes nothing there.`);
  if (!st) mkdirSync(dir, { recursive: true });
}

/** Replace `file` with what `write` puts in a new file beside it: a link or hard link at `file` is replaced, not followed. */
function replaceFile(file: string, write: (tmp: string) => void): void {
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
