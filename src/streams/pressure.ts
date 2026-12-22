import type { OrchidConfig } from "../config.js";
import type { Ledger, Stream, Task } from "../ledger/ledger.js";
import { awaitingMerge, holdsSlot, ownsPath, planFiles, streamArea } from "./next.js";
import { changedAgainstBase, unknownChanges } from "./pre-merge.js";
import { reviewHold } from "./task-review.js";
import { savedPr } from "./work-state.js";

/**
 * Finish before starting (#319): integration pressure. When more of Orchid's own PRs are stuck
 * than this project normally has waiting, finishing them comes first, and new work that would add
 * to the jam (it changes the same files, or depends on the stuck work) waits. Independent work still
 * starts, and nothing here is a fixed PR limit: the norm is measured from the project's own landings.
 *
 * The one owner of the signal. The land pass records why each PR waits (recordWait); canOpen,
 * `orchid next`, the account claim and status read it only through integrationPressure, blockedBy,
 * pressureLines and waitLabel, and the verification stage (verify-stage.ts, #339) through headWaits.
 * Nothing else reads a `land.wait:` setting.
 *
 * What counts is only what Orchid can act on: review fixes, open findings, failed CI, a PR behind
 * its branch, and fix rounds already under way. Waits on CI runners, reviewers or the owner are
 * shown but never slow new starts by themselves; one that lasts longer than 9 in 10 of this
 * project's landings counts as risk, because unmerged work piles up and can conflict. Other
 * people's PRs are never read: only the ledger's own streams and events.
 */

/** Why a PR does not merge yet, as one kind; the text is what the land pass says about it. */
export const WAIT_KINDS = [
  // Orchid can act on these now.
  "changes", // a reviewer with write access asked for changes
  "changes-held", // changes only the owner turns into work: their no, a review without write access, open threads
  "findings", // review warnings or a blind review's findings with no fix yet
  "ci-failed", // a required check failed
  "stale-head", // the PR is not at the branch's head
  "tasks", // the stream has unfinished tasks (a fix round under way)
  "orchestrator", // the orchestrator's look at pre-merge findings not called corrections (#623): its own to-do, never a finish task
  // Outside Orchid's own work: shown, never a reason to slow new starts by themselves.
  "ci-queued", // required checks wait for a CI runner, or have not reported yet
  "ci-running", // required checks are running
  "review-pending", // the blind review before merge has not reported
  "owner", // the owner's yes
  // Another of Orchid's open PRs really conflicts with it (git merge-tree, conflicts.ts, #429).
  "conflict",
  // Orchid sorts these out on its own next pass (no PR yet, links, the base can't be read).
  "setup",
] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/** One reason a PR waits: its kind, and the sentence the land pass reports. */
export interface Wait {
  kind: WaitKind;
  text: string;
  /**
   * An infrastructure blocker on a "ci-queued" wait (#260): a required check no runner took even
   * after Orchid reran it once, as "no runner was available for <check> on <sha>, …". Shown in
   * status, next and the board, apart from failed CI.
   */
  blocker?: string;
}

const ACTIONABLE = new Set<WaitKind>(["changes", "changes-held", "findings", "ci-failed", "stale-head", "tasks"]);
// The orchestrator's look (#623) is its own step in `orchid next`, never a fix round: no slot is kept for it.
const EXTERNAL = new Set<WaitKind>(["ci-queued", "ci-running", "review-pending", "owner", "orchestrator"]);

export const isActionable = (k: WaitKind) => ACTIONABLE.has(k);

/** What the land pass last saw for a stream's PR (`land.wait:<stream>`), read only here. */
interface WaitRecord {
  pr: number;
  head: string;
  kinds: WaitKind[];
  /** When the PR's current actionable wait began; kept while one lasts, reset when none is left. */
  actionableSince?: string;
  /** When its wait only on others began; kept while it lasts. */
  externalSince?: string;
  /** The files the PR changes against the base, read once per head. */
  files: string[];
  /** The land pass that last wrote it: one more than the passes completed then (landPassDone). */
  pass?: number;
  /** The PR's infrastructure blocker, from its waits (#260). */
  blocker?: string;
  /** With a `conflict` wait: the paths where it really conflicts with another of Orchid's PRs (conflicts.ts). */
  conflicts?: string[];
  /** When the pass wrote it. */
  at?: string;
}

const waitKey = (stream: string) => `land.wait:${stream}`;

function readWait(ledger: Ledger, stream: string, fresh = true): WaitRecord | undefined {
  try {
    const v = JSON.parse(ledger.getSetting(waitKey(stream)) ?? "null") as WaitRecord | null;
    if (!v || typeof v.pr !== "number" || !Array.isArray(v.kinds)) return undefined;
    if (fresh && !(passesDone(ledger) - (v.pass ?? -Infinity) < STALE_PASSES)) return undefined;
    return { ...v, files: Array.isArray(v.files) ? v.files : [] };
  } catch {
    return undefined;
  }
}

/**
 * Record why the stream's PR waits, from the land pass. The `*Since` times stay while their class
 * of wait lasts on the same head and start again on a new head; the changed files are read from git
 * once per head (`files` given, as in tests, skips git).
 */
export function recordWait(ledger: Ledger, o: { root: string; config: OrchidConfig }, stream: string, pr: { number: number; headSha?: string }, waits: Wait[], now = Date.now(), files?: string[]): void {
  // Any age: a PR that waited while no pass ran has still waited since then.
  const old = readWait(ledger, stream, false);
  const head = pr.headSha ?? "";
  const same = old && old.pr === pr.number && old.head === head;
  // A conflict found on this head stays until the end-of-pass check (conflicts.ts) says otherwise.
  const kinds = [...new Set([...waits.map((w) => w.kind), ...(same && old.kinds.includes("conflict") ? (["conflict"] as const) : [])])];
  const at = new Date(now).toISOString();
  const actionable = kinds.some(isActionable);
  const external = !actionable && kinds.some((k) => EXTERNAL.has(k));
  let changed = files ?? (same ? old.files : undefined);
  if (!changed) {
    const c = head ? changedAgainstBase(o.root, o.config, head) : undefined;
    changed = c && !unknownChanges(o.config, head, c) ? c.names : [];
  }
  const rec: WaitRecord = {
    pr: pr.number,
    head,
    kinds,
    actionableSince: actionable ? (same && old.actionableSince) || at : undefined,
    externalSince: external ? (same && old.externalSince) || at : undefined,
    files: changed,
    pass: passesDone(ledger) + 1,
    blocker: waits.find((w) => w.blocker)?.blocker,
    conflicts: kinds.includes("conflict") ? old?.conflicts : undefined,
    at,
  };
  ledger.setSetting(waitKey(stream), JSON.stringify(rec));
}

/**
 * The land pass refreshes a record on every pass (every LAND_PASS_MS). One not refreshed for
 * STALE_PASSES passes is from a pass that no longer runs (landing turned off, the pass failing)
 * and is ignored, so an old wait never holds work forever. Age is counted in completed passes,
 * never in wall-clock time (#434): while no pass runs (a slow pass, the daemon down, the machine
 * asleep) nothing is refreshed, and nothing ages either.
 */
export const LAND_PASS_MS = 5 * 60_000;
const STALE_PASSES = 3;
const PASSES_KEY = "land.passes";

export const passesDone = (ledger: Ledger) => Number(ledger.getSetting(PASSES_KEY) ?? 0) || 0;

/** The daemon's land pass for this project has ended, whatever it did (landing off, held, failed). */
export function landPassDone(ledger: Ledger): void {
  ledger.setSetting(PASSES_KEY, String(passesDone(ledger) + 1));
}

/**
 * Why the stream's saved PR waits now, as the land pass last recorded it: the PR, the head it saw,
 * and the kinds. Undefined when there is no fresh record for that PR.
 */
export function headWaits(ledger: Ledger, stream: string): { pr: number; head: string; kinds: WaitKind[]; at?: string } | undefined {
  const rec = readWait(ledger, stream);
  const pr = savedPr(ledger, stream);
  return rec && pr && rec.pr === pr.number ? { pr: rec.pr, head: rec.head, kinds: rec.kinds, at: rec.at } : undefined;
}

/** A merged, dropped or closed PR's stream waits on nothing. */
export function clearWait(ledger: Ledger, stream: string): void {
  ledger.setSetting(waitKey(stream), undefined);
}

/** How this project lands its own PRs: from its own `stream.pr_opened` and `stream.pr_merged` events. */
export interface LandingHistory {
  /** Landings measured (the last 20 at most). */
  landings: number;
  /** Median open-to-merge time, ms. */
  medianMs?: number;
  /** 90th percentile of open-to-merge time, ms: longer than this is a prolonged wait. */
  p90Ms?: number;
  /**
   * How many of its own PRs this project normally has waiting at once: landing rate times the
   * median time to land (Little's law). With fewer than 3 landings, half the stream cap.
   */
  baseline: number;
}

/** The landings history counts; fewer than this and there is no norm to compare with yet. */
const MIN_LANDINGS = 3;
const WINDOW = 20;

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

export function landingHistory(ledger: Ledger, config: Pick<OrchidConfig, "maxStreams">): LandingHistory {
  const opened = new Map<string, number>();
  const pairs: { open: number; merged: number }[] = [];
  const events = [...ledger.listEvents({ kind: "stream.pr_opened", limit: 5000 }), ...ledger.listEvents({ kind: "stream.pr_merged", limit: 5000 })].sort((a, b) => a.id - b.id);
  for (const e of events) {
    const stream = typeof e.payload.stream === "string" ? e.payload.stream : undefined;
    if (!stream) continue;
    const at = Date.parse(e.ts);
    if (e.kind === "stream.pr_opened") {
      if (!opened.has(stream)) opened.set(stream, at);
    } else if (opened.has(stream)) {
      pairs.push({ open: opened.get(stream)!, merged: at });
      opened.delete(stream);
    }
  }
  const last = pairs.slice(-WINDOW);
  const fallback = Math.max(1, Math.ceil(config.maxStreams / 2));
  if (last.length < MIN_LANDINGS) return { landings: last.length, baseline: fallback };
  const times = last.map((p) => p.merged - p.open).sort((a, b) => a - b);
  const medianMs = quantile(times, 0.5);
  const span = Math.max(...last.map((p) => p.merged)) - Math.min(...last.map((p) => p.open));
  const rate = span > 0 ? last.length / span : 0;
  return { landings: last.length, medianMs, p90Ms: quantile(times, 0.9), baseline: Math.max(1, rate * medianMs) };
}

/** One of Orchid's own unmerged PRs and why it waits. */
export interface PrWait {
  stream: string;
  pr?: number;
  kinds: WaitKind[];
  /** fixing: a fix round is under way; actionable: Orchid can act on it now; conflict: it really conflicts with another of Orchid's PRs; prolonged: a wait on others past the norm; external: a wait on others. */
  state: "fixing" | "actionable" | "conflict" | "prolonged" | "external";
  since?: string;
  files: string[];
  /** No runner was available for one of its required checks (#260). */
  blocker?: string;
}

export interface Pressure {
  /** More PRs are stuck than this project normally has waiting. */
  on: boolean;
  /** Stuck PRs: fix rounds under way, actionable waits, prolonged waits on others. New work in their files waits. */
  stuck: PrWait[];
  /** PRs waiting only on others (CI runners, reviewers, the owner): shown, never a reason to wait. */
  external: PrWait[];
  history: LandingHistory;
  /** Stuck PRs Orchid can act on with no fix round under way: each will need a slot to finish. */
  finishingNeeded: number;
  /** The globs of generated files (generatedPaths): they never hold work. */
  generated: string[];
}

const LIVE = new Set(["open", "review"]);

/** Integration pressure now, from the ledger alone: this project's own streams and events. */
export function integrationPressure(ledger: Ledger, config: Pick<OrchidConfig, "maxStreams" | "generated">, now = Date.now()): Pressure {
  const history = landingHistory(ledger, config);
  const stuck: PrWait[] = [];
  const external: PrWait[] = [];
  for (const s of ledger.listStreams()) {
    if (!LIVE.has(s.status)) continue;
    const pr = savedPr(ledger, s.id);
    if (!pr) continue;
    const rec = readWait(ledger, s.id);
    const known = rec && rec.pr === pr.number ? rec : undefined;
    const base = { stream: s.id, pr: pr.number, kinds: known?.kinds ?? [], files: known?.files ?? [], ...(known?.blocker ? { blocker: known.blocker } : {}) };
    if (holdsSlot(ledger, s)) {
      stuck.push({ ...base, state: "fixing", since: known?.actionableSince });
      continue;
    }
    if (!known || !awaitingMerge(ledger, s)) continue;
    if (known.kinds.some(isActionable)) stuck.push({ ...base, state: "actionable", since: known.actionableSince });
    // It holds only the paths where it really collides, never its folders (#429).
    else if (known.kinds.includes("conflict")) stuck.push({ ...base, files: known.conflicts ?? [], state: "conflict" });
    else if (known.externalSince) {
      const waited = now - Date.parse(known.externalSince);
      const prolonged = history.p90Ms !== undefined && waited > history.p90Ms;
      (prolonged ? stuck : external).push({ ...base, state: prolonged ? "prolonged" : "external", since: known.externalSince });
    }
  }
  return { on: stuck.length > history.baseline, stuck, external, history, finishingNeeded: stuck.filter((w) => w.state === "actionable").length, generated: generatedPaths(config) };
}

/**
 * Files tooling rebuilds, which never hold work and never make a real conflict: a change to them is
 * regenerated after the other lands. Narrow on purpose, since a project's hand-written `.d.ts` or
 * patched vendor code is real work.
 */
const GENERATED = ["**/dist/**", "**/node_modules/**", "**/*.min.js"];

/**
 * The globs of generated files: the list above and the paths the owner declares in `generated`
 * (#463, config.generated), which `orchid stream regenerate` rebuilds on a merge of main (#475).
 * Matched as that merge matches them (ownsPath, as regenerateOnly does), never by a second matcher.
 */
export const generatedPaths = (config: Pick<OrchidConfig, "generated">): string[] => [...GENERATED, ...config.generated.flatMap((g) => g.paths)];
/** Whether `file` is written by hand: in none of `generated` (generatedPaths). */
export const authored = (file: string, generated: string[]) => !ownsPath(generated, file);

/**
 * Why `task` would worsen the jam: it changes files a stuck PR changes or works in, or it depends on
 * a task in one. Undefined when it is independent. A PR stuck only on a conflict with another of
 * Orchid's PRs holds only the paths that conflict (#429). Generated files never hold. Critical work
 * is never held here (canOpen's exception), and a task with no plan files is judged by its
 * dependencies alone.
 */
export function blockedBy(ledger: Ledger, task: Task, p: Pressure): string | undefined {
  if (!p.stuck.length || task.severity === "critical") return undefined;
  const files = planFiles(task);
  for (const w of p.stuck) {
    if (task.stream_id === w.stream) continue;
    const pr = w.pr ? `PR #${w.pr} (${w.stream})` : `stream ${w.stream}`;
    const dep = task.depends_on.find((id) => ledger.getTask(id)?.stream_id === w.stream);
    if (dep) return `${task.id} waits for ${pr} to land: it depends on ${dep}, which is in that PR`;
    const s = ledger.getStream(w.stream);
    const own = w.files.filter((f) => authored(f, p.generated));
    const area = w.state === "conflict" ? own : [...(s ? streamArea(ledger, s) : []), ...own];
    const shared = files.find((f) => ownsPath(area, f) || own.some((x) => ownsPath([f], x)));
    if (shared) return `${task.id} waits for ${pr} to land: both change ${shared}`;
  }
  return undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The norm in plain words: "about 2 PRs waiting". */
const usual = (b: number) => plural(Math.max(1, Math.round(b)), "PR", "PRs");

/**
 * The status lines about integration pressure: at most one sentence each for stuck and outside
 * waits, then one per infrastructure blocker (#260), which names the check and the commit.
 */
export function pressureLines(p: Pressure): string[] {
  const out: string[] = [];
  const n = p.stuck.length;
  if (p.on) {
    out.push(`Finishing first: ${plural(n, "of Orchid's PRs is", "of Orchid's PRs are")} stuck, and this project usually has about ${usual(p.history.baseline)} waiting, so new work in their files waits${p.finishingNeeded ? ` and ${plural(p.finishingNeeded, "slot is", "slots are")} kept to fix them` : ""}. Other work still starts.`);
  } else if (n) {
    out.push(`${plural(n, "of Orchid's PRs is", "of Orchid's PRs are")} stuck on fixes, a conflict or a long wait, so new work in ${n === 1 ? "its files waits until it lands" : "their files waits until they land"}; other work still starts.`);
  }
  const ci = p.external.filter((w) => w.kinds.includes("ci-queued")).length;
  if (p.external.length) {
    out.push(`${plural(p.external.length, "of Orchid's PRs waits", "of Orchid's PRs wait")} only on others${ci ? ` (${ci} for a CI runner)` : ""}; that does not hold new work.`);
  }
  for (const w of [...p.stuck, ...p.external].filter((x) => x.blocker && x.kinds.includes("ci-queued"))) {
    out.push(`Infrastructure blocker on PR #${w.pr}: ${w.blocker}. Rerun it on the forge when runners are free; it is not a failed check.`);
  }
  return out;
}

/** Why a new stream can't take the free slots: they are kept for fix rounds on stuck PRs. */
export function floorReason(p: Pressure, free: number): string {
  return `${free === 1 ? "the free slot is" : `the ${free} free slots are`} kept to fix ${plural(p.finishingNeeded, "stuck PR", "stuck PRs")} of Orchid's (${p.stuck.filter((w) => w.state === "actionable").map((w) => `#${w.pr}`).join(", ")}), so new work waits until one is fixed or lands`;
}

/** How a finished stream's wait reads in a stream list: CI capacity apart from review. */
export function waitLabel(ledger: Ledger, stream: Stream): string {
  const rec = readWait(ledger, stream.id);
  const pr = savedPr(ledger, stream.id);
  const kinds = rec && pr && rec.pr === pr.number ? rec.kinds : [];
  if (kinds.includes("changes") || kinds.includes("changes-held") || kinds.includes("findings")) return "waiting on review fixes";
  if (kinds.includes("ci-failed")) return "CI failed";
  if (kinds.includes("ci-queued") && rec?.blocker) return "blocked: no CI runner";
  if (kinds.includes("conflict")) return "conflicts with another of Orchid's PRs";
  if (kinds.includes("review-pending")) return "waiting on review";
  if (kinds.includes("orchestrator")) return "waiting for the orchestrator's look at review findings";
  if (kinds.includes("owner")) return "waiting for the owner";
  if (kinds.includes("ci-queued")) return "waiting on CI capacity";
  if (kinds.includes("ci-running")) return "CI running";
  return reviewHold(ledger, stream.id)?.text ?? "waiting to merge";
}

/** Orchid's open PRs with a fresh record: the head the land pass saw and the files it changes (conflicts.ts). */
export function recordedHeads(ledger: Ledger): { stream: string; pr: number; head: string; files: string[] }[] {
  const out: { stream: string; pr: number; head: string; files: string[] }[] = [];
  for (const s of ledger.listStreams()) {
    const rec = LIVE.has(s.status) ? readWait(ledger, s.id) : undefined;
    const pr = rec?.head ? savedPr(ledger, s.id) : undefined;
    if (rec && pr && rec.pr === pr.number) out.push({ stream: s.id, pr: rec.pr, head: rec.head, files: rec.files });
  }
  return out;
}

/**
 * Set the `conflict` wait on the stream's record to the paths where it really conflicts, or take it
 * away (none given), as the end-of-pass check found it (conflicts.ts).
 */
export function markConflict(ledger: Ledger, stream: string, paths?: string[]): void {
  const rec = readWait(ledger, stream);
  if (!rec) return;
  const kinds = rec.kinds.filter((k) => k !== "conflict");
  const next: WaitRecord = { ...rec, kinds: paths?.length ? [...kinds, "conflict"] : kinds, conflicts: paths?.length ? paths : undefined };
  if (JSON.stringify(next) !== JSON.stringify(rec)) ledger.setSetting(waitKey(stream), JSON.stringify(next));
}
