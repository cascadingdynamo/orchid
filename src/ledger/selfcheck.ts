import { existsSync, readFileSync } from "node:fs";
import { changedSinceBase } from "../bugs/bugs.js";
import type { Ledger, Task } from "./ledger.js";

/**
 * The done self-check (owner, 2026-12-05: work was called done when it was not). Before a task is
 * done, its worker records, and the reviewer reads:
 * - each "Done when" line of the task, mapped to the test or command that proves it;
 * - the three most likely ways the change fails, each with the test that would catch it;
 * - each changed doc's promises, each pinned by a test.
 * The done gate (`selfcheck`) refuses a missing or incomplete one, in the gate's mode.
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

export const FAILURE_MODES = 3;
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
  for (const line of text.split(/\r?\n/)) {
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
  for (const line of text.replace(/```[\s\S]*?```/g, "").split(/\r?\n/)) {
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

/** Whether a self-check line is the given "Done when" line (copied, or a part of it). */
const covers = (line: string, entry: string) => {
  const a = norm(line);
  const b = norm(entry);
  return !!b && (a === b || a.includes(b) || b.includes(a));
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

/** The "Done when" lines a task must map: its plan's, then its issue's (saved by the intake). */
export function taskDoneWhen(ledger: Ledger, task: Task): string[] {
  const plan = task.plan_path && existsSync(task.plan_path) ? readFileSync(task.plan_path, "utf8") : undefined;
  const issue = task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined;
  return [...new Set([...doneWhenLines(plan), ...doneWhenLines(issue ?? undefined)])];
}

/** Docs whose promises a self-check must pin: guides and hubs, not decision records or the changelog. */
export const isPromiseDoc = (file: string) => /\.md$/i.test(file) && !/^(\.orchid|\.claude|docs\/decisions|plugin)\//.test(file) && !/(^|\/)CHANGELOG\.md$/i.test(file);

/** What is missing from the task's self-check, as one sentence each; empty when it is complete. */
export function selfCheckProblems(check: SelfCheck | undefined, doneWhen: string[], changedDocs: string[]): string[] {
  if (!check) return ["no self-check is recorded"];
  const problems: string[] = [];
  const unmapped = doneWhen.filter((line) => !check.doneWhen.some((e) => e.proof && covers(line, e.text)));
  if (unmapped.length) problems.push(`these "Done when" lines have no test or command: ${unmapped.map((l) => `"${l}"`).join(", ")}`);
  const modes = check.failureModes.filter((e) => e.text && e.proof);
  if (modes.length < FAILURE_MODES) problems.push(`it names ${modes.length} of ${FAILURE_MODES} likely ways the change fails, each with a test`);
  const unpinned = changedDocs.filter((d) => !check.docPromises.some((p) => p.proof && (p.doc === d || d.endsWith(`/${p.doc}`))));
  if (unpinned.length) problems.push(`these changed docs have no promise pinned by a test: ${unpinned.join(", ")}`);
  return problems;
}

/** The done gate's self-check rule. */
export function selfCheckGate(ledger: Ledger, task: Task, cwd: string, base: string): { ok: false; reason: string; gate: string } | undefined {
  const docs = (changedSinceBase(cwd, base) ?? []).filter(isPromiseDoc);
  const problems = selfCheckProblems(selfCheck(ledger, task.id), taskDoneWhen(ledger, task), docs);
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
    "- <the most likely way this change fails> => <test that catches it>",
    "- <the second> => <test>",
    "- <the third> => <test>",
    "",
    "## Doc promises",
    ...(docs.length ? docs.map((d) => `- ${d}: <what it promises> => <test that pins it>`) : ["- (no docs changed)"]),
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
