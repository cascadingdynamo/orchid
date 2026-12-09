import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { checkedOutBranch, placeTaken, streamPlaceName } from "../git/admin.js";

/**
 * The one place-and-branch rule for streams (#332; #317 class 5). Every write that sets a stream's
 * branch or place asks it: `stream open` before it makes anything on disk, and the ledger again
 * inside addStream's and updateStream's own transactions (the authority), so `stream update
 * --branch` and `--worktree` and any other path are judged the same way. A static guard
 * (test/ledger/stream-place.test.ts) holds every ledger write of a stream's branch or worktree to it.
 */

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

/**
 * Why `claim` may not stand, or undefined when it may:
 * - its branch is another holder's (as branchKey compares them);
 * - its place is, or lies inside, the main checkout, the orchestrator's place or another holder's
 *   place, or (when Orchid is to make it) is not `<project>-worktrees/<name>`;
 * - its place is already there with another branch checked out, or none: a stream that records one
 *   branch while its place holds another works on the wrong one. A place not there yet holds no
 *   branch, so there is nothing to disagree with.
 */
export function placeClaimProblem(claim: PlaceClaim, holders: ClaimHolder[], context: ClaimContext = {}): string | undefined {
  const others = holders.filter((h) => h.id !== claim.id);
  if (claim.branch) {
    const key = branchKey(claim.branch);
    const h = others.find((o) => o.branch && branchKey(o.branch) === key);
    if (h) {
      return h.making
        ? `Branch ${claim.branch} is being opened for stream ${h.id}; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`
        : `Branch ${claim.branch} is stream ${h.id}'s; one branch belongs to one stream. Use another branch, or work in stream ${h.id}.`;
    }
  }
  const wt = claim.worktree;
  if (!wt) return undefined;
  const places = others.map((o) => ({ id: o.id, worktree: o.worktree }));
  if (context.root) {
    const judged = context.make ? streamPlaceName(context.root, wt, places) : placeTaken(context.root, wt, places);
    const problem = typeof judged === "string" ? judged : judged && "problem" in judged ? judged.problem : undefined;
    if (problem) return problem;
  } else {
    const owner = places.find((o) => o.worktree && samePlaceOrInside(wt, o.worktree));
    if (owner) return `${wt} is in stream ${owner.id}'s place`;
  }
  if (context.make || !claim.branch || !existsSync(wt)) return undefined;
  const there = checkedOutBranch(wt);
  if (there === gitName(claim.branch)) return undefined;
  return `${wt} already exists with ${there ? `branch ${there}` : "no branch"} checked out, not ${claim.branch}. A stream records the branch its place has: use another place, or ${there ? `branch ${there}` : "check the branch out there first"}`;
}
