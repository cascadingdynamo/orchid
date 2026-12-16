import { confirmedPackage, pyName } from "./dependency-question.js";
import { existsSync, readdirSync } from "node:fs";
import type { GateName } from "./gate-names.js";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { branchCreditLines, creditFix } from "../attribution/attribution.js";
import { baseOf } from "../streams/landed.js";
import { docAreas } from "../docs/docs.js";
import { commentFindings } from "../maintenance/comments.js";
import { unreadableFinding } from "../maintenance/diff.js";
import { modularityFindings } from "../maintenance/modularity.js";
import type { Ledger, Task } from "./ledger.js";
import { effectiveMode, RANK } from "./modes.js";
import { raiseWarning, settleWarnings, warningId, type WarningInput } from "./warnings.js";
import { dependencyFindings, manifestFindings, requestApproves, type DependencyAnswer } from "../checks/dependencies.js";
import { ownerRequest } from "../direction/record.js";
import { consumeAnswer, isYes } from "./answers.js";
import { ownerAnswered } from "../authority/index.js";
import { readText } from "../text/lines.js";

/**
 * Review checks at the done gate: modularity, comment hygiene, and credit lines in the branch's
 * commits that an attribution switch turned off. In warn mode (the default)
 * each finding becomes its own warning with the file, line, rule and fix; the done move then
 * needs a fix or a reason for each. In block or strict mode they refuse the move. Each run
 * settles the gate's earlier warnings, so a finding fixed on a later commit drops out.
 */

type GateResult = { ok: false; reason: string; gate: GateName } | undefined;

interface Finding {
  file: string;
  line: number;
  message: string;
  fix: string;
  spot: string;
}

function findingsGate(ledger: Ledger, config: OrchidConfig, task: Task, gate: GateName, findings: Finding[]): GateResult {
  const inputs: WarningInput[] = findings.map((f) => ({ rule: gate, task: task.id, file: f.file, line: f.line, message: f.message, fix: f.fix, spot: f.spot }));
  // Only warnings this gate raised on files (the per-finding ones) are its to settle.
  settleWarnings(ledger, task.id, (w) => w.rule === gate && !!w.file, inputs.map(warningId));
  if (!findings.length) return undefined;
  const mode = effectiveMode(ledger, config, gate, task);
  if (mode === "off") return undefined;
  if (mode === "warn") {
    for (const w of inputs) raiseWarning(ledger, w, { hookCommand: config.hookCommand });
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
  const notes = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => readText(path.join(dir, f))) : [];
  const adrs = ledger.listEvents({ kind: "adr.filed", limit: 100_000 }).map((e) => String(e.payload.title ?? ""));
  return (name) => {
    const re = new RegExp(`\\b${name}\\b`);
    return notes.some((n) => re.test(n)) || adrs.some((t) => re.test(t));
  };
}

const REVIEWED = (task: string) => `review.head:${task}`;

/**
 * Credit lines a switched-off attribution forbids, in the commits the branch adds. The spot is
 * the commit's subject and the line, not its hash, so an amended commit keeps the warning's id.
 */
function attributionFindings(cwd: string, config: OrchidConfig): Finding[] {
  const lines = branchCreditLines(cwd, config.attribution, baseOf(config));
  // Not "no credit lines": the gate can't tell, and says so in its own mode (#307).
  if (!lines.ok) return [unreadableFinding("Orchid can't read this branch's commit messages", lines)];
  return lines.out.map((c) => ({
    file: "(commit message)",
    line: c.line,
    message: `"${c.text.slice(0, 80)}" is a ${c.switch === "claude" ? "Claude Code" : "Orchid"} credit line in commit ${c.commit.slice(0, 7)} ("${c.subject.slice(0, 60)}").`,
    fix: creditFix(c),
    spot: `${c.subject}\0${c.text}`,
  }));
}

/**
 * The owner's answer about a package: the latest question about \`dependency:<name>\` that is open
 * or that the owner answered. One answer covers the package for the project, whoever asked. The
 * owner's own request the task serves saying "use X" is the answer for that task: no question.
 */
export function dependencyAnswer(ledger: Ledger, task: Task | Task[]): (name: string, python?: boolean) => DependencyAnswer {
  const asked = ledger.listQuestions().filter((x) => confirmedPackage(x) && (x.status === "open" || ownerAnswered(x)));
  const requests = (Array.isArray(task) ? task : [task]).map((t) => ownerRequest(ledger, t.id)?.text);
  return (pkg, python = pkg.startsWith("pypi:")) => {
    const name = python ? pyName(pkg.replace(/^pypi:/, "")) : pkg;
    if (requests.some((r) => r && /\bno (?:new )?dependencies\b/i.test(r))) return { kind: "forbidden" };
    // A Python-specific decision wins over an earlier unqualified plan. Outside Python,
    // punctuation is significant (two npm packages can differ by a single hyphen).
    const exact = asked.filter((x) => confirmedPackage(x) === (python ? "pypi:" + name : name)).at(-1);
    const generic = python && !exact ? asked.filter((x) => pyName(confirmedPackage(x)!) === name).at(-1) : undefined;
    const q = consumeAnswer(ledger, exact ?? generic);
    if (!q) return requests.some((r) => requestApproves(r, name, python)) ? { kind: "approved" } : { kind: "unasked" };
    if (q.status !== "answered") return { kind: "waiting", question: q.id };
    return isYes(q) ? { kind: "approved" } : { kind: "declined", question: q.id };
  };
}

/** Recheck the actual landing diff even when the last done gate saw an earlier commit. */
export function dependencyHold(ledger: Ledger, config: OrchidConfig, stream: string, root: string, base: string, head: string, names: string[]): string | undefined {
  const tasks = ledger.streamTasks(stream).filter((t) => t.status !== "dropped");
  const mode = effectiveMode(ledger, config, "dependency", undefined, stream);
  if (RANK[mode] < RANK.block && !tasks.some((t) => RANK[effectiveMode(ledger, config, "dependency", t)] >= RANK.block)) return undefined;
  const [first] = manifestFindings(root, base, head, names, dependencyAnswer(ledger, tasks), config.hookCommand);
  return first ? `${first.message} Fix: ${first.fix}` : undefined;
}

/** Modularity, then comment hygiene, then credit lines, then dependencies on what the branch in `cwd` adds; `head` is the commit judged. */
export function reviewGates(ledger: Ledger, config: OrchidConfig, task: Task, cwd: string, head?: string): GateResult {
  if (head) ledger.setSetting(REVIEWED(task.id), head);
  const mod = modularityFindings(cwd, { areas: docAreas(cwd, config.docs), window: config.modularity.window, decided: decided(ledger, cwd, config), base: baseOf(config) });
  const m = findingsGate(ledger, config, task, "modularity", mod);
  const c = findingsGate(ledger, config, task, "comments", commentFindings(cwd, config.comments.maxRatio, baseOf(config)));
  const a = findingsGate(ledger, config, task, "attribution", attributionFindings(cwd, config));
  const d = findingsGate(ledger, config, task, "dependency", dependencyFindings(cwd, baseOf(config), dependencyAnswer(ledger, task), config.hookCommand));
  return m ?? c ?? a ?? d;
}

/**
 * Run the review checks again when the task's head moved since they last ran, so warnings for
 * findings fixed since then drop out before the done move lists what still needs a reason.
 */
export function refreshReview(ledger: Ledger, config: OrchidConfig, task: Task, cwd: string, head: string | undefined): void {
  if (!head || ledger.getSetting(REVIEWED(task.id)) === head) return;
  reviewGates(ledger, config, task, cwd, head);
}
