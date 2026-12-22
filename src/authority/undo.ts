import { redactSecrets } from "../ledger/redact.js";
import { isAncestor as gateIsAncestor } from "../git/gate-read.js";
import { backupDir, backupNow, currentTips, failureText, saveTips, latestSnapshot, restoreFiles, restoreRef, savedTips, withBackupLease, worktreeKey } from "../backup/index.js";
import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger } from "../ledger/ledger.js";
import { ALLOW, ENDED, sessionGone, usedYeses } from "./approval.js";
import { ownerAnswered } from "./tags.js";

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

type UndoInput = Pick<UndoPoint, "id" | "command" | "cwd" | "agent" | "place">;

/** The git half of an undo point, which never runs in a ledger transaction. */
function takeUndoPoint(ledger: Ledger, root: string, input: UndoInput, now = new Date()): UndoPoint {
  const snap = backupNow(ledger, root, input.place, { now, force: true, label: `undo ${input.id}` });
  const { id, command, cwd, agent, place } = input;
  return { id, cwd, agent, place, command: redactSecrets(command), at: now.toISOString(), snapshot: snap?.commit ?? "", tips: currentTips(root) };
}

function recordUndoPoint(ledger: Ledger, point: UndoPoint): UndoPoint {
  ledger.setSetting(key(point.id), JSON.stringify(point));
  ledger.logEvent("undo.saved", { id: point.id, place: point.place, snapshot: point.snapshot, command: redactSecrets(point.command).slice(0, 300) }, "supervisor");
  return point;
}

export const saveUndoPoint = (ledger: Ledger, root: string, input: UndoInput, now = new Date()): UndoPoint => recordUndoPoint(ledger, takeUndoPoint(ledger, root, input, now));

/**
 * Use the owner's yes for the run that follows: a delete's undo point first, then, in one ledger
 * transaction, a last look that its session is still open and the answer still an Allow no run has
 * used, and the record that it is used now. So no ended session, changed answer or other process gets
 * a run out of it, and until that record the yes is unused, whatever stops Orchid (#708). Returns why not.
 */
export function useApproval(ledger: Ledger, root: string, question: number, ask: { kind: string; command: string; cwd: string; agent: string; place: string; session?: string }, by: "supervisor" | "hook"): string | undefined {
  try {
    const point = ask.kind === "destructive" ? takeUndoPoint(ledger, root, { ...ask, id: question }) : undefined;
    return ledger.transaction(() => {
      if (sessionGone(ledger, ask)) return ENDED;
      if (usedYeses(ledger).has(question)) return `The owner's yes to this command (question #${question}) covered one run, and another run used it first, so this one did not run. Run it again if you still need it; that asks anew.`;
      const q = ledger.getQuestion(question);
      if (!ownerAnswered(q) || q!.answer !== ALLOW) return `The owner changed their answer (question #${question}) before this command ran, so it did not run. Do not run it again unless they allow it.`;
      if (point) recordUndoPoint(ledger, point);
      consumeAnswer(ledger, q);
      ledger.logEvent("approval.used", { question, ...(point ? { undo: question } : {}) }, by);
      return undefined;
    });
  } catch (err) {
    return `The owner allowed this command (question #${question}), but Orchid could not save an undo point (${failureText(err)}), so it did not run and the yes is still unused. Fix that, then run exactly the same command again.`;
  }
}

export function getUndoPoint(ledger: Ledger, id: number): UndoPoint | undefined {
  const raw = ledger.getSetting(key(id));
  return raw ? (JSON.parse(raw) as UndoPoint) : undefined;
}

/**
 * Whether `a` is in `b`'s history, in backup.git, which holds every saved tip (the clones' commits
 * are not in the main repository). Not ok when git can't tell (#322 review): the caller says so.
 */
function isAncestor(root: string, a: string, b: string) {
  return gateIsAncestor(backupDir(root), a, b);
}

/**
 * Put an undo point back: the saved files into the place (files made since stay; nothing is
 * deleted), and every branch or tag that is now gone or no longer contains its saved tip (it was
 * rewritten or moved back) to that tip. Refs that only moved forward keep their new work.
 */
export function applyUndo(ledger: Ledger, root: string, id: number): string[] {
  const point = getUndoPoint(ledger, id);
  if (!point) throw new Error(`No undo point ${id}. Undo points are named in the approval receipts.`);
  // One operation under backup.git's lease (#368): no prune deletes what it reads back meanwhile.
  return withBackupLease(ledger, root, () => applyPoint(ledger, root, id, point));
}

function applyPoint(ledger: Ledger, root: string, id: number, point: UndoPoint): string[] {
  const done: string[] = [];
  if (point.snapshot) {
    const n = restoreFiles(ledger, root, point.snapshot, point.place);
    done.push(`Put back ${n} file(s) in ${point.place} as they were at ${point.at}.`);
  }
  saveTips(ledger, root);
  const now = currentTips(root);
  for (const [ref, sha] of Object.entries(point.tips)) {
    const cur = now[ref];
    if (cur === sha) continue;
    const forward = cur ? isAncestor(root, sha, cur) : undefined;
    if (forward?.ok && forward.out) continue;
    // Moved back, rewritten, or git can't tell: put back, saying where it was so nothing is lost.
    restoreRef(ledger, root, ref, sha);
    const unsure = forward && !forward.ok ? `; Orchid put it back because ${forward.why}` : "";
    done.push(`${ref}: back to ${sha.slice(0, 9)}${cur ? ` (it was at ${cur.slice(0, 9)}${unsure})` : " (it had been deleted)"}.`);
  }
  ledger.logEvent("undo.applied", { id, lines: done }, "owner");
  return done.length ? done : ["Nothing to put back: the files and refs are as they were."];
}

/** Put a worktree's files back as they were at `at` (the latest snapshot then), and optionally a ref. */
export function restoreAt(ledger: Ledger, root: string, input: { worktree: string; at: number; ref?: string }): string[] {
  return withBackupLease(ledger, root, () => restoreAtLocked(ledger, root, input));
}

function restoreAtLocked(ledger: Ledger, root: string, input: { worktree: string; at: number; ref?: string }): string[] {
  const snap = latestSnapshot(root, worktreeKey(input.worktree), input.at);
  const out: string[] = [];
  if (!snap) out.push(`No snapshot of ${input.worktree} at or before ${new Date(input.at).toISOString()}.`);
  else out.push(`Put back ${restoreFiles(ledger, root, snap.commit, input.worktree)} file(s) from the snapshot of ${new Date(snap.at).toISOString()}.`);
  if (input.ref) {
    const tip = savedTips(root, input.ref).filter((t) => t.at <= input.at).at(-1);
    if (!tip) out.push(`No saved tip of ${input.ref} at or before then.`);
    else {
      restoreRef(ledger, root, input.ref, tip.commit);
      out.push(`${input.ref}: back to ${tip.commit.slice(0, 9)} (saved ${new Date(tip.at).toISOString()}).`);
    }
  }
  return out;
}
