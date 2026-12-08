import { gateMode, WARN_BY_DEFAULT, type Enforcement, type OrchidConfig } from "../config.js";
import type { Ledger, LedgerEvent } from "./ledger.js";
import { ALL, streamMode } from "./modes.js";

/**
 * Per-gate promotion (research round 2): each gate starts in warn mode, and the report says
 * which ones have been quiet long enough to move to block, and which still fire and why.
 */

/**
 * Each gate the report always lists, with what it guards against, for the quiet-guard review
 * (#103 rule 5). `security`: an authority, permission or merge guard (#110's critical areas). A
 * quiet guard is reviewed with what it protects, never retired for being quiet, and a security
 * guard is never offered for turning off at all: the only question is whether its threat is gone.
 */
export const GATES: Record<string, { protects: string; security?: true }> = {
  promote: { protects: "work starting on a task the owner never promoted from the inbox", security: true },
  docs: { protects: "code changing while the docs that describe it go stale" },
  plan: { protects: "work starting without a plan (scope, risk, test plan, files)" },
  approval: { protects: "high-risk plans and planned regressions going ahead without the owner's yes", security: true },
  order: { protects: "tasks skipping stages, such as being verified before they were worked on" },
  deps: { protects: "a task starting before the tasks it depends on are done" },
  evidence: { protects: "work called done without a passing test run on its final commit" },
  regression: { protects: "a bug's fix landing without a test that would catch it coming back" },
  unwrapped_run: { protects: "test runs outside the queue, which leave no proof and overload the machine" },
  editor: { protects: "two agents editing one worktree at once", security: true },
  slots: { protects: "more streams open than the slot budget allows" },
  reuse: { protects: "a new component written without searching for an existing one" },
  patterns: { protects: "code that breaks a pattern rule the project set" },
  duplicates: { protects: "near-copies of code that already exists" },
  boundaries: { protects: "imports across module boundaries the project set" },
  pr_links: { protects: "a stream PR that doesn't link its tasks' issues" },
  review: { protects: "strict or high-risk work landing without a clean adversarial review", security: true },
  ratchet: { protects: "code health numbers getting worse with no reason or plan" },
  redo_better: { protects: "a plan that never asks what would be better redone" },
  merge_pr: { protects: "a merge while main here holds work the forge's main lacks", security: true },
  merge_record: { protects: "a stream recorded as merged when its work is not on main", security: true },
};

export interface GateRow {
  gate: string;
  mode: Enforcement;
  wouldBlock: number;
  blocked: number;
  forced: number;
  /** The most common rules or reasons, for a gate that still fires. */
  top: { what: string; count: number }[];
  /** When it last fired, over all history (not only the window). */
  last?: string;
  advice: string;
  /** What it guards against ("" for a gate the table doesn't know). */
  protects: string;
  security: boolean;
  /** For a quiet gate in block mode: what it protects and the question to ask about it (#103 rule 5). */
  review?: string;
}

/** The gate an event belongs to. Older events carry no `gate` field; infer it from their shape. */
export function eventGate(e: LedgerEvent): string {
  const p = e.payload as Record<string, unknown>;
  if (typeof p.gate === "string" && p.gate) return p.gate;
  if (p.rule === "unwrapped_run") return "unwrapped_run";
  if (p.rule === "search_before_create") return "reuse";
  if (p.lane !== undefined && p.stream !== undefined) return "slots";
  if (p.tool !== undefined && p.stream !== undefined) return "editor";
  if (p.to === "done") return "evidence";
  if (p.to === "ready") return "plan";
  return "other";
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a gate event was about, with task ids, shas and numbers masked so alike reasons group (round 4: BUG-1 and QE did not). */
function what(e: LedgerEvent, taskIds: RegExp | undefined): string {
  const p = e.payload as Record<string, unknown>;
  if (typeof p.rule === "string" && p.rule !== p.gate) return p.rule;
  if (typeof p.reason !== "string") return "";
  let r = p.reason;
  if (taskIds) r = r.replace(taskIds, "<task>");
  return r
    .replace(/\b[A-Z][A-Z0-9]*-?\d+\b/g, "<task>")
    .replace(/[0-9a-f]{10,}/g, "<sha>")
    .replace(/#\d+/g, "#<n>")
    .slice(0, 80);
}

export function gatesReport(ledger: Ledger, config: OrchidConfig, days: number, now = Date.now()): GateRow[] {
  const since = now - days * 86_400_000;
  const ever = ["gate.would_block", "gate.blocked", "gate.forced"].map((kind) => ledger.listEvents({ kind, limit: 100_000 }));
  const [would, blocked, forced] = ever.map((list) => list.filter((e) => Date.parse(e.ts) >= since)) as [LedgerEvent[], LedgerEvent[], LedgerEvent[]];
  const lastEver = new Map<string, string>();
  for (const e of ever.flat()) {
    const g = eventGate(e);
    if (e.ts > (lastEver.get(g) ?? "")) lastEver.set(g, e.ts);
  }
  const gates = new Set<string>([...Object.keys(GATES), ...Object.keys(config.gates ?? {})]);
  for (const e of [...would, ...blocked, ...forced]) gates.add(eventGate(e));
  const ids = ledger.listTasks().map((t) => t.id).sort((a, b) => b.length - a.length);
  const taskIds = ids.length ? new RegExp(`(?<![\\w-])(${ids.map(escape).join("|")})(?![\\w-])`, "g") : undefined;
  const rows: GateRow[] = [];
  for (const gate of gates) {
    const mine = (list: LedgerEvent[]) => list.filter((e) => eventGate(e) === gate);
    const w = mine(would);
    const b = mine(blocked);
    const f = mine(forced);
    const counts = new Map<string, number>();
    for (const e of [...w, ...b]) {
      const k = what(e, taskIds);
      if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const top = [...counts].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([k, n]) => ({ what: k, count: n }));
    const mode = gateMode(config, gate);
    const advice =
      mode === "off"
        ? "off"
        : mode === "block"
          ? f.length > b.length && f.length > 2
            ? `forced past ${f.length} times: check the rule still fits`
            : "in block mode"
          : w.length === 0
            ? WARN_BY_DEFAULT.has(gate) && !config.gates?.[gate]
              ? `quiet for ${days} days; it warns by default, a mechanism that informs, so it is not suggested for block (#140)`
              : `ready for block: nothing would have been refused in ${days} days (set "gates": { "${gate}": "block" })`
            : `keep warning: block mode would have refused ${w.length} time${w.length === 1 ? "" : "s"}`;
    const { protects = "", security = false } = GATES[gate] ?? {};
    const last = lastEver.get(gate);
    const quiet = w.length + b.length + f.length === 0 && (mode === "block" || mode === "strict");
    const review = quiet
      ? `Quiet: guards against ${protects || "what its rule names"}; ${last ? `last caught something ${last.slice(0, 10)}` : "has never caught anything"}. ` +
        (security ? "A security or permission guard: it stays, and the only question is whether that threat is gone." : "Is that threat still there? Turning it off is your call, one gate at a time.")
      : undefined;
    rows.push({ gate, mode, wouldBlock: w.length, blocked: b.length, forced: f.length, top, last, advice, protects, security, ...(review ? { review } : {}) });
  }
  return rows.sort((a, c) => c.wouldBlock + c.blocked - (a.wouldBlock + a.blocked) || a.gate.localeCompare(c.gate));
}

/** The gates lines of the owner's weekly review slot: gates ready for block, and quiet guards to review (#103 rule 5). */
export function reviewSlotLines(rows: GateRow[]): string[] {
  const ready = rows.filter((g) => g.advice.startsWith("ready for block")).map((g) => g.gate);
  const quiet = rows.filter((g) => g.review).map((g) => (g.security ? `${g.gate} (security)` : g.gate));
  return [
    ready.length ? `Gates ready for block: ${ready.join(", ")} (orchid gates report).` : "",
    quiet.length ? `Quiet guards to review with what they protect (orchid gates report): ${quiet.join(", ")}.` : "",
  ].filter(Boolean);
}

export interface StreamRow {
  stream: string;
  mode: Enforcement;
  wouldBlock: number;
  tasksDone: number;
  advice: string;
}

/**
 * Per stream: a stream still in warn whose tasks finished without a single would-have-blocked
 * event in the window is ready for block (`orchid gates set all block --stream <id>`).
 */
export function streamPromotions(ledger: Ledger, config: OrchidConfig, days: number, now = Date.now()): StreamRow[] {
  const since = now - days * 86_400_000;
  const tasks = new Map(ledger.listTasks().map((t) => [t.id, t]));
  const would = ledger.listEvents({ kind: "gate.would_block", limit: 100_000 }).filter((e) => Date.parse(e.ts) >= since);
  const done = ledger.listEvents({ kind: "task.updated", limit: 100_000 }).filter((e) => Date.parse(e.ts) >= since && (e.payload.to as { status?: string } | undefined)?.status === "done");
  return ledger
    .listStreams()
    .filter((s) => s.status !== "dropped" && s.status !== "merged")
    .map((s) => {
      const mode = streamMode(ledger, config, ALL, s.id);
      const mine = (taskId: unknown) => tasks.get(String(taskId))?.stream_id === s.id;
      const w = would.filter((e) => mine(e.payload.task)).length;
      const d = new Set(done.filter((e) => mine(e.payload.id ?? e.payload.task)).map((e) => String(e.payload.id ?? e.payload.task))).size;
      const advice =
        mode !== "warn"
          ? `in ${mode} mode`
          : w === 0 && d > 0
            ? `ready for block: ${d} task(s) done, nothing would have been refused (orchid gates set all block --stream ${s.id})`
            : w === 0
              ? "no finished tasks yet to judge by"
              : `keep warning: block mode would have refused ${w} time${w === 1 ? "" : "s"}`;
      return { stream: s.id, mode, wouldBlock: w, tasksDone: d, advice };
    });
}

export function formatGatesReport(rows: GateRow[], days: number, streams: StreamRow[] = []): string {
  const lines = [`Gates, last ${days} days:`];
  for (const r of rows) {
    lines.push(`- ${r.gate} (${r.mode}): ${r.advice}.${r.blocked ? ` Refused ${r.blocked}.` : ""}${r.forced ? ` Forced ${r.forced}.` : ""}`);
    for (const t of r.top) lines.push(`    ${t.count}× ${t.what}`);
    if (r.review) lines.push(`    ${r.review}`);
  }
  if (streams.length) {
    lines.push("", "Streams (warn, block; strict is set per task, and high risk is always strict):");
    for (const s of streams) lines.push(`- ${s.stream} (${s.mode}): ${s.advice}.`);
  }
  return lines.join("\n");
}
