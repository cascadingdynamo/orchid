import { readdirSync } from "node:fs";
import path from "node:path";
import { trackedFiles } from "../git/gate-read.js";

/**
 * The one check for case-only name collisions (#99), shared by every Orchid move or write into
 * a project (archive moves, `orchid adopt`). On macOS and Windows `CONTEXT.md` and `context.md`
 * are one name: moving or writing one where the other is overwrites it, and git can end up
 * tracking both, which breaks the checkout on those machines. Linux would let both stand, so the
 * check folds case on every system, never only where the file system does.
 *
 * Each part of the target's path is compared with what is already there: the entries of its
 * folder on disk, and the paths in git's index (a name can be tracked but missing on disk, and
 * comes back on the next checkout). The source of the move is never a collision, so a pure
 * case-change rename (`Notes.md` to `notes.md`) is allowed.
 */

/** A name as macOS and Windows compare it by default: letter case ignored. */
export const foldCase = (name: string) => name.normalize("NFC").toLowerCase();

export interface CaseCollision {
  /** Where Orchid meant to put the file, project-relative. */
  target: string;
  /** What is already there under a name that differs only in case (the file or one of its folders). */
  existing: string;
  /** On disk, in git's index, or another file of the same move. */
  where: "disk" | "git" | "batch";
}

const WHERE: Record<CaseCollision["where"], (p: string) => string> = {
  disk: (p) => `${p} is on disk`,
  git: (p) => `${p} is tracked by git`,
  batch: (p) => `${p} is moving there too`,
};

export class CaseCollisionError extends Error {
  override name = "CaseCollisionError";
  /** The collision in one sentence pair, without "Refused:": for lines that say what did not happen. */
  readonly detail: string;
  constructor(readonly collision: CaseCollision) {
    const { target, existing, where } = collision;
    const detail =
      `${target} and ${existing} differ only in letter case (${WHERE[where](existing)}). ` +
      `On macOS and Windows they are the same name, so one would overwrite the other. Rename one of them first.`;
    super(`Refused: ${detail}`);
    this.detail = detail;
  }
}

const slash = (p: string) => p.split(path.sep).join("/");
const parts = (rel: string) => slash(rel).split("/").filter((s) => s && s !== ".");

/**
 * Every path in git's index under `root`, project-relative; empty outside a repository. An index
 * git can't list throws (#322 review): an empty list would let a case-only twin of a tracked file
 * through the refusal.
 */
export function gitIndex(root: string): string[] {
  const r = trackedFiles(root);
  if (r.ok) return r.out;
  if (r.kind === "no-repo") return [];
  throw new Error(`Orchid can't check for case-only name collisions: ${r.why}. ${r.fix}`);
}

/**
 * Whether `rel` (project-relative) is on disk under exactly this spelling (#217). On macOS and
 * Windows `existsSync("docs/old.md")` is true when only `docs/Old.md` is there, so a caller that
 * asks it "is this name taken?" would step around a case-only twin (numbering past it) where Linux
 * refuses it. Asked this way, every system gives the same answer and the case check sees the twin.
 * Spellings that differ only in Unicode form (NFC, NFD) count as the same, as on macOS.
 */
export function existsExactly(root: string, rel: string): boolean {
  let dir = root;
  for (const part of parts(rel)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    const want = part.normalize("NFC");
    const found = names.find((name) => name.normalize("NFC") === want);
    if (found === undefined) return false;
    // The name as stored: on Linux an NFD folder is not reached by its NFC spelling.
    dir = path.join(dir, found);
  }
  return true;
}

/**
 * The first case-only collision for putting something at `target` (project-relative), or
 * undefined. `source` is what is being moved there, if anything: it is never a collision with
 * itself. `index` is git's index when the caller has read it already (see gitIndex).
 */
export function findCaseCollision(root: string, target: string, opts: { source?: string; index?: string[] } = {}): CaseCollision | undefined {
  const want = parts(target);
  const source = opts.source === undefined ? undefined : parts(opts.source).join("/");
  const rel = want.join("/");
  // On disk: each folder on the way, then the target's own folder.
  let dir = root;
  for (let k = 0; k < want.length; k++) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      break; // Nothing deeper exists, so nothing deeper can collide.
    }
    const part = want[k]!;
    for (const name of names) {
      if (name === part || foldCase(name) !== foldCase(part)) continue;
      const existing = [...want.slice(0, k), name].join("/");
      if (existing !== source) return { target: rel, existing, where: "disk" };
    }
    if (!names.includes(part)) break;
    dir = path.join(dir, part);
  }
  // In git's index: the first part of a tracked path that differs from the target's only in case.
  for (const tracked of opts.index ?? gitIndex(root)) {
    const have = tracked.split("/");
    for (let k = 0; k < Math.min(have.length, want.length); k++) {
      if (foldCase(have[k]!) !== foldCase(want[k]!)) break;
      if (have[k] === want[k]) continue;
      const existing = have.slice(0, k + 1).join("/");
      if (existing !== source) return { target: rel, existing, where: "git" };
      break;
    }
  }
  return undefined;
}

/**
 * Throw CaseCollisionError, naming both paths, if any of these moves or writes would land on a
 * case-only collision, with what is there or with another of the same batch. Nothing has moved
 * when it throws: callers check the whole batch first.
 */
export function refuseCaseCollisions(root: string, moves: { to: string; from?: string }[], index = gitIndex(root)): void {
  const seen = new Map<string, string>();
  for (const m of moves) {
    const to = parts(m.to).join("/");
    const twin = seen.get(foldCase(to));
    if (twin !== undefined && twin !== to) throw new CaseCollisionError({ target: to, existing: twin, where: "batch" });
    seen.set(foldCase(to), to);
    const hit = findCaseCollision(root, to, { source: m.from, index });
    if (hit) throw new CaseCollisionError(hit);
  }
}
