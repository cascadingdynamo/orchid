import { existsSync } from "node:fs";
import { branchFiles } from "../bugs/bugs.js";
import type { Ledger, Task } from "./ledger.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * The done self-check (owner, 2026-12-05: work was called done when it was not). Before a task is
 * done, its worker records, and the reviewer reads:
 * - each "Done when" line of the task, mapped to the test or command that proves it;
 * - the likely ways the change fails, in proportion to it, each with the test that would catch
 *   it; a trivial change may say `none credible: <why>` instead (#140);
 * - the promises each changed doc adds or changes, each pinned by a test; a doc whose promises
 *   did not change says `<doc>: no promise changed: <why>` (#140).
 * The done gate (`selfcheck`) refuses a missing or incomplete one, in the gate's mode. Every
 * "Done when" line mapped to proof stays required.
 *
 * The worker writes it as markdown, one "claim => proof" bullet per line:
 *
 *     ## Done when
 *     - Errors name the line => test/errors.test.ts "names the line"
 *     ## Failure modes
 *     - An empty file crashes the lexer => test/lex.test.ts "empty input"
 *     ## Doc promises
 *     - docs/guide/lex.md: tabs count as one column => test/lex.test.ts "tab width"
 */

/** A failure-mode entry for a trivial change: `none credible: <why>`, the reason required. */
export const NONE_CREDIBLE = /^none credible\s*:\s*\S/i;
/** A changed doc whose promises did not change: `<doc>: no promise changed: <why>`. */
export const NO_PROMISE_CHANGED = /^no promise changed\s*:\s*\S/i;
export const SELFCHECK_SECTIONS = ["Done when", "Failure modes", "Doc promises"] as const;

export interface Mapped {
  text: string;
  proof: string;
}

export interface SelfCheck {
  doneWhen: Mapped[];
  failureModes: Mapped[];
  docPromises: (Mapped & { doc: string })[];
  /** The task's head commit when it was recorded. */
  commit?: string;
  at?: string;
}

/** The "claim => proof" bullets under each `##` heading, by lower-case heading. */
export function parseMapped(text: string): Map<string, Mapped[]> {
  const out = new Map<string, Mapped[]>();
  let current: string | undefined;
  for (const line of text.split(LINE_BREAK)) {
    const h = /^#{1,4}\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = h[1]!.toLowerCase();
      if (!out.has(current)) out.set(current, []);
      continue;
    }
    const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(line);
    if (!b || !current) continue;
    const at = b[1]!.lastIndexOf("=>");
    const [claim, proof] = at >= 0 ? [b[1]!.slice(0, at).trim(), b[1]!.slice(at + 2).trim()] : [b[1]!.trim(), ""];
    out.get(current)!.push({ text: claim, proof });
  }
  return out;
}

export function parseSelfCheck(text: string): SelfCheck {
  const m = parseMapped(text);
  const docPromises = (m.get("doc promises") ?? []).map((e) => {
    const c = /^`?([^\s:`]+\.md)`?\s*:\s*(.*)$/.exec(e.text);
    return { doc: c?.[1] ?? "", text: c?.[2] ?? e.text, proof: e.proof };
  });
  return { doneWhen: m.get("done when") ?? [], failureModes: m.get("failure modes") ?? [], docPromises };
}

/**
 * "Done when" lines in a plan or an issue body: the bullets under a "Done when" heading, and
 * sentences that start "Done when". Several "Done when" points in one sentence stay one line.
 */
export function doneWhenLines(text: string | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  let inSection = false;
  for (const line of text.replace(/```[\s\S]*?```/g, "").split(LINE_BREAK)) {
    const h = /^#{1,4}\s+(.+?)\s*:?\s*$/.exec(line);
    if (h) {
      inSection = /^done when$/i.test(h[1]!);
      continue;
    }
    if (inSection) {
      const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(line);
      if (b) out.push(b[1]!);
      else if (line.trim() && !/^\s/.test(line) && out.length) inSection = false;
      continue;
    }
    for (const m of line.matchAll(/\bDone when:?\s+([^.]+(?:\.(?=\S)[^.]*)*)\.?/gi)) out.push(m[1]!.trim());
  }
  return [...new Set(out)];
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_"'.,:;!?()]/g, "").replace(/\s+/g, " ").trim();

/**
 * Whether a self-check entry is the given "Done when" line: it holds the whole line (copied, maybe
 * with more around it), or at least two thirds of the line's words (reworded a little). An entry
 * that holds only a word or half of the line doesn't cover it, so "sums" can't stand for "sums
 * two numbers and rejects strings".
 */
const covers = (line: string, entry: string) => {
  const a = norm(line);
  const b = norm(entry);
  if (!a || !b) return false;
  if (b.includes(a)) return true;
  const words = new Set(a.split(" "));
  const have = new Set(b.split(" "));
  return [...words].filter((w) => have.has(w)).length * 3 >= words.size * 2;
};

const key = (task: string) => `task.selfcheck:${task}`;
/** The owner's question about going past an incomplete self-check. */
export const selfcheckTag = (task: string) => `selfcheck:${task}`;

export function recordSelfCheck(ledger: Ledger, taskId: string, check: SelfCheck, actor: string): SelfCheck {
  const full = { ...check, at: new Date().toISOString() };
  ledger.setSetting(key(taskId), JSON.stringify(full));
  ledger.logEvent("task.selfcheck", { task: taskId, commit: check.commit ?? null, doneWhen: check.doneWhen.length, failureModes: check.failureModes.length, docPromises: check.docPromises.length }, actor);
  return full;
}

export function selfCheck(ledger: Ledger, taskId: string): SelfCheck | undefined {
  try {
    return (JSON.parse(ledger.getSetting(key(taskId)) ?? "null") as SelfCheck | null) ?? undefined;
  } catch {
    return undefined;
  }
}

const planText = (task: Task) => (task.plan_path && existsSync(task.plan_path) ? readText(task.plan_path) : undefined);
const fixedKey = (task: string) => `task.donewhen:${task}`;

/**
 * Fix the plan's "Done when" lines when the task becomes ready (#103 rule 7): a worker attaches
 * proof but can't reword, drop or weaken a line by editing the plan. Only a re-plan by the
 * orchestrator or the owner (`replace`) changes the fixed set; a worker's ready move keeps it.
 */
export function fixDoneWhen(ledger: Ledger, task: Task, replace: boolean): void {
  if (!replace && ledger.getSetting(fixedKey(task.id)) !== undefined) return;
  ledger.setSetting(fixedKey(task.id), JSON.stringify(doneWhenLines(planText(task))));
}

function fixedDoneWhen(ledger: Ledger, task: string): string[] {
  try {
    return (JSON.parse(ledger.getSetting(fixedKey(task)) ?? "[]") as string[]) ?? [];
  } catch {
    return [];
  }
}

/** The "Done when" lines a task must map: those fixed at planning, its plan's now, then its issue's (saved by the intake). */
export function taskDoneWhen(ledger: Ledger, task: Task): string[] {
  const issue = task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined;
  return [...new Set([...fixedDoneWhen(ledger, task.id), ...doneWhenLines(planText(task)), ...doneWhenLines(issue ?? undefined)])];
}

/** Docs whose promises a self-check must pin: guides and hubs, not decision records or the changelog. */
export const isPromiseDoc = (file: string) => /\.md$/i.test(file) && !/^(\.orchid|\.claude|docs\/decisions|plugin)\//.test(file) && !/(^|\/)CHANGELOG\.md$/i.test(file);

/** What is missing from the task's self-check, as one sentence each; empty when it is complete. */
export function selfCheckProblems(check: SelfCheck | undefined, doneWhen: string[], changedDocs: string[]): string[] {
  if (!check) return ["no self-check is recorded"];
  const problems: string[] = [];
  const unmapped = doneWhen.filter((line) => !check.doneWhen.some((e) => e.proof && covers(line, e.text)));
  if (unmapped.length) problems.push(`these "Done when" lines have no test or command: ${unmapped.map((l) => `"${l}"`).join(", ")}`);
  if (!check.failureModes.some((e) => (e.text && e.proof) || NONE_CREDIBLE.test(e.text))) problems.push('it names no likely way the change fails with a test (for a trivial change: "none credible: <why>")');
  const unpinned = changedDocs.filter((d) => !check.docPromises.some((p) => (p.proof || NO_PROMISE_CHANGED.test(p.text)) && (p.doc === d || d.endsWith(`/${p.doc}`))));
  if (unpinned.length) problems.push(`these changed docs have no promise pinned by a test (or "no promise changed: <why>"): ${unpinned.join(", ")}`);
  return problems;
}

/**
 * The docs changed on the branch whose promises the self-check pins, and why they can't be known
 * when git can't list them (#293). The done gate and `orchid task selfcheck` both read it.
 */
export function changedPromiseDocs(cwd: string, base: string): { docs: string[]; problem?: string } {
  const changed = branchFiles(cwd, base);
  return { docs: (changed.files ?? []).filter(isPromiseDoc), ...(changed.problem ? { problem: `Orchid can't tell which docs changed: ${changed.problem}` } : {}) };
}

/** What still keeps a self-check from complete, with the changed docs' problem first. */
export function selfCheckProblemsAt(check: SelfCheck | undefined, doneWhen: string[], changed: { docs: string[]; problem?: string }): string[] {
  return [...(changed.problem ? [changed.problem] : []), ...selfCheckProblems(check, doneWhen, changed.docs)];
}

/** The done gate's self-check rule. */
export function selfCheckGate(ledger: Ledger, task: Task, cwd: string, base: string): { ok: false; reason: string; gate: string } | undefined {
  const problems = selfCheckProblemsAt(selfCheck(ledger, task.id), taskDoneWhen(ledger, task), changedPromiseDocs(cwd, base));
  if (!problems.length) return undefined;
  return { ok: false, gate: "selfcheck", reason: `${task.id}'s self-check is not complete: ${problems.join("; ")}. Write it and record it: orchid task selfcheck ${task.id} --file <file> (orchid task selfcheck ${task.id} --template prints one to fill in).` };
}

/** A self-check to fill in, with the task's "Done when" lines and changed docs already listed. */
export function selfCheckTemplate(doneWhen: string[], docs: string[]): string {
  return [
    "## Done when",
    ...(doneWhen.length ? doneWhen.map((l) => `- ${l} => <test name or command that proves it>`) : ["- <no Done when lines found; map the plan's Scope instead> => <test>"]),
    "",
    "## Failure modes",
    "- <a likely way this change fails; as many as the change warrants> => <test that catches it>",
    "- (or, for a trivial change: none credible: <why>)",
    "",
    "## Doc promises",
    ...(docs.length ? docs.map((d) => `- ${d}: <a promise it adds or changes> => <test that pins it> (or: ${d}: no promise changed: <why>)`) : ["- (no docs changed)"]),
    "",
  ].join("\n");
}

/** The self-check as the reviewer reads it. */
export function formatSelfCheck(check: SelfCheck): string[] {
  const line = (e: Mapped) => `  - ${e.text} => ${e.proof || "(no proof)"}`;
  return [
    `Self-check${check.commit ? ` on ${check.commit.slice(0, 10)}` : ""}:`,
    " Done when:",
    ...(check.doneWhen.length ? check.doneWhen.map(line) : ["  (none)"]),
    " Failure modes:",
    ...(check.failureModes.length ? check.failureModes.map(line) : ["  (none)"]),
    ...(check.docPromises.length ? [" Doc promises:", ...check.docPromises.map((p) => `  - ${p.doc}: ${p.text} => ${p.proof || "(no proof)"}`)] : []),
  ];
}
