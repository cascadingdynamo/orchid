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

/**
 * The owner's request message as a checklist (#620): every line they wrote, outside code blocks,
 * bullet or not, less a lead-in that ends with ":". A request is short and all of it is theirs, so
 * nothing is dropped: an exclusion in a sentence ("Do not add X") counts as much as a bullet.
 */
export function requestChecklist(text: string): string[] {
  const points = text
    .replace(/```[\s\S]*?```/g, "")
    .split(LINE_BREAK)
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "").trim())
    .filter((l) => l && !l.endsWith(":"));
  return [...new Set(points)];
}

/**
 * The task's close checklist: its issue's points, or else the owner's request message's (#620),
 * then its plan's Done when lines. The plan is derived from the request: passing the plan alone is
 * not delivering what was asked.
 */
export function taskChecklist(ledger: Ledger, task: Task, body?: string): string[] {
  const issueBody = body ?? (task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined) ?? undefined;
  const request = issueBody === undefined ? ownerRequest(ledger, task.id) : undefined;
  return [...new Set([...(request ? requestChecklist(request.text) : issueChecklist(issueBody, task.title)), ...taskDoneWhen(ledger, task)])];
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
