import { lstatSync } from "node:fs";
import path from "node:path";
import { protectedHold, protectedFilesChanged, cleanUpMerged, markMerged, type LandEnv } from "./land.js";
import { baseOf, prRequired, streamTasks } from "./merge.js";
import { awaitingMerge } from "./next.js";
import { preMergeHold } from "./pre-merge.js";
import { spikeNeverLands } from "./spike.js";
import { noteProtectedWrite } from "../authority/protected-write.js";
import { runGit } from "../git/daemon-git.js";
import { blobAt, changedFiles, changes, commitAt, currentBranch, emptyTree, filteredFiles, isAncestor, mergedTree, mergeDrivers, mergeInputs, symbolicTarget, WORKTREE, type Checked } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { openWarnings } from "../ledger/warnings.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Landing on local main, where streams don't land through PRs (#609). The owner's ✅ on a finished
 * stream (or their own `orchid stream merge`) is the authority; Orchid does the merge, so nobody
 * runs Git. It merges the commit the stream's checks passed on, never whatever the branch holds by
 * then, runs no hook, merge driver or filter program, and writes over no uncommitted work.
 */

export type LocalEnv = Pick<LandEnv, "ledger" | "root" | "config">;

/** Why a stream is not merged, and who can change that: its own work, the owner, or Orchid (a review, git). */
export interface LocalHold {
  who: "stream" | "owner" | "orchid";
  text: string;
}

export type LocalLanding = { merged: true; base: string; commit: string; lines: string[] } | { merged: false; hold: LocalHold };

const builtKey = (stream: string) => `stream.built:${stream}`;

/** Keep the commit a task of the stream was called done at: what its checks judged, and what may land. */
export function noteBuilt(ledger: Ledger, stream: string, commit: string): void {
  ledger.setSetting(builtKey(stream), commit);
}

/**
 * The commit a finished stream may land: where its last task was called done. A stream finished
 * before Orchid kept that has one only if a task of it passed its tests on the branch's commit.
 */
export function builtCommit(ledger: Ledger, root: string, stream: string): string | undefined {
  const kept = ledger.getSetting(builtKey(stream));
  if (kept) return kept;
  const branch = ledger.getStream(stream)?.branch;
  const tip = branch ? commitAt(root, `refs/heads/${branch}`) : undefined;
  const sha = tip?.ok ? tip.out : undefined;
  return sha && streamTasks(ledger, stream).some((t) => ledger.passingRun(t.id, sha)) ? sha : undefined;
}

/** The owner's yes to merging a stream, by the commit they were shown: an owner setting (src/authority/applied.ts). */
export const LAND_APPROVED_PREFIX = "land.approved:";

/** Record the owner's ✅ for merging `stream` at `sha`. Only the owner's own press may call this. */
export function approveLanding(ledger: Ledger, stream: string, sha: string): void {
  ledger.setSetting(`${LAND_APPROVED_PREFIX}${stream}`, sha);
  ledger.logEvent("stream.merge_approved", { stream, sha, via: "discord" }, "owner");
}

const heldKey = (stream: string) => `land.held:${stream}`;

/**
 * Merge every stream the owner approved. One that can't merge yet keeps its approval and is tried
 * again on the next pass, so a file the owner puts away lets it through; the reason is told once.
 * Work that changed since the approval needs a new ✅.
 */
export function landApproved(env: LocalEnv): { stream: string; landing: LocalLanding }[] {
  const { ledger, root } = env;
  const out: { stream: string; landing: LocalLanding }[] = [];
  for (const { key, value } of ledger.settingsWithPrefix(LAND_APPROVED_PREFIX)) {
    const stream = key.slice(LAND_APPROVED_PREFIX.length);
    const s = ledger.getStream(stream);
    if (!s || s.status === "merged" || s.status === "dropped" || builtCommit(ledger, root, stream) !== value) {
      ledger.setSetting(key, undefined);
      ledger.setSetting(heldKey(stream), undefined);
      continue;
    }
    // Someone is at work in it again: what they make decides whether the yes still stands.
    if (!awaitingMerge(ledger, s)) continue;
    const landing = landLocally(env, stream, value);
    if (landing.merged) {
      ledger.setSetting(key, undefined);
      ledger.setSetting(heldKey(stream), undefined);
    } else {
      if (ledger.getSetting(heldKey(stream)) === landing.hold.text) continue;
      ledger.setSetting(heldKey(stream), landing.hold.text);
      ledger.logEvent("stream.merge_held", { stream, who: landing.hold.who, why: landing.hold.text }, "supervisor");
    }
    out.push({ stream, landing });
  }
  return out;
}

const held = (who: LocalHold["who"], text: string): LocalLanding => ({ merged: false, hold: { who, text } });
const unread = (r: Checked<unknown>) => held("orchid", r.ok ? "" : `${r.why}. ${r.fix}`);
const listed = (files: string[]) => `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;

/**
 * Merge `sha` of the stream into local main for the owner, then do what follows a merge. Safe to
 * run again: work already on main is only recorded. `terminal`: the owner runs it themselves, so
 * their yes covers the protected files too, as it does for a PR.
 */
export function landLocally(env: LocalEnv, stream: string, sha: string, o: { terminal?: boolean } = {}): LocalLanding {
  const { ledger, root, config } = env;
  const base = baseOf(config);
  const baseRef = `refs/heads/${base}`;
  const s = ledger.getStream(stream);
  if (!s?.branch) return held("orchid", `Stream ${stream} has no branch to merge.`);
  const spike = spikeNeverLands(ledger, stream);
  if (spike) return held("orchid", spike);
  const unfinished = streamTasks(ledger, stream).filter((t) => t.status !== "done");
  if (unfinished.length) return held("stream", `Tasks not done: ${unfinished.map((t) => `${t.id} (${t.status})`).join(", ")}.`);
  const warned = streamTasks(ledger, stream).flatMap((t) => openWarnings(ledger, t.id).map((w) => `${t.id} (${w.rule})`));
  if (warned.length) return held("stream", `Review warnings with no fix or reason yet: ${warned.join(", ")}.`);

  // A main that is another branch's alias would move that branch.
  const alias = symbolicTarget(root, baseRef);
  if (!alias.ok) return unread(alias);
  if (alias.out) return held("owner", `${base} points at ${alias.out} in this repository, so Orchid won't move it.`);
  const main = commitAt(root, baseRef);
  if (!main.ok) return unread(main);
  if (!main.out) return held("owner", `There is no ${base} branch to merge into.`);
  const before = main.out;
  const done = (commit: string): LocalLanding => {
    markMerged(env, stream);
    ledger.logEvent("stream.merged_locally", { stream, base, sha, before, commit }, "supervisor");
    return { merged: true, base, commit, lines: cleanUpMerged(env, stream) };
  };
  const landed = isAncestor(root, sha, before);
  if (!landed.ok) return unread(landed);
  if (landed.out) return done(before);
  const onBranch = isAncestor(root, sha, `refs/heads/${s.branch}`);
  if (!onBranch.ok) return unread(onBranch);
  if (!onBranch.out) return held("stream", `${s.branch} no longer holds ${sha.slice(0, 7)}, the commit its checks passed on. Finish a task in the stream again.`);

  const review = preMergeHold(ledger, root, config, stream, { headSha: sha, baseSha: before });
  if (review) return held(review.kind === "findings" ? "stream" : "orchid", review.text);
  if (!o.terminal) {
    const guarded = protectedHold(ledger, root, config, stream, { headSha: sha, baseSha: before });
    // Its question is the owner's one notice.
    if (guarded.hold) return held("orchid", guarded.hold);
  }

  const target = mergeTarget(root, before, sha, `Merge ${s.branch}`);
  if ("hold" in target) return { merged: false, hold: target.hold };
  const { commit } = target;
  const files = changedFiles(root, before, commit);
  if (!files.ok) return unread(files);
  const filtered = filteredFiles(root, before, commit);
  if (!filtered.ok) return unread(filtered);
  if (filtered.out.length) return held("owner", `Checking out ${listed(filtered.out)} would run a program your Git config names on the agents' work, outside the sandbox. Merge ${s.branch} yourself.`);

  const at = currentBranch(root);
  if (!at.ok) return unread(at);
  if (at.out === baseRef) {
    const problem = overwrites(root, commit, files.out);
    if (problem) return { merged: false, hold: problem };
    const protectedFiles = protectedFilesChanged(root, config, sha, before).files;
    const m = runGit(["-C", root, "merge", "-q", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", commit], { cwd: root, what: "git merge" });
    if (!m.ok) return held("orchid", `${m.why}.`);
    // The owner's yes covered these: the watch over them takes the new text as Orchid's own write.
    for (const f of protectedFiles) {
      const text = blobAt(root, commit, f.path);
      if (text.ok && text.out.kind === "file") noteProtectedWrite(path.join(root, f.path), text.out.text);
    }
  } else {
    const elsewhere = checkedOutAt(root, baseRef);
    if (!elsewhere.ok) return unread(elsewhere);
    if (elsewhere.out) return held("owner", `${base} is checked out in ${elsewhere.out}, where Orchid can't update the files. Switch ${root} to ${base}, or close that one.`);
    const m = runGit(["-C", root, "update-ref", "-m", `orchid: merge ${s.branch}`, baseRef, commit, before], { cwd: root, what: "git update-ref" });
    if (!m.ok) return held("orchid", `${m.why}.`);
  }
  const now = commitAt(root, baseRef);
  return now.ok && now.out === commit ? done(commit) : held("orchid", `Git did not move ${base} to ${commit.slice(0, 7)}.`);
}

/** The commit main moves to: the stream's own where main has not moved, else a merge of both, made without a checkout. */
function mergeTarget(root: string, before: string, sha: string, message: string): { commit: string } | { hold: LocalHold } {
  const bad = (r: Checked<unknown>) => ({ hold: { who: "orchid" as const, text: r.ok ? "" : `${r.why}. ${r.fix}` } });
  const ff = isAncestor(root, before, sha);
  if (!ff.ok) return bad(ff);
  if (ff.out) return { commit: sha };
  const empty = emptyTree(root);
  if (!empty.ok) return bad(empty);
  const drivers = mergeDrivers(root);
  if (!drivers.ok) return bad(drivers);
  const inputs = mergeInputs(root, before, sha, empty.out, drivers.out);
  if (!inputs.ok) return bad(inputs);
  if (inputs.out.picked.length) return { hold: { who: "owner", text: `Merging it would run merge programs your Git config names (${inputs.out.picked.join(", ")}) on the agents' work, outside the sandbox. Merge it yourself.` } };
  const merged = mergedTree(root, before, sha, empty.out);
  if (!merged.ok) return bad(merged);
  const conflicts = [...new Set([...merged.out.conflicts, ...inputs.out.unmergeable])].sort();
  if (conflicts.length) return { hold: { who: "stream", text: `It conflicts with main in ${listed(conflicts)}.` } };
  const made = runGit(["-C", root, "commit-tree", merged.out.tree, "-p", before, "-p", sha, "-m", message], { cwd: root, what: "git commit-tree" });
  return made.ok ? { commit: made.out.trim() } : { hold: { who: "owner", text: `${made.why}.` } };
}

/** The owner's uncommitted work the merge would write over, or undefined. Git refuses these too; this names them. */
function overwrites(root: string, commit: string, files: string[]): LocalHold | undefined {
  const bad = (r: Checked<unknown>): LocalHold => ({ who: "orchid", text: r.ok ? "" : `${r.why}. ${r.fix}` });
  const dirty = changes(root, "HEAD", WORKTREE);
  if (!dirty.ok) return bad(dirty);
  const added = changes(root, "HEAD", commit, "A");
  if (!added.ok) return bad(added);
  const touched = new Set(files);
  const there = (f: string) => {
    try {
      lstatSync(path.join(root, f));
      return true;
    } catch {
      return false;
    }
  };
  const clash = [...new Set([...dirty.out.filter((f) => touched.has(f)), ...added.out.filter(there)])].sort();
  if (!clash.length) return undefined;
  return { who: "owner", text: `You have uncommitted work in ${listed(clash)}, which it changes too. Commit or move ${clash.length === 1 ? "that file" : "those files"}; Orchid then merges it on its own.` };
}

/** The worktree with `ref` checked out, or undefined. */
function checkedOutAt(root: string, ref: string): Checked<string | undefined> {
  const r = runGit(["-C", root, "worktree", "list", "--porcelain"], { cwd: root, what: "git worktree list" });
  if (!r.ok) return r;
  let place = "";
  for (const line of r.out.split(LINE_BREAK)) {
    if (line.startsWith("worktree ")) place = line.slice("worktree ".length);
    else if (line === `branch ${ref}`) return { ok: true, out: place };
  }
  return { ok: true, out: undefined };
}

/** Whether a finished stream waits for the owner to say merge: no PR does it, and they have not said yes yet. */
export function waitsForOwner(env: LocalEnv, stream: string): boolean {
  const s = env.ledger.getStream(stream);
  return !!s?.branch && awaitingMerge(env.ledger, s) && !spikeNeverLands(env.ledger, stream) && streamTasks(env.ledger, stream).length > 0 && !env.ledger.getSetting(`${LAND_APPROVED_PREFIX}${stream}`) && !prRequired(env.root, env.config).on;
}
