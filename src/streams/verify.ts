import type { CiFailure } from "../github/ci.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import { doneWhenLines, taskDoneWhen } from "../ledger/selfcheck.js";
import { verification, workState } from "./work-state.js";

/**
 * Issue verification by a fresh agent (the orchid:verifier subagent, never the task's implementer):
 * - intake: before an issue's task is made ready, the verifier reproduces the issue and records
 *   the proof (a failing test, or a command and its wrong output). One it cannot reproduce is
 *   labelled `orchid:cant-reproduce` and not worked, except when the owner filed it: then the owner
 *   is asked, since the owner's issues are never dropped.
 * - close: before the issue closes, its body is split into a checklist; the verifier re-runs the
 *   proof on the default branch and checks each point. Anything unchecked keeps the issue open,
 *   with one comment listing what is left.
 * - after: the reproducing test stays in the suite; when CI on the default branch fails in it,
 *   the issue reopens and the task is planned again.
 */

export const CANT_REPRODUCE_LABEL = "orchid:cant-reproduce";

export interface Reproduction {
  /** The command that shows the problem, or the test that fails because of it. */
  command: string;
  /** What it printed that is wrong. */
  output: string;
  /** The reproducing test (file or name), kept in the suite; CI failing in it reopens the issue. */
  test?: string;
  actor: string;
  at: string;
}

const reproKey = (task: string) => `task.repro:${task}`;
const cantKey = (task: string) => `task.cantrepro:${task}`;
export const reproTag = (task: string) => `repro:${task}`;

function parse<T>(raw: string | undefined | null): T | undefined {
  try {
    return (JSON.parse(raw ?? "null") as T | null) ?? undefined;
  } catch {
    return undefined;
  }
}

export function reproduction(ledger: Ledger, taskId: string): Reproduction | undefined {
  return parse<Reproduction>(ledger.getSetting(reproKey(taskId)));
}

/** Whether the task came from an issue and still needs the verifier to reproduce it. */
export function needsReproduction(ledger: Ledger, task: Task): boolean {
  return !!task.issue && !reproduction(ledger, task.id) && !ledger.getSetting(cantKey(task.id));
}

export function recordReproduction(ledger: Ledger, task: Task, r: Omit<Reproduction, "at">): Reproduction {
  // The implementer is never the one who proves the problem exists.
  if (task.owner_agent && r.actor === task.owner_agent) throw new Error(`${r.actor} owns ${task.id}; a fresh verifier reproduces it.`);
  const full = { ...r, at: new Date().toISOString() };
  ledger.setSetting(reproKey(task.id), JSON.stringify(full));
  ledger.logEvent("task.reproduced", { task: task.id, issue: task.issue, command: r.command, test: r.test ?? null }, r.actor);
  return full;
}

/**
 * The verifier could not reproduce the issue. Someone else's issue: the task is dropped and the
 * sync labels it `orchid:cant-reproduce` with one comment saying why. The owner's: the task is
 * blocked and the owner is asked what to do; it is never dropped.
 */
export function recordCantReproduce(ledger: Ledger, task: Task, why: string, actor: string, ownerFiled: boolean): { dropped: boolean; question?: number } {
  ledger.setSetting(cantKey(task.id), JSON.stringify({ why, actor, at: new Date().toISOString(), ownerFiled }));
  ledger.logEvent("task.cant_reproduce", { task: task.id, issue: task.issue, why, ownerFiled }, actor);
  if (ownerFiled) {
    const q = ledger.askQuestion({
      agent_id: reproTag(task.id),
      kind: "choose",
      text: `The verifier could not reproduce issue #${task.issue} (${task.title}): ${why}`,
      options: ["Work on it anyway", "Drop it", "I'll add detail to the issue"],
      recommend: "I'll add detail to the issue",
      why: "A fresh agent could not see the problem from the issue, so more detail is the likeliest way to a real fix.",
    });
    ledger.updateTask(task.id, { status: "blocked" });
    return { dropped: false, question: q.id };
  }
  ledger.updateTask(task.id, { status: "dropped" });
  return { dropped: true };
}

export function cantReproduce(ledger: Ledger, taskId: string): { why: string; ownerFiled: boolean } | undefined {
  return parse(ledger.getSetting(cantKey(taskId)));
}

/**
 * Who filed an issue: the owner (the forge login Orchid works as, `orchid github doctor`, on an
 * issue Orchid did not file itself), someone else, or unknown (no author or login synced yet).
 * Unknown is never taken as the owner: that let an agent's issue pass as an owner request.
 */
export function issueAuthor(ledger: Ledger, issue: number): "owner" | "other" | "unknown" {
  const author = ledger.getSetting(`github.author:${issue}`);
  const login = parse<{ login?: string | null }>(ledger.getSetting("github.access"))?.login;
  if (!author || !login) return "unknown";
  // Orchid files issues as the same login (review findings, inbox tasks): those are its own.
  const created = ledger.getSetting(`github.created:${issue}`);
  if (created) return created === "owner" ? "owner" : "other";
  if (/\[bot\]$/.test(author)) return "other";
  return author === login ? "owner" : "other";
}

/** Whether the owner filed the issue; unknown authors and Orchid's own issues are not the owner's. */
export function ownerFiled(ledger: Ledger, issue: number): boolean {
  return issueAuthor(ledger, issue) === "owner";
}

/**
 * An issue body as a checklist: its bullets, numbered points and "Done when" lines, outside code
 * blocks. A body with none is one point, the issue's title.
 */
export function issueChecklist(body: string | undefined, title: string): string[] {
  const text = (body ?? "").replace(/```[\s\S]*?```/g, "");
  const points: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(line);
    if (b) points.push(b[1]!);
  }
  points.push(...doneWhenLines(text));
  const unique = [...new Set(points.map((p) => p.trim()).filter(Boolean))];
  return unique.length ? unique : [title];
}

/** The task's close checklist: its issue's points, then its plan's Done when lines. */
export function taskChecklist(ledger: Ledger, task: Task, body?: string): string[] {
  const issueBody = body ?? (task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined) ?? undefined;
  return [...new Set([...issueChecklist(issueBody, task.title), ...taskDoneWhen(ledger, task)])];
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_"'.,:;!?()]/g, "").replace(/\s+/g, " ").trim();

/** The checklist points the task's verification has not checked off. */
export function uncheckedPoints(ledger: Ledger, task: Task, checklist: string[]): string[] {
  const v = verification(ledger, task.id);
  if (!v) return checklist;
  return checklist.filter((p) => !v.points.some((x) => x.ok && (norm(x.text) === norm(p) || norm(p).includes(norm(x.text)) || norm(x.text).includes(norm(p)))));
}

/** Landed tasks with an issue whose verification is missing or incomplete: work for the verifier. */
export function awaitingVerification(ledger: Ledger): Task[] {
  return ledger.listTasks().filter((t) => t.issue && workState(ledger, t) === "landed" && !ledger.getSetting(`github.closed:${t.id}`));
}

/** Whether a CI failure is in the task's reproducing test. */
export function failsReproduction(r: Reproduction | undefined, failures: CiFailure[]): CiFailure | undefined {
  const test = r?.test?.trim();
  if (!test) return undefined;
  return failures.find((f) => [f.path, f.title, f.message].some((x) => !!x && (x.includes(test) || (x.length > 3 && test.includes(x)))));
}

const regressedKey = (task: string) => `task.regressed:${task}`;

/** CI on the default branch failed in the task's reproducing test: plan it again, citing the run. */
export function reopenForRegression(ledger: Ledger, task: Task, sha: string, failure: CiFailure): void {
  ledger.setSetting(regressedKey(task.id), JSON.stringify({ sha, test: reproduction(ledger, task.id)?.test, url: failure.url ?? null }));
  ledger.updateTask(task.id, { status: "planned", stream_id: null });
  ledger.logEvent("task.regressed", { task: task.id, issue: task.issue, sha, test: reproduction(ledger, task.id)?.test, url: failure.url ?? null }, "github");
}

export function regressedBy(ledger: Ledger, taskId: string): { sha: string; test?: string; url: string | null } | undefined {
  return parse(ledger.getSetting(regressedKey(taskId)));
}

/** The verifier's report: the proof it re-ran and each checklist point, checked or not. */
export function parseVerification(text: string): { proof: string; points: { text: string; ok: boolean; evidence: string }[] } {
  let section = "";
  let proof = "";
  const points: { text: string; ok: boolean; evidence: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const h = /^#{1,4}\s+(.+?)\s*$/.exec(line);
    if (h) {
      section = h[1]!.toLowerCase();
      continue;
    }
    const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.+?)\s*$/.exec(line);
    if (!b) continue;
    const at = b[2]!.lastIndexOf("=>");
    const [claim, evidence] = at >= 0 ? [b[2]!.slice(0, at).trim(), b[2]!.slice(at + 2).trim()] : [b[2]!.trim(), ""];
    if (section === "proof" && !proof) proof = evidence ? `${claim} => ${evidence}` : claim;
    else if (section === "checklist") points.push({ text: claim, ok: b[1]?.toLowerCase() === "x" && !!evidence, evidence });
  }
  return { proof, points };
}
