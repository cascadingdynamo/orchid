import { trackedFiles } from "../git/gate-read.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import { ownsPath, streamArea } from "../streams/next.js";
import { captureOutput, localRunRefused } from "../jobs/exec.js";
import { posixShell, shellArgs } from "../shell/posix.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * Code health: budgets plus ratchets (design doc, "Maintenance"; Marc, 2026-12-04).
 *
 * Every metric has a budget: a longest file, a coverage floor, no lint errors, and so on. New
 * code and new areas are judged against the budget. Code that is already outside its budget
 * gets a bar in a committed baseline file (orchid.health.json), at today's value: a worse number
 * needs a one-line reason, not necessarily a fix (only type and lint errors need a fix or the
 * owner's yes), and each improvement tightens the bar until it reaches the budget and the entry
 * goes away. So a fresh project starts with an empty baseline and only budgets apply, and an
 * existing one starts with bars for what is over budget, never with retroactive flags.
 *
 * Measured per file where that matters (file length, complexity), so one new large file is
 * caught, and per area (a stream's folders, else the file's folder) for the rest.
 *
 * Mitigations for the known harms of ratchets (Marc, 2026-12-04):
 * - Judged only at the done and merge gates, never per commit.
 * - Behavioural checks (type errors, lint errors) can block; vanity metrics (file length,
 *   complexity, duplication, coverage, lint warnings) only warn unless the project opts in.
 * - A plan can declare a planned regression with a reason and an end date, approved at planning.
 * - Deleted code and its tests do not count as a coverage drop.
 * - A refusal tells the agent to rethink or ask for an exception, and counts toward the task's
 *   retry budget; spikes skip ratchets, and their code never lands (src/streams/spike.ts).
 */

import { BEHAVIOURAL, DEFAULT_HEALTH, METRICS, type HealthConfig, type MetricName } from "./health-config.js";
import { sizeTier } from "./file-size.js";
export { BEHAVIOURAL, DEFAULT_HEALTH, METRICS, healthConfig, type HealthConfig, type MetricConfig, type MetricName } from "./health-config.js";
const HIGHER_IS_BETTER: ReadonlySet<MetricName> = new Set(["coverage"]);
const PER_FILE: ReadonlySet<MetricName> = new Set(["fileLines", "complexity"]);

/** One measured number: a metric for a file or an area. */
export interface Measurement {
  metric: MetricName;
  scope: string;
  value: number;
  /** Coverage: lines measured, for the minimum size. */
  size?: number;
}

export interface Baseline {
  version: 1;
  /** Bars for code outside its budget: metric → scope → value. */
  bars: Partial<Record<MetricName, Record<string, number>>>;
  /** Approved exceptions and planned regressions, kept with their reason. */
  notes: { metric: MetricName; scope: string; value: number; reason: string; until?: string; approved: string; at: string }[];
}

export const emptyBaseline = (): Baseline => ({ version: 1, bars: {}, notes: [] });

export function readBaseline(file: string): Baseline | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const b = JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as Baseline;
    return { version: 1, bars: b.bars ?? {}, notes: b.notes ?? [] };
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
}

export function writeBaseline(file: string, b: Baseline): void {
  const sorted: Baseline = { version: 1, bars: {}, notes: b.notes };
  for (const m of METRICS) {
    const bars = b.bars[m];
    if (bars && Object.keys(bars).length) sorted.bars[m] = Object.fromEntries(Object.entries(bars).sort(([a], [c]) => a.localeCompare(c)));
  }
  writeFileSync(file, JSON.stringify(sorted, null, 2) + "\n");
}

const better = (m: MetricName, a: number, b: number) => (HIGHER_IS_BETTER.has(m) ? a > b : a < b);
const worse = (m: MetricName, a: number, b: number) => better(m, b, a);
export const withinBudget = (m: MetricName, v: number, budget: number) => (HIGHER_IS_BETTER.has(m) ? v >= budget : v <= budget);

// ---- measuring ------------------------------------------------------------------------

export interface MeasureContext {
  cwd: string;
  config: HealthConfig;
  /** Area globs by name (stream id → globs). A file in none is in its own folder's area. */
  areas: Record<string, string[]>;
  /** Run a shell command in cwd and return its output (tests pass a fake). */
  run?: (command: string, cwd: string) => string;
}

export function areaOf(file: string, areas: Record<string, string[]>): string {
  for (const [name, globs] of Object.entries(areas)) if (globs.length && ownsPath(globs, file)) return name;
  return path.posix.dirname(file) === "." ? "(root)" : path.posix.dirname(file);
}

/** The project's areas: each stream's owned or planned folders. */
export function projectAreas(ledger: Ledger): Record<string, string[]> {
  return Object.fromEntries(ledger.listStreams().filter((s) => s.status !== "dropped").map((s) => [s.id, streamArea(ledger, s)] as const).filter(([, g]) => g.length));
}

function listFiles(ctx: MeasureContext): string[] {
  const tracked = trackedFiles(ctx.cwd);
  // No files measured would pass every budget and ratchet: a list git can't give stops the check (#322).
  if (!tracked.ok) throw new Error(`Orchid can't measure code health: ${tracked.why}. ${tracked.fix}`);
  const include = new RegExp(ctx.config.include);
  return tracked.out.filter((f) => include.test(f) && !ownsPath(ctx.config.exclude, f) && existsSync(path.join(ctx.cwd, f)));
}

const defaultRun = (command: string, cwd: string): string => {
  // In the daemon, for an agent: the commands' output must come from the agent's shell (healthRuns).
  const refused = localRunRefused();
  if (refused) throw new Error(refused);
  const r = spawnSync(posixShell(), shellArgs(command), { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20 * 60_000 });
  return `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
};

/** file:line references in tool output, attributed to areas; lines with none count for "*". */
function countByArea(output: string, match: RegExp, ctx: MeasureContext): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of output.split(LINE_BREAK)) {
    if (!match.test(line)) continue;
    const ref = /([\w@./-]+\.\w+)[:(]\d+/.exec(line)?.[1];
    const area = ref ? areaOf(path.relative(ctx.cwd, path.resolve(ctx.cwd, ref)).split(path.sep).join("/"), ctx.areas) : "*";
    counts.set(area, (counts.get(area) ?? 0) + 1);
  }
  return counts;
}

/** Duplicated windows of `min` normalised lines, per area (a window seen in two places counts once per place). */
function duplication(files: string[], ctx: MeasureContext, min: number): Map<string, number> {
  const seen = new Map<string, { area: string; file: string; line: number }[]>();
  for (const f of files) {
    const lines = readText(path.join(ctx.cwd, f))
      .split(LINE_BREAK)
      .map((l) => l.trim())
      .filter((l) => l.length > 2 && !/^[{}()[\];,]*$/.test(l) && !/^(import|export \{|\/\/|\*|#)/.test(l));
    for (let i = 0; i + min <= lines.length; i++) {
      const h = createHash("sha1").update(lines.slice(i, i + min).join("\n")).digest("hex");
      const list = seen.get(h) ?? [];
      if (!list.some((x) => x.file === f && Math.abs(x.line - i) < min)) list.push({ area: areaOf(f, ctx.areas), file: f, line: i });
      seen.set(h, list);
    }
  }
  const counts = new Map<string, number>();
  for (const list of seen.values()) if (list.length > 1) for (const x of list) counts.set(x.area, (counts.get(x.area) ?? 0) + 1);
  return counts;
}

/** The commands `measure` runs for these settings (complexity, lint, type checks). */
export function healthCommands(config: HealthConfig): string[] {
  const m = config.metrics;
  return [...new Set([m.complexity.on && m.complexity.command, m.lintErrors.on && m.lintErrors.command, m.lintWarnings.on && m.lintWarnings.command, m.typeErrors.on && m.typeErrors.command].filter(Boolean) as string[])];
}

/**
 * In the daemon, for an agent: run the health commands first, in the agent's own shell
 * (src/jobs/exec.ts), and give `measure` their output; it is synchronous and cannot wait for
 * them. Everywhere else, undefined: `measure` runs them itself, only when it needs them.
 */
export async function healthRuns(config: HealthConfig, cwds: string[], env: NodeJS.ProcessEnv): Promise<((command: string, cwd: string) => string) | undefined> {
  if (!localRunRefused()) return undefined;
  const outputs = new Map<string, string>();
  for (const cwd of new Set(cwds)) for (const c of healthCommands(config)) outputs.set(`${cwd}\0${c}`, await captureOutput(c, cwd, env));
  return (command, cwd) => outputs.get(`${cwd}\0${command}`) ?? "";
}

export function measure(ctx: MeasureContext, options: { duplicateMinLines?: number } = {}): Measurement[] {
  const cfg = ctx.config.metrics;
  const run = ctx.run ?? defaultRun;
  const files = listFiles(ctx);
  const out: Measurement[] = [];
  const areas = new Set(files.map((f) => areaOf(f, ctx.areas)));
  if (cfg.fileLines.on) {
    for (const f of files) out.push({ metric: "fileLines", scope: f, value: readText(path.join(ctx.cwd, f)).split(LINE_BREAK).length });
  }
  if (cfg.complexity.on && cfg.complexity.command) {
    const re = new RegExp(cfg.complexity.pattern ?? DEFAULT_HEALTH.metrics.complexity.pattern!, "g");
    const worst = new Map<string, number>();
    for (const m of run(cfg.complexity.command, ctx.cwd).matchAll(re)) {
      const file = path.relative(ctx.cwd, path.resolve(ctx.cwd, m.groups!.file!)).split(path.sep).join("/");
      worst.set(file, Math.max(worst.get(file) ?? 0, Number(m.groups!.value)));
    }
    for (const f of files) out.push({ metric: "complexity", scope: f, value: worst.get(f) ?? 0 });
  }
  if (cfg.duplication.on) {
    const d = duplication(files, ctx, options.duplicateMinLines || 8);
    for (const a of areas) out.push({ metric: "duplication", scope: a, value: d.get(a) ?? 0 });
  }
  if (cfg.coverage.on && cfg.coverage.summary) {
    const file = path.join(ctx.cwd, cfg.coverage.summary);
    if (existsSync(file)) {
      const summary = JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as Record<string, { lines?: { total: number; covered: number } }>;
      const per = new Map<string, { total: number; covered: number }>();
      for (const [abs, s] of Object.entries(summary)) {
        if (abs === "total" || !s.lines) continue;
        const rel = path.relative(ctx.cwd, path.resolve(ctx.cwd, abs)).split(path.sep).join("/");
        const a = areaOf(rel, ctx.areas);
        const cur = per.get(a) ?? { total: 0, covered: 0 };
        per.set(a, { total: cur.total + s.lines.total, covered: cur.covered + s.lines.covered });
      }
      for (const [a, v] of per) out.push({ metric: "coverage", scope: a, value: v.total ? Math.round((v.covered / v.total) * 1000) / 10 : 100, size: v.total });
    }
  }
  const lintCommands = new Set([cfg.lintErrors.on && cfg.lintErrors.command, cfg.lintWarnings.on && cfg.lintWarnings.command].filter(Boolean) as string[]);
  const lintOut = new Map([...lintCommands].map((c) => [c, run(c, ctx.cwd)]));
  for (const [metric, re] of [
    ["lintErrors", /\berror\b/i],
    ["lintWarnings", /\bwarn(ing)?\b/i],
  ] as const) {
    if (!cfg[metric].on || !cfg[metric].command) continue;
    const counts = countByArea(lintOut.get(cfg[metric].command!) ?? "", re, ctx);
    for (const a of new Set([...areas, ...counts.keys()])) out.push({ metric, scope: a, value: counts.get(a) ?? 0 });
  }
  if (cfg.typeErrors.on && cfg.typeErrors.command) {
    const counts = countByArea(run(cfg.typeErrors.command, ctx.cwd), /error TS\d+|\berror\b/i, ctx);
    for (const a of new Set([...areas, ...counts.keys()])) out.push({ metric: "typeErrors", scope: a, value: counts.get(a) ?? 0 });
  }
  return out;
}

// ---- judging --------------------------------------------------------------------------

/** A planned regression from a task's plan: "- fileLines src/x.ts up to 900 until 2026-12-20: reason". */
export interface PlannedRegression {
  metric: MetricName;
  scope: string;
  limit: number;
  until: string;
  reason: string;
}

export function plannedRegressions(planText: string): PlannedRegression[] {
  const section = /^#{1,3}\s+planned regressions\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/im.exec(planText)?.[1] ?? "";
  const out: PlannedRegression[] = [];
  for (const m of section.matchAll(/^\s*[-*]\s*(\w+)\s+(\S+)\s+(?:up to|down to|to)\s+([\d.]+)%?\s+until\s+(\d{4}-\d{2}-\d{2})\s*:\s*(.+)$/gim)) {
    if (!METRICS.includes(m[1] as MetricName)) continue;
    out.push({ metric: m[1] as MetricName, scope: m[2]!, limit: Number(m[3]), until: m[4]!, reason: m[5]!.trim() });
  }
  return out;
}

export interface Finding {
  metric: MetricName;
  scope: string;
  value: number;
  /** The bar it broke: the baseline's, or the budget. */
  bar: number;
  kind: "over-budget" | "worse-than-bar";
  behavioural: boolean;
  /** Allowed by a planned regression or an exception: reported, not refused. */
  allowedBy?: string;
}

export interface Judgement {
  findings: Finding[];
  /** Bars that improved: the baseline tightens to these (undefined: back within budget, entry removed). */
  improved: { metric: MetricName; scope: string; from: number; to: number | undefined }[];
  /** Scopes judged. */
  checked: number;
}

export interface JudgeOptions {
  /** Only these scopes (files and areas the change touched). Default all. */
  touched?: { files: Set<string>; areas: Set<string>; deletedOnly: Set<string> };
  planned?: PlannedRegression[];
  today?: string;
}

/** Compare measurements with the budgets and the baseline's bars. */
export function judge(measured: Measurement[], baseline: Baseline, config: HealthConfig, options: JudgeOptions = {}): Judgement {
  const findings: Finding[] = [];
  const improved: Judgement["improved"] = [];
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  let checked = 0;
  for (const m of measured) {
    const cfg = config.metrics[m.metric];
    if (options.touched) {
      const t = options.touched;
      if (PER_FILE.has(m.metric) ? !t.files.has(m.scope) : !t.areas.has(m.scope)) continue;
      // Deleted code and its tests are not a coverage drop.
      if (m.metric === "coverage" && t.deletedOnly.has(m.scope)) continue;
    }
    // Coverage on an area too small to measure: not judged yet.
    if (m.metric === "coverage" && (m.size ?? 0) < (cfg.minLines ?? 0)) continue;
    checked++;
    const bar = baseline.bars[m.metric]?.[m.scope];
    const ok = withinBudget(m.metric, m.value, cfg.budget);
    if (bar !== undefined) {
      if (ok) improved.push({ metric: m.metric, scope: m.scope, from: bar, to: undefined });
      else if (better(m.metric, m.value, bar)) improved.push({ metric: m.metric, scope: m.scope, from: bar, to: m.value });
      if (ok || !worse(m.metric, m.value, bar)) continue;
    } else if (ok) continue;
    const finding: Finding = {
      metric: m.metric,
      scope: m.scope,
      value: m.value,
      bar: bar ?? cfg.budget,
      kind: bar === undefined ? "over-budget" : "worse-than-bar",
      behavioural: BEHAVIOURAL.has(m.metric),
    };
    const plan = options.planned?.find((p) => p.metric === m.metric && (p.scope === m.scope || ownsPath([p.scope], m.scope)) && p.until >= today && !worse(m.metric, m.value, p.limit));
    if (plan) finding.allowedBy = `planned regression until ${plan.until}: ${plan.reason}`;
    const note = baseline.notes.find((n) => n.metric === m.metric && n.scope === m.scope && (!n.until || n.until >= today) && !worse(m.metric, m.value, n.value));
    if (!finding.allowedBy && note) finding.allowedBy = `exception: ${note.reason}`;
    findings.push(finding);
  }
  return { findings, improved, checked };
}

/** Tighten bars that improved, and record bars for allowed findings (re-baseline once a planned regression lands). */
export function updateBaseline(baseline: Baseline, j: Judgement): { baseline: Baseline; changed: string[] } {
  const b: Baseline = { version: 1, bars: Object.fromEntries(Object.entries(baseline.bars).map(([k, v]) => [k, { ...v }])), notes: [...baseline.notes] };
  const changed: string[] = [];
  for (const i of j.improved) {
    const bars = (b.bars[i.metric] ??= {});
    if (i.to === undefined) {
      delete bars[i.scope];
      changed.push(`${i.metric} ${i.scope}: within budget, bar removed (was ${i.from})`);
    } else {
      bars[i.scope] = i.to;
      changed.push(`${i.metric} ${i.scope}: bar ${i.from} → ${i.to}`);
    }
  }
  for (const f of j.findings.filter((x) => x.allowedBy)) {
    (b.bars[f.metric] ??= {})[f.scope] = f.value;
    changed.push(`${f.metric} ${f.scope}: bar set to ${f.value} (${f.allowedBy})`);
  }
  return { baseline: b, changed };
}

/** A first baseline: a bar for everything outside its budget today, so nothing is flagged retroactively. */
export function initialBaseline(measured: Measurement[], config: HealthConfig): Baseline {
  const b = emptyBaseline();
  for (const m of measured) {
    const cfg = config.metrics[m.metric];
    if (m.metric === "coverage" && (m.size ?? 0) < (cfg.minLines ?? 0)) continue;
    if (!withinBudget(m.metric, m.value, cfg.budget)) (b.bars[m.metric] ??= {})[m.scope] = m.value;
  }
  return b;
}

export function formatFinding(f: Finding): string {
  // File size is an indicator, not a limit (#139): name the tier as a hint instead of "over budget".
  if (f.metric === "fileLines") return `fileLines ${f.scope}: ${sizeTier(f.value)}, a hint, not a limit${f.kind === "worse-than-bar" ? ` (grew from ${f.bar})` : ""}${f.allowedBy ? ` (allowed: ${f.allowedBy})` : ""}`;
  const unit = f.metric === "coverage" ? "%" : "";
  const what =
    f.kind === "over-budget"
      ? `${f.value}${unit}, ${f.metric === "coverage" ? "below" : "over"} its budget of ${f.bar}${unit}`
      : `${f.value}${unit}, worse than its bar of ${f.bar}${unit}`;
  return `${f.metric} ${f.scope}: ${what}${f.allowedBy ? ` (allowed: ${f.allowedBy})` : ""}`;
}

/** The refusal text: rethink, or ask for an exception; never retry the same change. */
export function refusalAdvice(taskId: string, strict: boolean): string {
  return strict
    ? `Rethink the approach: ${taskId} is strict, so no exception is possible. Do not retry the same change; each refusal counts toward the task's retry budget.`
    : `Rethink the approach rather than retrying the same change (each refusal counts toward the task's retry budget). If getting worse here is right, ask for an exception: orchid ratchet allow <metric> <file or area> --task ${taskId} --reason "...".`;
}
