import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { placeTaken, streamPlaceName } from "../git/admin.js";
import { currentBranch } from "../git/gate-read.js";
import { inWriteTransaction } from "./open.js";

/**
 * The one place-and-branch rule for streams (#332; #317 class 5). Every write that sets a stream's
 * branch or place asks it: `stream open` before it makes anything on disk, and the ledger again
 * inside addStream's and updateStream's own transactions (the authority), so `stream update
 * --branch` and `--worktree` and any other path are judged the same way. The owner watch's put-back
 * of a merged or dropped stream asks its holder half (holderConflict) inside restoreStreamStatus's
 * transaction (#374). A static guard
 * (test/ledger/stream-place.test.ts) holds every ledger write of a stream's branch or worktree to it.
 *
 * What git says about a place is read first, by readPlace, before any write transaction opens: no
 * external process ever runs under the ledger's write lock (a place's HEAD made a FIFO would hang
 * git, and every other writer with it). The judgement itself (placeClaimProblem) runs no process.
 */

/**
 * A place as readPlace found it: not there, there with a branch (or none: detached), or a read
 * that failed or timed out, which refuses any claim that needs it.
 */
export type PlaceRead =
  | { dir: string; there: false }
  | { dir: string; there: true; branch: string | undefined }
  | { dir: string; there: true; failed: string };

/**
 * Read the place `dir` for the rule: whether it is there and, if so, the branch checked out in it,
 * through gate-read (a timeout, a kill and a failed read each come back as a failure). Asking git
 * is refused inside a ledger write transaction (a registry guard: the ledger's transactions are
 * counted in src/db/sqlite.ts), so git never runs under the write lock; a place not there needs no git.
 */
export function readPlace(dir: string): PlaceRead {
  if (!existsSync(dir)) return { dir, there: false };
  if (inWriteTransaction()) throw new Error(`Orchid read the place ${dir} inside a ledger write transaction; place reads run before it (src/ledger/stream-place.ts).`);
  const r = currentBranch(dir);
  if (!r.ok) return { dir, there: true, failed: `${r.why}. ${r.fix}` };
  return { dir, there: true, branch: r.out?.replace(/^refs\/heads\//, "") };
}

/** What a stream claims: its branch, its place, or both. */
export interface PlaceClaim {
  id: string;
  branch?: string | null;
  worktree?: string | null;
}

/** Something already holding a branch or place: a live stream, or an open still making its place. */
export interface ClaimHolder {
  id: string;
  branch: string | null;
  worktree: string | null;
  /** An open that reserved the claim and is making its place (Ledger.reservePlace). */
  making?: boolean;
}

export interface ClaimContext {
  /** The project's main checkout, when known: its place, the orchestrator's and the worktrees folder are judged too. */
  root?: string;
  /** The claim's place is still to be made by Orchid: it must be `<project>-worktrees/<name>`, and it has no branch yet. */
  make?: boolean;
  /** The claim's place as readPlace found it, before the transaction; needed when the claim has a branch and a place. */
  place?: PlaceRead;
}

/**
 * A branch name as the one-branch-per-stream rule compares it (#317): without `refs/heads/`, `./`,
 * repeated or outer slashes, in Unicode NFC, and case-folded as filesystems that fold ref names do
 * (upper then lower case, so `ſ` reads as `s` and `ı` as `i`). Spellings git would refuse or read
 * as the same branch all compare equal: it may refuse more than git, never less.
 */
export function branchKey(branch: string): string {
  const plain = branch
    .normalize("NFC")
    .trim()
    .replace(/\/{2,}/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/^refs\/heads\//i, "")
    .replace(/\/+$/, "");
  return plain.toUpperCase().toLowerCase().normalize("NFC");
}

/** The branch as git names it in a place: without `refs/heads/`. */
const gitName = (branch: string) => branch.replace(/^refs\/heads\//, "");

function realOr(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Whether `dir` is, or lies inside, `place` (links followed). */
export function samePlaceOrInside(dir: string, place: string): boolean {
  const d = realOr(dir);
  const r = realOr(place);
  return d === r || d.startsWith(r + path.sep);
}

/** A live stream, or an open being made, that holds a claim's branch or place, and which of the two. */
export interface HolderConflict {
  holder: ClaimHolder;
  /** The claim's branch, when the holder has it. */
  branch?: string;
  /** The claim's place, when it is, or lies inside, the holder's. */
  place?: string;
  /** Why the claim may not stand, as the rule says it. */
  problem: string;
}

/**
 * The holder half of the rule: the other holder (live stream, or open being made) that has
 * `claim`'s branch (as branchKey compares them) or whose place `claim`'s place is or lies inside,
 * if any. It reads no place and runs no process. placeClaimProblem asks it first; the owner
 * watch's put-back of a merged or dropped stream asks only it (#374), since a stream's own place
 * holding another branch, none, or one git cannot read for a moment takes nothing from another stream.
 */
export function holderConflict(claim: PlaceClaim, holders: ClaimHolder[]): HolderConflict | undefined {
  const others = holders.filter((h) => h.id !== claim.id);
  if (claim.branch) {
    const key = branchKey(claim.branch);
    const h = others.find((o) => o.branch && branchKey(o.branch) === key);
    if (h) {
      const problem = h.making
        ? `Branch ${claim.branch} is being opened for stream ${h.id}; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`
        : `Branch ${claim.branch} is stream ${h.id}'s; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`;
      return { holder: h, branch: claim.branch, problem };
    }
  }
  const wt = claim.worktree;
  if (!wt) return undefined;
  const h = others.find((o) => o.worktree && samePlaceOrInside(wt, o.worktree));
  return h ? { holder: h, place: wt, problem: `${wt} is in stream ${h.id}'s place` } : undefined;
}

/**
 * Why `claim` may not stand, or undefined when it may:
 * - another holder has its branch or place (holderConflict);
 * - its place is, or lies inside, the main checkout or the orchestrator's place, or (when Orchid
 *   is to make it) is not `<project>-worktrees/<name>`;
 * - its place is already there with another branch checked out, or none, or git could not say
 *   (context.place, read before the transaction): a stream that records one branch while its place
 *   holds another works on the wrong one. A place not there yet holds no branch, so there is
 *   nothing to disagree with.
 */
export function placeClaimProblem(claim: PlaceClaim, holders: ClaimHolder[], context: ClaimContext = {}): string | undefined {
  const held = holderConflict(claim, holders);
  if (held) return held.problem;
  const wt = claim.worktree;
  if (!wt) return undefined;
  if (context.root) {
    const places = holders.filter((h) => h.id !== claim.id).map((o) => ({ id: o.id, worktree: o.worktree }));
    const judged = context.make ? streamPlaceName(context.root, wt, places) : placeTaken(context.root, wt, places);
    const problem = typeof judged === "string" ? judged : judged && "problem" in judged ? judged.problem : undefined;
    if (problem) return problem;
  }
  return checkoutProblem(claim, context);
}

/** The checkout half of the rule: why the branch `claim`'s place has checked out does not match it, or undefined. */
function checkoutProblem(claim: PlaceClaim, context: ClaimContext): string | undefined {
  const wt = claim.worktree;
  if (!wt || context.make || !claim.branch) return undefined;
  const at = context.place;
  if (!at || path.resolve(at.dir) !== path.resolve(wt)) return `Orchid did not read ${wt} before judging it; try again`;
  if (!at.there) return undefined;
  if ("failed" in at) return `Orchid could not tell which branch ${wt} has checked out: ${at.failed}`;
  if (at.branch === gitName(claim.branch)) return undefined;
  return `${wt} already exists with ${at.branch ? `branch ${at.branch}` : "no branch"} checked out, not ${claim.branch}. A stream records the branch its place has: use another place, or ${at.branch ? `branch ${at.branch}` : "check the branch out there first"}`;
}
