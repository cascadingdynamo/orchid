import { existsSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { protectedHold, protectedFilesChanged, cleanUpMerged, markMerged, type LandEnv } from "./land.js";
import { baseOf, landsLocally, mainFirst, streamTasks } from "./merge.js";
import { awaitingMerge } from "./next.js";
import { preMergeHold } from "./pre-merge.js";
import { spikeNeverLands } from "./spike.js";
import { reviewHold } from "./task-review.js";
import { recordLanding } from "./work-state.js";
import { noteProtectedWrite } from "../authority/protected-write.js";
import { runGit, spawnGit } from "../git/daemon-git.js";
import { fromGit } from "../git/reported-path.js";
import { blobAt, changedFiles, changes, commitAt, currentBranch, emptyTree, filteredFiles, isAncestor, mergedTree, symbolicTarget, WORKTREE, type Checked } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { openWarnings } from "../ledger/warnings.js";
import { GIT_OUTPUT, readText } from "../text/lines.js";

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

export const builtKey = (stream: string) => `stream.built:${stream}`;
export const taskBuiltKey = (task: string) => `task.built:${task}`;

/** Keep the commit a task of the stream was called done at: what its checks judged, and what may land. */
export function noteBuilt(ledger: Ledger, stream: string, commit: string, task?: string): void {
  ledger.setSetting(builtKey(stream), commit);
  if (task) ledger.setSetting(taskBuiltKey(task), commit);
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

/** Why the owner's ✅'d merge of `stream` is held, and whose move it is (landApproved); none while it is not held. */
export function landHold(ledger: Ledger, stream: string): LocalHold | undefined {
  const raw = ledger.getSetting(heldKey(stream));
  try {
    return raw ? (JSON.parse(raw) as LocalHold) : undefined;
  } catch {
    // Kept as bare text before who held it was kept: told again once, now with who.
    return undefined;
  }
}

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
    let sha = builtCommit(ledger, root, stream);
    // A merge of main and nothing else (mainFirst's task): the owner's yes still covers it.
    if (s && sha && sha !== value && awaitingMerge(ledger, s) && onlyMainMerged(root, env.config, value, sha)) {
      ledger.setSetting(key, sha);
      ledger.logEvent("stream.merge_approval_kept", { stream, approved: value, sha }, "supervisor");
    } else sha = sha === value ? value : undefined;
    if (!s || s.status === "merged" || s.status === "dropped" || !sha) {
      ledger.setSetting(key, undefined);
      ledger.setSetting(heldKey(stream), undefined);
      continue;
    }
    // Someone is at work in it again: what they make decides whether the yes still stands.
    if (!awaitingMerge(ledger, s)) continue;
    // A review started since the yes: the merge would take its worktree away (#710).
    const review = reviewHold(ledger, stream);
    const landing = review ? held("orchid", `Its task review is not over: ${review.text}. Orchid merges it once a review passes that work.`) : landLocally(env, stream, sha);
    if (landing.merged) {
      ledger.setSetting(key, undefined);
      ledger.setSetting(heldKey(stream), undefined);
    } else {
      const hold = JSON.stringify({ who: landing.hold.who, text: landing.hold.text });
      if (ledger.getSetting(heldKey(stream)) === hold) continue;
      ledger.setSetting(heldKey(stream), hold);
      ledger.logEvent("stream.merge_held", { stream, who: landing.hold.who, why: landing.hold.text }, "supervisor");
    }
    out.push({ stream, landing });
  }
  return out;
}

/**
 * Whether `built` is the approved commit with main merged in and nothing else: two parents, the
 * approved one and a commit on main, and the very tree git's own merge of them makes. A conflict
 * resolved by hand, or any fix after, changes the work, so it needs a new yes.
 */
function onlyMainMerged(root: string, config: LocalEnv["config"], approved: string, built: string): boolean {
  const parents = runGit(["-C", root, "rev-list", "--parents", "-n", "1", "--end-of-options", built], { cwd: root, what: "git rev-list" });
  if (!parents.ok) return false;
  const [, ...ps] = parents.out.trim().split(" ");
  const other = ps.length === 2 && ps.includes(approved) ? ps.find((x) => x !== approved) : undefined;
  if (!other) return false;
  const onMain = isAncestor(root, other, `refs/heads/${baseOf(config)}`);
  const empty = emptyTree(root);
  if (!onMain.ok || !onMain.out || !empty.ok) return false;
  const merged = mergedTree(root, other, approved, empty.out);
  const tree = runGit(["-C", root, "rev-parse", "--verify", "--end-of-options", `${built}^{tree}`], { cwd: root, what: "git rev-parse" });
  return merged.ok && !merged.out.conflicts.length && tree.ok && tree.out.trim() === merged.out.tree;
}

const held = (who: LocalHold["who"], text: string): LocalLanding => ({ merged: false, hold: { who, text } });
const unread = (r: Checked<unknown>) => held("orchid", r.ok ? "" : `${r.why}. ${r.fix}`);
const listed = (files: string[]) => `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;

/**
 * Merge `sha` of the stream into local main for the owner, then do what follows a merge. Safe to
 * run again: work already on main is only recorded. Neither the ✅ nor the command shows the
 * protected files it changes, so those ask on their own.
 */
export function landLocally(env: LocalEnv, stream: string, sha: string): LocalLanding {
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
    for (const t of streamTasks(ledger, stream)) recordLanding(ledger, t.id, { commit });
    ledger.logEvent("stream.merged_locally", { stream, base, sha, before, commit }, "supervisor");
    return { merged: true, base, commit, lines: cleanUpMerged(env, stream) };
  };
  const landed = isAncestor(root, sha, before);
  if (!landed.ok) return unread(landed);
  if (landed.out) return done(before);
  const onBranch = isAncestor(root, sha, `refs/heads/${s.branch}`);
  if (!onBranch.ok) return unread(onBranch);
  if (!onBranch.out) return held("stream", `${s.branch} no longer holds ${sha.slice(0, 7)}, the commit its checks passed on. Finish a task in the stream again.`);
  const busy = gitUnderWay(root, base);
  if (!busy.ok) return unread(busy);
  if (busy.out) return held("owner", `You are in the middle of a Git ${busy.out}. Finish or abort it; Orchid retries the merge on its next landing check while it runs.`);
  // Its checks ran on an older main: main goes in and they run again before it lands (#622).
  const behind = mainFirst(ledger, root, stream, sha, before);
  if (behind) return held(behind.queued ? "orchid" : "stream", behind.text);

  const review = preMergeHold(ledger, root, config, stream, { headSha: sha, baseSha: before });
  if (review) return held(review.kind === "findings" ? "stream" : review.kind === "owner" ? "owner" : "orchid", review.text);
  const guarded = protectedHold(ledger, root, config, stream, { headSha: sha, baseSha: before });
  // Its question is the owner's one notice.
  if (guarded.hold) return held("orchid", guarded.hold);

  // main is in `sha` (mainFirst): main moves to the commit the checks passed on.
  const commit = sha;
  const files = changedFiles(root, before, commit);
  if (!files.ok) return unread(files);
  const filtered = filteredFiles(root, before, commit);
  if (!filtered.ok) return unread(filtered);
  if (filtered.out.length) return held("owner", `Checking out ${listed(filtered.out)} would run a program your Git config names on the agents' work, outside the sandbox. Merge ${s.branch} yourself.`);

  const at = currentBranch(root);
  if (!at.ok) return unread(at);
  if (at.out === baseRef) {
    const mine = ownersWork(root, commit, files.out);
    if (!mine.ok) return unread(mine);
    if (mine.out.clash.length) return held("owner", inTheWay(mine.out.clash));
    // Already what the merge writes (a merge cut short): git takes the file once the index says so.
    for (const e of mine.out.same) {
      const r = runGit(["-C", root, "update-index", "--add", "--cacheinfo", `${e.mode},${e.oid},${e.file}`], { cwd: root, what: "git update-index" });
      if (!r.ok) return held("orchid", `${r.why}.`);
    }
    const protectedFiles = protectedFilesChanged(root, config, sha, before).files;
    const m = spawnGit(["-C", root, "merge", "-q", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", commit], { cwd: root, encoding: "utf8" });
    if (m.status !== 0) {
      // git names what it would write over (staged, hidden or ignored work) one to a line, after a tab.
      const lines = String(m.stderr ?? "").split(GIT_OUTPUT);
      const named = lines.filter((l) => l.startsWith("\t")).map((l) => l.trim());
      if (named.length) return held("owner", inTheWay(named));
      return held("orchid", `git merge failed: ${m.error?.message ?? lines.find((l) => l.trim() && !l.startsWith("hint:")) ?? `exit ${m.status}`}.`);
    }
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

const inTheWay = (files: string[]) =>
  `You have uncommitted work in ${listed(files)}, which it changes too. Commit or move ${files.length === 1 ? "that file" : "those files"}; Orchid then merges it on its own.`;

interface Written {
  file: string;
  mode: string;
  oid: string;
}

/**
 * The owner's uncommitted files the merge writes to: those it would write over (`clash`; git refuses
 * most of them too, this names them), and those that already hold what it writes (`same`).
 */
function ownersWork(root: string, commit: string, files: string[]): Checked<{ clash: string[]; same: Written[] }> {
  const dirty = changes(root, "HEAD", WORKTREE);
  if (!dirty.ok) return dirty;
  const differs = changes(root, commit, WORKTREE);
  if (!differs.ok) return differs;
  const added = changes(root, "HEAD", commit, "A");
  if (!added.ok) return added;
  const touched = new Set(files);
  // Tracked: dirty ones. Untracked: a file where it adds one; a folder there is git's to judge.
  const there = (f: string) => {
    try {
      return !lstatSync(path.join(root, f)).isDirectory();
    } catch {
      return false;
    }
  };
  const tracked = dirty.out.filter((f) => touched.has(f));
  const clash = new Set<string>();
  const same: Written[] = [];
  for (const file of new Set([...tracked, ...added.out.filter(there)])) {
    const r = runGit(["--literal-pathspecs", "-C", root, "ls-tree", "-z", commit, "--", file], { cwd: root, what: "git ls-tree" });
    if (!r.ok) return r;
    const [mode, , oid] = r.out.slice(0, Math.max(0, r.out.indexOf("\t"))).split(" ");
    let holds = tracked.includes(file) && !differs.out.includes(file);
    if (!holds && oid && mode !== "120000" && there(file) && !lstatSync(path.join(root, file)).isSymbolicLink()) {
      const h = runGit(["-C", root, "hash-object", "--no-filters", "--", file], { cwd: root, what: "git hash-object" });
      if (!h.ok) return h;
      holds = h.out.trim() === oid;
    }
    if (!holds) clash.add(file);
    else if (mode && oid) same.push({ file, mode, oid });
  }
  return { ok: true, out: { clash: [...clash].sort(), same } };
}

/**
 * What git is in the middle of in the main checkout, or in any other worktree that took `base` to
 * rebase or bisect it: its HEAD is detached meanwhile, so `base` looks free to move and is not.
 */
function gitUnderWay(root: string, base: string): Checked<string | undefined> {
  const r = runGit(["-C", root, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd: root, what: "git rev-parse" });
  if (!r.ok) return r;
  const [own, common] = r.out.split(GIT_OUTPUT).map((p) => fromGit(p)) as [string, string];
  const marks: [string, string][] = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"], ["sequencer", "cherry-pick or revert"], ["BISECT_LOG", "bisect"]];
  const here = marks.find(([f]) => existsSync(path.join(own, f)));
  if (here) return { ok: true, out: here[1] };
  const linked = path.join(common, "worktrees");
  for (const dir of [common, ...(existsSync(linked) ? readdirSync(linked).map((n) => path.join(linked, n)) : [])]) {
    for (const [f, what, name] of [["rebase-merge/head-name", "rebase", `refs/heads/${base}`], ["rebase-apply/head-name", "rebase", `refs/heads/${base}`], ["BISECT_START", "bisect", base]] as const) {
      const file = path.join(dir, f);
      if (existsSync(file) && readText(file).trim() === name) return { ok: true, out: `${what} of ${base} in another worktree` };
    }
  }
  return { ok: true, out: undefined };
}

/** The worktree with `ref` checked out, or undefined. */
function checkedOutAt(root: string, ref: string): Checked<string | undefined> {
  const r = runGit(["-C", root, "worktree", "list", "--porcelain"], { cwd: root, what: "git worktree list" });
  if (!r.ok) return r;
  let place = "";
  for (const line of r.out.split(GIT_OUTPUT)) {
    if (line.startsWith("worktree ")) place = line.slice("worktree ".length);
    else if (line === `branch ${ref}`) return { ok: true, out: place };
  }
  return { ok: true, out: undefined };
}

/** Whether a finished stream waits for the owner to say merge: no PR does it, and they have not said yes yet. */
export function waitsForOwner(env: LocalEnv, stream: string): boolean {
  const s = env.ledger.getStream(stream);
  return !!s?.branch && awaitingMerge(env.ledger, s) && !spikeNeverLands(env.ledger, stream) && streamTasks(env.ledger, stream).length > 0 && !env.ledger.getSetting(`${LAND_APPROVED_PREFIX}${stream}`) && landsLocally(env.root, env.config);
}
