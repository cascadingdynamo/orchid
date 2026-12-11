import { existsSync, renameSync, writeFileSync } from "node:fs";
import { readRegularFile } from "../fs/regular-file.js";
import path from "node:path";

/**
 * The base branch as Orchid keeps it once resolved (#497; the resolver is src/git/base-branch.ts).
 * Files and memory only, no git, so the git layer itself (syncMirror) can read it.
 *
 * - Held: the daemon resolves the base once at start and holds it for its own process
 *   (holdBase); the sessions it starts get it as ORCHID_BASE (src/supervisor/session-env.ts), so
 *   their hooks read the daemon's answer, never resolve their own while a supervisor runs.
 * - Kept: `.orchid/base-branch.json`, Orchid's own state, written only by the daemon at start and
 *   by owner commands (init, setup), never on a hot path. Later starts read it, so a remote HEAD or
 *   checkout that moves does not move the base. The daemon's authority watch keeps it as owner
 *   trust state: changed or removed while it runs, it is put back and the owner is alerted.
 */

export const BASE_PIN = path.join(".orchid", "base-branch.json");

/** The env var a supervised session's processes get the daemon's base in (with ORCHID_ROOT naming its project). */
export const BASE_ENV = "ORCHID_BASE";

/** How a kept answer was found: the remote's HEAD, the first commit's branch, a new repository's branch, its only branch, or main kept for a project that ran on main before (#497). */
export type KeptSource = "remote" | "first-commit" | "unborn" | "only-branch" | "kept-main";
const KEPT_SOURCES: readonly string[] = ["remote", "first-commit", "unborn", "only-branch", "kept-main"];

export interface KeptBase {
  branch: string;
  source: KeptSource;
}

/** The kept answer's text, as written: what the watch compares and puts back. */
export const keptText = (b: KeptBase) => JSON.stringify({ branch: b.branch, source: b.source }) + "\n";

/** The kept answer, or undefined when none is kept or it can't be read. */
export function readKept(root: string): KeptBase | undefined {
  try {
    // Only a regular file (#514): a named pipe at the name is refused, never waited on.
    const kept = JSON.parse(readRegularFile(path.join(root, BASE_PIN))) as { branch?: unknown; source?: unknown };
    if (typeof kept.branch === "string" && kept.branch && !kept.branch.startsWith("-") && KEPT_SOURCES.includes(String(kept.source))) return { branch: kept.branch, source: kept.source as KeptSource };
  } catch {
    // None kept, or unreadable.
  }
  return undefined;
}

/** Keep `b` in Orchid's state folder, where it already exists (a project, not any folder). The daemon at start and owner commands only. */
export function writeKept(root: string, b: KeptBase): boolean {
  if (!existsSync(path.join(root, ".orchid"))) return false;
  const file = path.join(root, BASE_PIN);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, keptText(b));
  renameSync(tmp, file);
  return true;
}

/** The daemon's base per project root, set once at its start: this process's own state. */
const held = new Map<string, string>();

/** The daemon, at start: this process lands `root`'s work on `branch` until it stops. */
export function holdBase(root: string, branch: string): void {
  held.set(path.resolve(root), branch);
}

/** The base the daemon resolved at start, held in its own process. */
export function heldBase(root: string): string | undefined {
  return held.get(path.resolve(root));
}

/**
 * The base the daemon passed to a session's processes (BASE_ENV, with ORCHID_ROOT naming the
 * project). Read only after the kept file: anything can set an env var for its own process.
 */
export function passedBase(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const passed = env[BASE_ENV];
  if (passed && !passed.startsWith("-") && env.ORCHID_ROOT && path.resolve(env.ORCHID_ROOT) === path.resolve(root)) return passed;
  return undefined;
}

/** The daemon, at stop: it no longer holds `root`'s base. */
export function releaseHeldBase(root: string): void {
  held.delete(path.resolve(root));
}
