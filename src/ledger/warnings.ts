import { createHash } from "node:crypto";
import type { Ledger } from "./ledger.js";

/**
 * The warn-mode standard, for every gate (Marc, 2026-12-05: warn mode is there to make an agent
 * think twice, so a warning must be specific and seen at the moment of action, not buried).
 *
 * - A warning fires when the edit or command that causes it happens; checks that can only run
 *   later (at commit or done) fire there.
 * - It names the file, the line, the rule and the usual fix, and has a short id.
 * - To go ahead anyway, the agent gives a one-line reason (`orchid warn ack <id> "<reason>"`,
 *   or `--reason` on the move). Reasons are logged, so the owner sees which rules get overridden
 *   most (`orchid warn report`).
 * - Each warning is shown once per task, rule and spot. The spot is a hash of the code or text
 *   it is about, so the warning comes back when that code changes. A fresh agent on the same
 *   task sees the earlier reason instead of the warning.
 */

export interface WarningInput {
  rule: string;
  task?: string | null;
  file?: string;
  line?: number;
  /** What is wrong, specifically. */
  message: string;
  /** The usual fix. */
  fix: string;
  /** The text the warning is about; a change to it brings the warning back. Default: the message. */
  spot?: string;
}

export interface StoredWarning extends WarningInput {
  id: string;
  at: string;
  reason?: string;
  by?: string;
  reasonAt?: string;
}

const KEY = (id: string) => `warning:${id}`;
const INDEX = "warnings.index";

export function warningId(w: WarningInput): string {
  const spot = createHash("sha1").update(w.spot ?? w.message).digest("hex");
  return "W" + createHash("sha1").update([w.task ?? "-", w.rule, w.file ?? "-", spot].join("\0")).digest("hex").slice(0, 6);
}

export function getWarning(ledger: Ledger, id: string): StoredWarning | undefined {
  const raw = ledger.getSetting(KEY(id));
  return raw ? (JSON.parse(raw) as StoredWarning) : undefined;
}

function index(ledger: Ledger): string[] {
  return JSON.parse(ledger.getSetting(INDEX) ?? "[]") as string[];
}

export function listWarnings(ledger: Ledger, task?: string): StoredWarning[] {
  return index(ledger)
    .map((id) => getWarning(ledger, id))
    .filter((w): w is StoredWarning => !!w && (task === undefined || w.task === task));
}

const where = (w: WarningInput) => (w.file ? `${w.file}${w.line ? `:${w.line}` : ""}: ` : "");

export function formatWarning(w: StoredWarning, hookCommand = "orchid"): string {
  return `Orchid warning ${w.id} [${w.rule}] ${where(w)}${w.message} Usual fix: ${w.fix} To go ahead anyway, give a one-line reason: ${hookCommand} warn ack ${w.id} "<reason>".`;
}

/**
 * Record a warning and say what to show. `show` is the full warning the first time; after a
 * reason was given it is a one-line note with that reason, shown once per agent; otherwise nothing.
 */
export function raiseWarning(ledger: Ledger, w: WarningInput, options: { agent?: string; hookCommand?: string } = {}): { id: string; show?: string } {
  const id = warningId(w);
  const known = getWarning(ledger, id);
  if (!known) {
    const stored: StoredWarning = { ...w, id, at: new Date().toISOString() };
    ledger.setSetting(KEY(id), JSON.stringify(stored));
    ledger.setSetting(INDEX, JSON.stringify([...index(ledger), id]));
    ledger.logEvent("warning.raised", { id, rule: w.rule, task: w.task ?? null, file: w.file ?? null, line: w.line ?? null }, options.agent ?? "hook");
    if (options.agent) ledger.setSetting(`warning.seen:${options.agent}:${id}`, "1");
    return { id, show: formatWarning(stored, options.hookCommand) };
  }
  if (!options.agent || ledger.getSetting(`warning.seen:${options.agent}:${id}`)) return { id };
  ledger.setSetting(`warning.seen:${options.agent}:${id}`, "1");
  if (known.reason) return { id, show: `Orchid: ${known.id} [${known.rule}] ${where(known)}was let through earlier on this task: "${known.reason}". Keep to that reason or fix it.` };
  return { id, show: formatWarning(known, options.hookCommand) };
}

export function acknowledge(ledger: Ledger, id: string, reason: string, by: string): StoredWarning {
  const w = getWarning(ledger, id);
  if (!w) throw new Error(`No warning ${id}. \`orchid warn list\` shows them.`);
  const line = reason.trim().split("\n")[0]!;
  if (line.length < 8) throw new Error("Give a real reason, in one line: why is going ahead right here?");
  const done: StoredWarning = { ...w, reason: line, by, reasonAt: new Date().toISOString() };
  ledger.setSetting(KEY(id), JSON.stringify(done));
  ledger.logEvent("warning.overridden", { id, rule: w.rule, task: w.task ?? null, reason: line }, by);
  return done;
}

/** Warnings on a task that nobody gave a reason for: the done move lists them. */
export function openWarnings(ledger: Ledger, task: string): StoredWarning[] {
  return listWarnings(ledger, task).filter((w) => !w.reason);
}

/** Rules by how often they were overridden, for the owner. */
export function overrideReport(ledger: Ledger): { rule: string; raised: number; overridden: number; reasons: string[] }[] {
  const by = new Map<string, { rule: string; raised: number; overridden: number; reasons: string[] }>();
  for (const w of listWarnings(ledger)) {
    const r = by.get(w.rule) ?? { rule: w.rule, raised: 0, overridden: 0, reasons: [] };
    r.raised++;
    if (w.reason) {
      r.overridden++;
      if (r.reasons.length < 3) r.reasons.push(w.reason);
    }
    by.set(w.rule, r);
  }
  return [...by.values()].sort((a, b) => b.overridden - a.overridden || b.raised - a.raised);
}

/** The usual fix for each gate, for warnings raised from a gate result. */
export const GATE_FIX: Record<string, string> = {
  plan: "write the plan file with Scope, Risk, Test plan and Files.",
  spec: "add the spec sections to the plan (orchid spec template).",
  acceptance: "put each AC id in the name or a comment of the test that checks it.",
  evidence: "commit, then run the tests through orchid run on that commit.",
  docs: 'update the doc that covers the code, or add a commit trailer "Docs: unaffected — <reason>".',
  redo_better: 'add a "## Redo-better candidates" section to the plan ("None found" is an answer).',
  identity: "record a search note for the new asset, run the look tests, or post before and after screenshots.",
  ratchet: "make the numbers no worse, or plan the regression and get it approved.",
  ratchet_vanity: "make the numbers no worse, or plan the regression and get it approved.",
  modularity: "reuse the existing code, import the other area through its public entry, or record a decision for the new interface.",
  comments: "say why, not what or when; delete commented-out code; link the TODO to an issue.",
  doc_read: "read only the section you need (offset and limit), or orchid docs find <topic>.",
  unwrapped_run: "run it through orchid run <kind> --task <id> -- <command>.",
  deps: "finish the tasks it depends on first.",
  order: "move the task through each stage in order.",
};
