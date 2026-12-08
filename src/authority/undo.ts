import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { backupDir, backupNow, currentTips, saveTips, latestSnapshot, restoreFiles, restoreRef, savedTips, worktreeKey } from "../backup/index.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * Undo points: before an approved destructive command runs, Orchid takes a snapshot of the place
 * it runs in (forced, even when nothing changed) and notes every branch and tag tip. Both live in
 * .orchid/backup.git, where agents cannot write; the note is in the ledger under `undo:<n>`, `n`
 * being the approval question's number. `orchid undo <n>` (owner only) puts them back.
 */
export interface UndoPoint {
  id: number;
  at: string;
  command: string;
  cwd: string;
  agent: string;
  /** The worktree, or the main checkout, whose files were saved. */
  place: string;
  snapshot: string;
  tips: Record<string, string>;
}

const key = (id: number) => `undo:${id}`;

export function saveUndoPoint(ledger: Ledger, root: string, input: { id: number; command: string; cwd: string; agent: string; place: string }, now = new Date()): UndoPoint {
  const snap = backupNow(root, input.place, { now, force: true, label: `undo ${input.id}` });
  const point: UndoPoint = { ...input, at: now.toISOString(), snapshot: snap?.commit ?? "", tips: currentTips(root) };
  ledger.setSetting(key(input.id), JSON.stringify(point));
  ledger.logEvent("undo.saved", { id: input.id, place: input.place, snapshot: point.snapshot, command: input.command.slice(0, 300) }, "supervisor");
  return point;
}

export function getUndoPoint(ledger: Ledger, id: number): UndoPoint | undefined {
  const raw = ledger.getSetting(key(id));
  return raw ? (JSON.parse(raw) as UndoPoint) : undefined;
}

/** In backup.git, which holds every saved tip (the clones' commits are not in the main repository). */
function isAncestor(root: string, a: string, b: string): boolean {
  try {
    execGit(["--git-dir", backupDir(root), "merge-base", "--is-ancestor", a, b], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Put an undo point back: the saved files into the place (files made since stay; nothing is
 * deleted), and every branch or tag that is now gone or no longer contains its saved tip (it was
 * rewritten or moved back) to that tip. Refs that only moved forward keep their new work.
 */
export function applyUndo(ledger: Ledger, root: string, id: number): string[] {
  const point = getUndoPoint(ledger, id);
  if (!point) throw new Error(`No undo point ${id}. Undo points are named in the approval receipts.`);
  const done: string[] = [];
  if (point.snapshot) {
    const n = restoreFiles(root, point.snapshot, point.place);
    done.push(`Put back ${n} file(s) in ${point.place} as they were at ${point.at}.`);
  }
  saveTips(root);
  const now = currentTips(root);
  for (const [ref, sha] of Object.entries(point.tips)) {
    const cur = now[ref];
    if (cur === sha || (cur && isAncestor(root, sha, cur))) continue;
    restoreRef(root, ref, sha);
    done.push(`${ref}: back to ${sha.slice(0, 9)}${cur ? ` (it was at ${cur.slice(0, 9)})` : " (it had been deleted)"}.`);
  }
  ledger.logEvent("undo.applied", { id, lines: done }, "owner");
  return done.length ? done : ["Nothing to put back: the files and refs are as they were."];
}

/** Put a worktree's files back as they were at `at` (the latest snapshot then), and optionally a ref. */
export function restoreAt(root: string, input: { worktree: string; at: number; ref?: string }): string[] {
  const snap = latestSnapshot(root, worktreeKey(input.worktree), input.at);
  const out: string[] = [];
  if (!snap) out.push(`No snapshot of ${input.worktree} at or before ${new Date(input.at).toISOString()}.`);
  else out.push(`Put back ${restoreFiles(root, snap.commit, input.worktree)} file(s) from the snapshot of ${new Date(snap.at).toISOString()}.`);
  if (input.ref) {
    const tip = savedTips(root, input.ref).filter((t) => t.at <= input.at).at(-1);
    if (!tip) out.push(`No saved tip of ${input.ref} at or before then.`);
    else {
      restoreRef(root, input.ref, tip.commit);
      out.push(`${input.ref}: back to ${tip.commit.slice(0, 9)} (saved ${new Date(tip.at).toISOString()}).`);
    }
  }
  return out;
}
