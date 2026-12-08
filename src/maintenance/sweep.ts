import { execGit } from "../git/daemon-git.js";
import { ownerAnswered } from "../authority/index.js";
import { consumeAnswer } from "../ledger/answers.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { listBugs, bugHits, getBug } from "../bugs/bugs.js";
import { addFoundTask, notesSince, type FindingNote } from "../direction/record.js";
import { ownsPath } from "../streams/next.js";
import { areaOf, measure, projectAreas } from "./health.js";
import { docAreas, staleDocs } from "../docs/docs.js";
import { healthConfig } from "./health-config.js";
import { sizeTier } from "./file-size.js";

/**
 * The weekly health sweep (design doc, "Maintenance"): the largest files, hotspots where churn
 * meets size, duplicated code, areas with weak tests, stale docs, and bug classes that keep
 * coming back. Metric findings are notes in a short weekly report, never inbox tasks or polls
 * (owner, 2026-12-05: the first self-run filled its queue with "split handlers.ts" from file-size
 * sweeps). Only a finding tied to a real bug (a bug class with recorded hits) becomes a task, and
 * it waits in the inbox under Next release until the owner promotes it.
 */

export const MAINTENANCE_LANE = "maintenance";

export interface Candidate {
  key: string;
  title: string;
  why: string;
  cost: string;
  benefit: string;
  area: string;
}

const DAY = 86_400_000;

function git(cwd: string, ...args: string[]): string {
  try {
    return execGit(["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return "";
  }
}

/** What the sweep finds in the checkout at `root`. Built-in measures only: it runs no project commands. */
export function sweepCandidates(ledger: Ledger, config: OrchidConfig, root: string, now = Date.now()): Candidate[] {
  const areas = projectAreas(ledger);
  const health = healthConfig({
    ...config.health,
    metrics: { ...config.health.metrics, fileLines: { ...config.health.metrics.fileLines, on: true }, duplication: { ...config.health.metrics.duplication, on: true } },
  });
  const measured = measure({ cwd: root, config: { ...health, metrics: { ...health.metrics, complexity: { ...health.metrics.complexity, on: false }, coverage: { ...health.metrics.coverage, on: false }, lintErrors: { ...health.metrics.lintErrors, on: false }, lintWarnings: { ...health.metrics.lintWarnings, on: false }, typeErrors: { ...health.metrics.typeErrors, on: false } } }, areas }, { duplicateMinLines: config.checks.duplicateMinLines });
  const budget = config.health.metrics.fileLines.budget;
  const out: Candidate[] = [];
  const lines = new Map(measured.filter((m) => m.metric === "fileLines").map((m) => [m.scope, m.value]));

  // Largest files, described by size tier: an indicator, not a limit (#139).
  for (const [file, n] of [...lines].filter(([, n]) => n > budget).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    out.push({ key: `large:${file}`, title: `Look at the size of ${file}`, why: `${sizeTier(n)}; size alone is not a defect`, cost: n > budget * 3 ? "a task or two" : "a task", benefit: "clearer responsibilities to read, test and change, if cohesion is the problem", area: areaOf(file, areas) });
  }

  // Hotspots: changed often in the last 90 days, and large.
  const since = new Date(now - 90 * DAY).toISOString().slice(0, 10);
  const churn = new Map<string, number>();
  for (const f of git(root, "log", `--since=${since}`, "--name-only", "--pretty=format:").split("\n")) if (f && lines.has(f)) churn.set(f, (churn.get(f) ?? 0) + 1);
  const hot = [...churn].filter(([f, c]) => c >= 5 && (lines.get(f) ?? 0) >= budget / 2).sort((a, b) => b[1] * (lines.get(b[0]) ?? 0) - a[1] * (lines.get(a[0]) ?? 0)).slice(0, 3);
  for (const [file, c] of hot) {
    out.push({ key: `hotspot:${file}`, title: `Simplify ${file}, a hotspot`, why: `changed ${c} times in 90 days and ${lines.get(file)} lines long`, cost: "a task", benefit: "fewer bugs where work keeps landing", area: areaOf(file, areas) });
  }

  // Duplicated code per area.
  for (const m of measured.filter((x) => x.metric === "duplication" && x.value > Math.max(config.health.metrics.duplication.budget, 2)).sort((a, b) => b.value - a.value).slice(0, 3)) {
    out.push({ key: `dup:${m.scope}`, title: `Remove duplicated code in ${m.scope}`, why: `${m.value} repeated blocks of ${config.checks.duplicateMinLines || 8}+ lines`, cost: "a task", benefit: "one place to fix each thing", area: m.scope });
  }

  // Areas with code and no tests.
  const testRe = new RegExp(config.bugs.testPattern);
  const byArea = new Map<string, { src: number; tests: number }>();
  for (const f of lines.keys()) {
    const a = areaOf(f, areas);
    const v = byArea.get(a) ?? { src: 0, tests: 0 };
    if (testRe.test(f)) v.tests++;
    else v.src++;
    byArea.set(a, v);
  }
  for (const [a, v] of [...byArea].filter(([, v]) => v.src >= 3 && v.tests === 0).slice(0, 3)) {
    out.push({ key: `tests:${a}`, title: `Add tests for ${a}`, why: `${v.src} source files and no tests`, cost: "a task", benefit: "changes there stop being guesses", area: a });
  }

  // Bug classes that keep coming back.
  for (const bug of listBugs(ledger).filter((b) => b.status !== "wontfix")) {
    const hits = bugHits(ledger, bug.id).filter((h) => !h.flaky);
    if (hits.length < Math.max(3, config.bugs.rootCauseAt + 1)) continue;
    const stream = bug.stream_id ?? hits.find((h) => h.stream_id)?.stream_id ?? "";
    out.push({ key: `bug:${bug.id}`, title: `Fix the cause of bug #${bug.id}: ${bug.title.slice(0, 60)}`, why: `seen ${hits.length} times${bug.reopened ? `, reopened ${bug.reopened}×` : ""}`, cost: "a task", benefit: "the class stops recurring", area: stream });
  }
  // Docs whose code moved on since they were last changed or verified.
  for (const d of staleDocs(root, docAreas(root, config.docs), config.docs).slice(0, 3)) {
    out.push({ key: `doc:${d.file}:${d.commits >= config.docs.staleAfterCommits * 3 ? "3x" : "1x"}`, title: `Update ${d.file}`, why: `${d.commits} commits to ${d.area} code since it was last changed or verified`, cost: "under a task", benefit: "docs agents and people can trust", area: d.area });
  }
  return out;
}

const idFor = (key: string) => `MAINT-${createHash("sha1").update(key).digest("hex").slice(0, 6).toUpperCase()}`;

/** A finding tied to a real bug: the bug's id, from a `bug:<id>` candidate. */
const bugOf = (c: Candidate) => (/^bug:(\d+)$/.exec(c.key) ? Number(c.key.slice(4)) : undefined);

/**
 * File what the sweep found. A recurring bug with no open task becomes one (once), routed to the
 * stream that owns its area, in the inbox under Next release. Everything else is a note.
 */
export function fileFindings(ledger: Ledger, candidates: Candidate[]): { added: Task[]; notes: Candidate[] } {
  const added: Task[] = [];
  const notes: Candidate[] = [];
  const streams = ledger.listStreams().filter((s) => s.status !== "dropped" && s.status !== "merged");
  for (const c of candidates) {
    const bugId = bugOf(c);
    if (bugId === undefined) {
      notes.push(c);
      continue;
    }
    const id = idFor(c.key);
    const existing = getBug(ledger, bugId)?.task_id;
    if (ledger.getTask(id) || ledger.getSetting(`sweep:${c.key}`) || (existing && ledger.getTask(existing)?.status !== "dropped")) continue;
    const owner = streams.find((s) => s.id === c.area || (s.owned_paths.length && ownsPath(s.owned_paths, `${c.area}/x`)));
    const task = addFoundTask(
      ledger,
      { id, title: `${c.title}. Cost: ${c.cost}. Benefit: ${c.benefit} (${c.why}).`.slice(0, 300), lane: MAINTENANCE_LANE, ...(owner ? { stream_id: owner.id } : {}) },
      { kind: "bug", ref: `bug#${bugId}`, observed: c.why },
    );
    ledger.setSetting(`sweep:${c.key}`, id);
    added.push(task);
  }
  return { added, notes };
}

/**
 * Promote the most-voted picks of a poll asked before the sweep stopped asking (the owner's votes
 * still count) into the maintenance lane.
 */
export function applyPoll(ledger: Ledger, config: OrchidConfig): string[] {
  const promoted: string[] = [];
  for (const q of ledger.listQuestions().filter((x) => x.agent_id?.startsWith("maintenance-poll:") && ownerAnswered(x))) {
    if (ledger.getSetting(`poll.applied:${q.id}`)) continue;
    ledger.setSetting(`poll.applied:${q.id}`, "1");
    consumeAnswer(ledger, q);
    const closed = ledger.listEvents({ kind: "question.poll_closed", limit: 100_000 }).filter((e) => e.payload.id === q.id).at(-1);
    const counts = (closed?.payload.counts as number[] | undefined) ?? [];
    const picked = (q.answer ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const ranked = q.options
      .map((o, i) => ({ o, n: counts[i] ?? (picked.includes(o) ? 1 : 0) }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, config.maintenance.pollWinners);
    for (const { o } of ranked) {
      const id = o.split(" ")[0]!;
      const t = ledger.getTask(id);
      if (!t || t.status !== "inbox") continue;
      ledger.updateTask(id, { status: "planned" });
      ledger.logEvent("maintenance.promoted", { task: id, question: q.id });
      promoted.push(id);
    }
  }
  return promoted;
}

/**
 * The upkeep share: the window's stream-hours spent in maintenance streams, as a trend over the
 * earlier windows, with what that upkeep was for, and the owner's limit (0: none). Information
 * only (#103 rule 4, #140): nothing starts, stops, reorders or blocks because of it.
 */
export interface UpkeepShare {
  used: number;
  limit: number;
  hours: number;
  /** The shares of the `EARLIER` windows before this one, oldest first; null where no stream ran. */
  earlier: (number | null)[];
  /** The maintenance streams that ran in this window, by display name. */
  for: string[];
  windowDays: number;
}

const EARLIER = 3;

function shareIn(ledger: Ledger, start: number, end: number): { used: number; hours: number; for: string[] } {
  let total = 0;
  let maint = 0;
  const names: string[] = [];
  for (const s of ledger.listStreams()) {
    const from = Math.max(Date.parse(s.created_at), start);
    const to = Math.min(s.status === "merged" || s.status === "dropped" ? Date.parse(s.updated_at) : end, end);
    if (to <= from) continue;
    const h = (to - from) / 3_600_000;
    total += h;
    if (s.lane === MAINTENANCE_LANE) {
      maint += h;
      names.push(s.display_name || s.id);
    }
  }
  return { used: total ? maint / total : 0, hours: total, for: names };
}

/** The upkeep share now and over the earlier windows. Information only: it never reorders or blocks work (#140). */
export function maintenanceShare(ledger: Ledger, config: OrchidConfig, now = Date.now()): UpkeepShare {
  const w = config.maintenance.windowDays * DAY;
  const current = shareIn(ledger, now - w, now);
  const earlier = Array.from({ length: EARLIER }, (_, i) => {
    const k = EARLIER - i;
    const r = shareIn(ledger, now - (k + 1) * w, now - k * w);
    return r.hours > 0 ? r.used : null;
  });
  return { used: current.used, limit: config.maintenance.share, hours: current.hours, earlier, for: current.for, windowDays: config.maintenance.windowDays };
}

export interface SweepResult {
  promoted: string[];
  added: Task[];
  /** Metric findings: notes for the report. */
  notes: Candidate[];
  /** Findings agents recorded as notes since the last sweep (no reproduced failure). */
  agentNotes: FindingNote[];
  share: UpkeepShare;
}

/** The upkeep share as one line, for `orchid next` and the weekly report. */
export function formatShare(s: UpkeepShare): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const limit = s.limit > 0 ? (s.used > s.limit ? `; over your limit of ${pct(s.limit)}` : `; your limit ${pct(s.limit)}`) : "";
  const shown = s.earlier;
  const trend = shown.some((x) => x !== null) ? ` (earlier ${s.windowDays === 7 ? "weeks" : `${s.windowDays}-day windows`}, oldest first: ${shown.map((x) => (x === null ? "-" : pct(x))).join(", ")})` : "";
  const names = s.for;
  const what = names.length ? `, for: ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}` : "";
  return `Upkeep share: ${pct(s.used)} of ${Math.round(s.hours)} stream-hour(s) in maintenance streams${trend}${what}${limit}. Information only: it never reorders or blocks work.`;
}

/** Whether the weekly sweep is due (maintenance.sweepDays since the last one; 0 turns it off). */
export function sweepDue(ledger: Ledger, config: OrchidConfig, now = Date.now()): boolean {
  if (!(config.maintenance.sweepDays > 0)) return false;
  const last = Date.parse(ledger.getSetting("sweep.last") ?? "");
  return !Number.isFinite(last) || now - last >= config.maintenance.sweepDays * DAY;
}

/** One sweep: apply an old poll's answer, file bug-tied findings, and write the weekly report (event maintenance.report). */
export function runSweep(ledger: Ledger, config: OrchidConfig, root: string, options: { now?: number } = {}): SweepResult {
  const now = options.now ?? Date.now();
  const since = ledger.getSetting("sweep.last") ?? new Date(now - config.maintenance.sweepDays * DAY).toISOString();
  const promoted = applyPoll(ledger, config);
  const { added, notes } = fileFindings(ledger, sweepCandidates(ledger, config, root, now));
  const agentNotes = notesSince(ledger, since);
  ledger.setSetting("sweep.last", new Date(now).toISOString());
  const r: SweepResult = { promoted, added, notes, agentNotes, share: maintenanceShare(ledger, config, now) };
  ledger.logEvent("maintenance.sweep", { promoted, added: added.map((t) => t.id), notes: notes.length, agentNotes: agentNotes.length });
  ledger.logEvent("maintenance.report", { text: formatSweep(r) }, "orchid");
  return r;
}

const REPORT_LINES = 5;

/** The weekly report: short, one line per note, the rest counted. */
export function formatSweep(r: SweepResult): string {
  const all = [...r.notes.map((c) => `${c.title} (${c.why})`), ...r.agentNotes.map((n) => `${n.text} (from ${n.by}: ${n.why})`)];
  const shown = all.slice(0, REPORT_LINES).map((l) => `- ${l.slice(0, 160)}`);
  return [
    `Weekly health report: ${all.length} note(s), not tasks.`,
    ...shown,
    all.length > REPORT_LINES ? `- and ${all.length - REPORT_LINES} more (orchid sweep --dry-run lists the metric ones).` : "",
    r.added.length ? `Bugs that keep coming back, in the inbox under Next release: ${r.added.map((t) => t.id).join(", ")}.` : "",
    r.promoted.length ? `Promoted from your earlier poll: ${r.promoted.join(", ")}.` : "",
    formatShare(r.share),
  ]
    .filter(Boolean)
    .join("\n");
}
