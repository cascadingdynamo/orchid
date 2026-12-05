import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { docAreas } from "../docs/docs.js";
import { commentFindings } from "../maintenance/comments.js";
import { modularityFindings } from "../maintenance/modularity.js";
import type { Ledger, Task } from "./ledger.js";
import { effectiveMode } from "./modes.js";
import { raiseWarning } from "./warnings.js";

/**
 * Review checks at the done gate: modularity and comment hygiene. In warn mode (the default)
 * each finding becomes its own warning with the file, line, rule and fix; the done move then
 * needs a fix or a reason for each. In block or strict mode they refuse the move.
 */

type GateResult = { ok: false; reason: string; gate: string } | undefined;

interface Finding {
  file: string;
  line: number;
  message: string;
  fix: string;
  spot: string;
}

function findingsGate(ledger: Ledger, config: OrchidConfig, task: Task, gate: string, findings: Finding[]): GateResult {
  if (!findings.length) return undefined;
  const mode = effectiveMode(ledger, config, gate, task);
  if (mode === "off") return undefined;
  if (mode === "warn") {
    for (const f of findings) raiseWarning(ledger, { rule: gate, task: task.id, file: f.file, line: f.line, message: f.message, fix: f.fix, spot: f.spot }, { hookCommand: config.hookCommand });
    return undefined;
  }
  return {
    ok: false,
    gate,
    reason: `${task.id}: ${findings
      .slice(0, 5)
      .map((f) => `${f.file}:${f.line}: ${f.message} Fix: ${f.fix}`)
      .join(" ")}${findings.length > 5 ? ` And ${findings.length - 5} more.` : ""}`,
  };
}

/** Whether a decision note or a filed ADR names this interface. */
function decided(ledger: Ledger, root: string, config: OrchidConfig): (name: string) => boolean {
  const dir = path.join(root, config.docs.decisions);
  const notes = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => readFileSync(path.join(dir, f), "utf8")) : [];
  const adrs = ledger.listEvents({ kind: "adr.filed", limit: 100_000 }).map((e) => String(e.payload.title ?? ""));
  return (name) => {
    const re = new RegExp(`\\b${name}\\b`);
    return notes.some((n) => re.test(n)) || adrs.some((t) => re.test(t));
  };
}

export function reviewGates(ledger: Ledger, config: OrchidConfig, task: Task, cwd: string): GateResult {
  const mod = modularityFindings(cwd, { areas: docAreas(cwd, config.docs), window: config.modularity.window, decided: decided(ledger, cwd, config) });
  const m = findingsGate(ledger, config, task, "modularity", mod);
  if (m) return m;
  return findingsGate(ledger, config, task, "comments", commentFindings(cwd, config.comments.maxRatio));
}
