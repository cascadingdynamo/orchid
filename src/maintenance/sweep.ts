import { consumeAnswer } from "../ledger/answers.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { listBugs, bugHits } from "../bugs/bugs.js";
import { ownsPath } from "../streams/next.js";
import { areaOf, measure, projectAreas } from "./health.js";
import { docAreas, staleDocs } from "../docs/docs.js";
import { healthConfig } from "./health-config.js";

/**
 * The weekly health sweep (design doc, "Maintenance"): the largest files, hotspots where churn
 * meets size, duplicated code, areas with weak tests, and bug classes that keep coming back.
 * Each finding becomes a maintenance candidate in the inbox, routed to the stream that owns its
 * area, with its cost and benefit. Once a week a poll asks the owner to rank the open ones, and
 * the top picks are promoted into the maintenance lane.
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
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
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

  // Largest files over budget.
  for (const [file, n] of [...lines].filter(([, n]) => n > budget).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    out.push({ key: `large:${file}`, title: `Split ${file} (${n} lines)`, why: `${n} lines, over the ${budget}-line budget`, cost: n > budget * 3 ? "a task or two" : "a task", benefit: "smaller units to read, test and change", area: areaOf(file, areas) });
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

/** File new candidates in the inbox (one per finding, never twice), routed to the owning stream. */
export function fileCandidates(ledger: Ledger, candidates: Candidate[]): Task[] {
  const added: Task[] = [];
  const streams = ledger.listStreams().filter((s) => s.status !== "dropped" && s.status !== "merged");
  for (const c of candidates) {
    const id = idFor(c.key);
    if (ledger.getTask(id) || ledger.getSetting(`sweep:${c.key}`)) continue;
    const owner = streams.find((s) => s.id === c.area || (s.owned_paths.length && ownsPath(s.owned_paths, `${c.area}/x`)));
    const task = ledger.addTask({
      id,
      title: `${c.title}. Cost: ${c.cost}. Benefit: ${c.benefit} (${c.why}).`.slice(0, 300),
      status: "inbox",
      lane: MAINTENANCE_LANE,
      ...(owner ? { stream_id: owner.id } : {}),
    });
    ledger.setSetting(`sweep:${c.key}`, id);
    added.push(task);
  }
  return added;
}

export const pollTag = (week: string) => `maintenance-poll:${week}`;

/** The ISO date of this week's Monday, naming the week's poll. */
export function weekOf(now: number): string {
  const d = new Date(now);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

/** Ask the owner to rank the open candidates (a poll, at most 10). Once a week. */
export function postPoll(ledger: Ledger, now = Date.now()): number | undefined {
  const tag = pollTag(weekOf(now));
  if (ledger.listQuestions().some((q) => q.agent_id === tag)) return undefined;
  const open = ledger.listTasks().filter((t) => t.lane === MAINTENANCE_LANE && t.status === "inbox").slice(0, 10);
  if (open.length < 2) return undefined;
  const options = open.map((t) => `${t.id} ${t.title}`.slice(0, 55));
  const q = ledger.askQuestion({
    agent_id: tag,
    kind: "poll",
    multi: true,
    text: "Maintenance this week: vote for what to fix first. Your top picks go into the maintenance lane. With no votes nothing is picked, and this waits for you.",
    options,
    expires_hours: 48,
    recommend: options[0],
    why: "It has waited longest of the open findings.",
    unblocks: "this week's maintenance work",
  });
  return q.id;
}

/** Promote the poll's top picks (by votes, from the poll's recorded counts) into the maintenance lane. */
export function applyPoll(ledger: Ledger, config: OrchidConfig): string[] {
  const promoted: string[] = [];
  for (const q of ledger.listQuestions().filter((x) => x.agent_id?.startsWith("maintenance-poll:") && x.status === "answered")) {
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

/** Fraction of the window's stream-hours spent in maintenance streams, and the target. */
export function maintenanceShare(ledger: Ledger, config: OrchidConfig, now = Date.now()): { used: number; target: number; hours: number } {
  const start = now - config.maintenance.windowDays * DAY;
  let total = 0;
  let maint = 0;
  for (const s of ledger.listStreams()) {
    const from = Math.max(Date.parse(s.created_at), start);
    const to = s.status === "merged" || s.status === "dropped" ? Date.parse(s.updated_at) : now;
    if (to <= from) continue;
    const h = (to - from) / 3_600_000;
    total += h;
    if (s.lane === MAINTENANCE_LANE) maint += h;
  }
  return { used: total ? maint / total : 0, target: config.maintenance.share, hours: total };
}

export interface SweepResult {
  promoted: string[];
  added: Task[];
  poll?: number;
  share: { used: number; target: number; hours: number };
}

/** Whether the weekly sweep is due (maintenance.sweepDays since the last one; 0 turns it off). */
export function sweepDue(ledger: Ledger, config: OrchidConfig, now = Date.now()): boolean {
  if (!(config.maintenance.sweepDays > 0)) return false;
  const last = Date.parse(ledger.getSetting("sweep.last") ?? "");
  return !Number.isFinite(last) || now - last >= config.maintenance.sweepDays * DAY;
}

/** One sweep: apply last week's poll, file new candidates, post this week's poll. */
export function runSweep(ledger: Ledger, config: OrchidConfig, root: string, options: { poll?: boolean; now?: number } = {}): SweepResult {
  const now = options.now ?? Date.now();
  const promoted = applyPoll(ledger, config);
  const added = fileCandidates(ledger, sweepCandidates(ledger, config, root, now));
  const poll = options.poll === false ? undefined : postPoll(ledger, now);
  ledger.setSetting("sweep.last", new Date(now).toISOString());
  ledger.logEvent("maintenance.sweep", { promoted, added: added.map((t) => t.id), poll: poll ?? null });
  return { promoted, added, poll, share: maintenanceShare(ledger, config, now) };
}

export function formatSweep(r: SweepResult): string {
  return [
    r.promoted.length ? `Promoted from the poll: ${r.promoted.join(", ")}.` : "",
    `${r.added.length} new candidate(s) in the inbox${r.added.length ? `: ${r.added.map((t) => t.id).join(", ")}` : ""}.`,
    r.poll ? `Posted the weekly poll (question #${r.poll}).` : "",
    `Maintenance share: ${Math.round(r.share.used * 100)}% of ${Math.round(r.share.hours)} stream-hour(s) this week; target ${Math.round(r.share.target * 100)}%.`,
  ]
    .filter(Boolean)
    .join("\n");
}
