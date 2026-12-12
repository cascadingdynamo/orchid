import type { Ledger, Task } from "../ledger/ledger.js";
import { doneWhenLines, taskDoneWhen } from "../ledger/selfcheck.js";
import { ownerRequest } from "../direction/record.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * An issue's close checklist and when a verifier's report covers it. Shared by verify.ts (what is
 * left to check) and work-state.ts (whether a task is verified), so "verified" and "nothing left"
 * can never disagree.
 */

/**
 * An issue body as a checklist: its bullets, numbered points and "Done when" lines, outside code
 * blocks. A body with none is one point, the issue's title.
 */
export function issueChecklist(body: string | undefined, title: string): string[] {
  const text = (body ?? "").replace(/```[\s\S]*?```/g, "");
  const points: string[] = [];
  for (const line of text.split(LINE_BREAK)) {
    const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(line);
    if (b) points.push(b[1]!);
  }
  points.push(...doneWhenLines(text));
  const unique = [...new Set(points.map((p) => p.trim()).filter(Boolean))];
  return unique.length ? unique : [title];
}

/** A line about how to work ("work independently", "choose the language yourself"): context for the work, not a pass/fail point. */
const HOW_TO_WORK = /\b(yourself|independently|ask me|my input|your (own )?(choice|judg))/i;
/** Words that put a constraint on the result: a line with one is a requirement ("never add dependencies without my input"). */
const CONSTRAINT = /\b(never|must|don'?t|do not|without|only|should)\b/i;
/** Only clearly process-only lines are context: the "ask me" clause itself is not a constraint on the result. */
const processOnly = (l: string) => HOW_TO_WORK.test(l) && !CONSTRAINT.test(l.replace(/\b(?:and )?(?:only )?ask me\b[^,.;]*/gi, ""));

/** The owner's request message as lines, outside code blocks, bullet marks gone, less a lead-in that ends with ":". */
function requestLines(text: string): string[] {
  const lines = text
    .replace(/```[\s\S]*?```/g, "")
    .split(LINE_BREAK)
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "").trim())
    .filter((l) => l && !l.endsWith(":"));
  return [...new Set(lines)];
}

/**
 * The owner's request message as a checklist (#620): every line they wrote, bullet or not, so an
 * exclusion in a sentence ("Do not add X") counts as much as a bullet. Lines about how to work are
 * context (requestContext), neither failed nor ticked.
 */
export function requestChecklist(text: string): string[] {
  return requestLines(text).filter((l) => !processOnly(l));
}

/** The request's lines about how to work: shown to the verifier as context, never checked. */
export function requestContext(text: string): string[] {
  return requestLines(text).filter(processOnly);
}

/** Each task that serves a request checks this point; the whole request is checked once, on the objective's root (#620). */
export const ADDS_NOTHING_EXCLUDED = "Adds nothing the owner's request excludes";

/**
 * The objective a task belongs to (#620): the tasks that serve the same owner request message, not
 * dropped. Its root, the first filed (no parent), carries the whole request's check.
 */
export function objectiveOf(ledger: Ledger, task: Task): { root: Task; tasks: Task[] } | undefined {
  const own = ownerRequest(ledger, task.id);
  if (!own) return undefined;
  const tasks = ledger.listTasks().filter((t) => t.status !== "dropped" && !t.parent && ownerRequest(ledger, t.id)?.ref === own.ref);
  return tasks[0] ? { root: tasks[0], tasks } : undefined;
}

/**
 * The task's close checklist: its issue's points, then its plan's Done when lines. A task that
 * serves the owner's request message (#620) checks its own plan plus "adds nothing the request
 * excludes"; the objective's root task also checks every line of the request, once its siblings
 * have landed (awaitingVerification), so the whole request is checked against main once.
 */
export function taskChecklist(ledger: Ledger, task: Task, body?: string): string[] {
  const issueBody = body ?? (task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined) ?? undefined;
  const request = issueBody === undefined ? ownerRequest(ledger, task.id) : undefined;
  const root = request && !task.parent ? objectiveOf(ledger, task)?.root.id === task.id : false;
  const own = request ? (root ? requestChecklist(request.text) : [task.title, ADDS_NOTHING_EXCLUDED]) : issueChecklist(issueBody, task.title);
  return [...new Set([...own, ...taskDoneWhen(ledger, task)])];
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_"'.,:;!?()]/g, "").replace(/\s+/g, " ").trim();

/** A claim shorter than this matches only a point it equals: "- [x] => fine" once matched every point. */
const MIN_CLAIM = 8;

/**
 * Whether a checked line covers a checklist point: the same words, or one holding the other when
 * the shorter is a real phrase (at least MIN_CLAIM characters and half the longer's length).
 */
export function covers(claim: string, point: string): boolean {
  const c = norm(claim);
  const p = norm(point);
  if (!c || !p) return false;
  if (c === p) return true;
  const [short, long] = c.length <= p.length ? [c, p] : [p, c];
  return short.length >= MIN_CLAIM && short.length * 2 >= long.length && long.includes(short);
}

/** The points no checked (`ok`) line covers. */
export function uncovered(checklist: string[], points: { text: string; ok: boolean }[]): string[] {
  return checklist.filter((p) => !points.some((x) => x.ok && covers(x.text, p)));
}
