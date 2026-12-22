import { gateMode, WARN_BY_DEFAULT, type Enforcement, type OrchidConfig } from "../config.js";
import type { Ledger, LedgerEvent } from "./ledger.js";
import { isGateName, type GateName } from "./gate-names.js";
import { ALL, streamMode } from "./modes.js";

/**
 * Per-gate promotion (research round 2): each gate starts in warn mode, and the report says
 * which ones have been quiet long enough to move to block, and which still fire and why.
 */

/**
 * Why a guard is never offered for turning off (#103 rule 5): a security or permission guard
 * (#110's critical areas), or a required verification (proof that work is what it says).
 */
export type NeverOffer = "security" | "verification";

const NEVER_OFFER_WHY: Record<NeverOffer, string> = {
  security: "A security or permission guard",
  verification: "A required verification",
};

/**
 * Each gate the report always lists, with what it guards against, for the quiet-guard review
 * (#103 rule 5). A quiet guard is reviewed with what it protects, never retired for being quiet,
 * and one marked `neverOffer` is never offered for turning off at all: the only question is
 * whether its threat is gone. Keyed by GateName, so every gate the code names has a row (#191).
 */
export const GATES: Record<GateName, { protects: string; neverOffer?: NeverOffer }> = {
  promote: { protects: "work starting on a task the owner never promoted from the inbox", neverOffer: "security" },
  approval: { protects: "high-risk plans and planned regressions going ahead without the owner's yes", neverOffer: "security" },
  editor: { protects: "two agents editing one worktree at once", neverOffer: "security" },
  review: { protects: "strict or high-risk work landing without a clean adversarial review", neverOffer: "security" },
  merge_pr: { protects: "a merge while the base branch here holds work the forge's copy lacks", neverOffer: "security" },
  merge_record: { protects: "a stream recorded as merged when its work is not on the base branch", neverOffer: "security" },
  delete: { protects: "an agent deleting tracked files instead of asking the owner to archive them", neverOffer: "security" },
  identity: { protects: "new assets or design tokens in shared areas with no search note, and UI changes with no look test or screenshots", neverOffer: "security" },
  selfcheck: { protects: "work called done without proof for each Done when line and acceptance criterion", neverOffer: "verification" },
  close_verify: { protects: "an issue closed with points the verifier has not checked", neverOffer: "verification" },
  evidence: { protects: "work called done without a passing test run on its final commit", neverOffer: "verification" },
  evidence_command: { protects: "evidence from a passing command that isn't the project's test command, such as `true`" },
  repro: { protects: "a bug reported without a reproduced failure", neverOffer: "verification" },
  docs: { protects: "code changing while the docs that describe it go stale" },
  doc_read: { protects: "an agent reading a whole long doc instead of the section it needs" },
  plan: { protects: "work starting without a plan (scope, completion criteria, risk, test plan, files)" },
  spec: { protects: "a feature or foundation task starting without a spec" },
  acceptance: { protects: "a spec's acceptance criteria with no test that names them" },
  order: { protects: "tasks skipping stages, such as being verified before they were worked on" },
  deps: { protects: "a task starting before the tasks it depends on are done" },
  regression: { protects: "a bug's fix landing without a test that would catch it coming back" },
  unwrapped_run: { protects: "test runs outside the queue, which leave no proof and overload the machine" },
  slots: { protects: "more streams open than the slot budget allows" },
  reuse: { protects: "a new component written without searching for an existing one" },
  patterns: { protects: "code that breaks a pattern rule the project set" },
  duplicates: { protects: "near-copies of code that already exists" },
  boundaries: { protects: "imports across module boundaries the project set" },
  modularity: { protects: "files and functions growing past the project's size limits" },
  comments: { protects: "code drowned in comments that restate it" },
  attribution: { protects: "a PR description carrying credit lines the project's attribution settings turned off" },
  dependency: { protects: "a library dependency added without the owner's yes (supply chain, licence, install size, upkeep)" },
  pr_links: { protects: "a stream PR that doesn't link its tasks' issues" },
  ratchet: { protects: "code health numbers getting worse with no reason or plan" },
  ratchet_vanity: { protects: "vanity health numbers (counts that don't change behaviour) getting worse" },
  redo_better: { protects: "a plan that never asks what would be better redone" },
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
  /** Set for a guard never offered for turning off, with why. */
  neverOffer?: NeverOffer;
  /** For a quiet gate in block mode: what it protects and the question to ask about it (#103 rule 5). */
  review?: string;
}

/** The gate an event belongs to. Older events carry no `gate` field; infer it from their shape. */
export function eventGate(e: LedgerEvent): string {
  const p = e.payload as Record<string, unknown>;
  if (typeof p.gate === "string" && p.gate) return p.gate;
  if (p.rule === "unwrapped_run") return "unwrapped_run";
  // The file-deletion guard logs its refusals as guard.denied with rule "delete".
  if (p.rule === "delete") return "delete";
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
  // The file-deletion guard's refusals count as the delete gate's (a readout only).
  ever[1]!.push(...ledger.listEvents({ kind: "guard.denied", limit: 100_000 }).filter((e) => (e.payload as Record<string, unknown>).rule === "delete"));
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
    // A name from the config or an old event that is no gate (a typo, a retired gate) has only its own setting.
    const known = isGateName(gate) ? gate : undefined;
    const mode = known ? gateMode(config, known) : (config.gates?.[gate] ?? config.enforcement);
    const advice =
      mode === "off"
        ? "off"
        : mode === "block"
          ? f.length > b.length && f.length > 2
            ? `forced past ${f.length} times: check the rule still fits`
            : "in block mode"
          : w.length === 0
            ? known && WARN_BY_DEFAULT.has(known) && !config.gates?.[gate]
              ? `quiet for ${days} days; it warns by default, a mechanism that informs, so it is not suggested for block (#140)`
              : `ready for block: nothing would have been refused in ${days} days (set "gates": { "${gate}": "block" })`
            : `keep warning: block mode would have refused ${w.length} time${w.length === 1 ? "" : "s"}`;
    const { protects = "", neverOffer }: { protects?: string; neverOffer?: NeverOffer } = known ? GATES[known] : {};
    const last = lastEver.get(gate);
    const quiet = w.length + b.length + f.length === 0 && (mode === "block" || mode === "strict");
    const review = quiet
      ? `Quiet: guards against ${protects || "what its rule names"}; ${last ? `last caught something ${last.slice(0, 10)}` : "has never caught anything"}. ` +
        (neverOffer ? `${NEVER_OFFER_WHY[neverOffer]}: it stays, and the only question is whether that threat is gone.` : "Is that threat still there? Turning it off is your call, one gate at a time.")
      : undefined;
    rows.push({ gate, mode, wouldBlock: w.length, blocked: b.length, forced: f.length, top, last, advice, protects, ...(neverOffer ? { neverOffer } : {}), ...(review ? { review } : {}) });
  }
  return rows.sort((a, c) => c.wouldBlock + c.blocked - (a.wouldBlock + a.blocked) || a.gate.localeCompare(c.gate));
}

/** The gates lines of the owner's weekly review slot: gates ready for block, and quiet guards to review (#103 rule 5). */
export function reviewSlotLines(rows: GateRow[]): string[] {
  const ready = rows.filter((g) => g.advice.startsWith("ready for block")).map((g) => g.gate);
  const quiet = rows.filter((g) => g.review).map((g) => (g.neverOffer ? `${g.gate} (${g.neverOffer})` : g.gate));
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
