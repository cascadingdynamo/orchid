import { spawnGit } from "../git/daemon-git.js";
import { spawnSync } from "node:child_process";
import type { Ledger, Task } from "../ledger/ledger.js";
import { streamStart } from "./landed.js";
import { savedPr } from "./work-state.js";
import { taskChecklist } from "./verify.js";

/**
 * A blind adversarial review of every stream that lands. A fresh agent (the orchid:blind-reviewer
 * subagent) gets only the goal (the tasks and their issues' points) and the diff, never the
 * author's notes, plans or handoffs, so it cannot inherit their blind spots. It tries to break the
 * change by running it in a worktree of its own (src/git/check-worktree.ts), and reports only findings it reproduced, each with a
 * failure scenario and the command that shows it. Each finding becomes an inbox task carrying that
 * evidence, which the record files as an issue.
 */

export interface BlindReview {
  stream: string;
  /** Where the stream began and its head when it landed: the diff under review. */
  start?: string;
  head?: string;
  status: "pending" | "done";
  findings: string[];
  verdict?: "clean" | "issues";
}

const key = (stream: string) => `review.blind:${stream}`;
export const evidenceKey = (task: string) => `task.evidence:${task}`;

export function blindReview(ledger: Ledger, stream: string): BlindReview | undefined {
  try {
    return (JSON.parse(ledger.getSetting(key(stream)) ?? "null") as BlindReview | null) ?? undefined;
  } catch {
    return undefined;
  }
}

function save(ledger: Ledger, r: BlindReview): void {
  ledger.setSetting(key(r.stream), JSON.stringify(r));
}

/** A stream landed: ask for its blind review, pinning the diff before the branch can be deleted. */
export function requestBlindReview(ledger: Ledger, stream: string, root?: string): BlindReview {
  const existing = blindReview(ledger, stream);
  if (existing) return existing;
  const branch = ledger.getStream(stream)?.branch;
  const head = root && branch ? spawnGit(["-C", root, "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { encoding: "utf8" }).stdout?.trim() || undefined : undefined;
  const r: BlindReview = { stream, start: streamStart(ledger, stream), head, status: "pending", findings: [] };
  save(ledger, r);
  ledger.logEvent("stream.blind_review_requested", { stream, start: r.start ?? null, head: r.head ?? null });
  return r;
}

export function pendingBlindReviews(ledger: Ledger): BlindReview[] {
  return ledger
    .listStreams()
    .map((s) => blindReview(ledger, s.id))
    .filter((r): r is BlindReview => r?.status === "pending");
}

/**
 * What the blind reviewer is given: the goal and the diff, nothing the author wrote about it.
 * Plans, stream notes, handoffs and agent summaries are left out on purpose.
 */
export function blindBrief(ledger: Ledger, stream: string, cmd = "orchid", dir?: string): string {
  const r = blindReview(ledger, stream);
  const s = ledger.getStream(stream);
  if (!s) throw new Error(`No stream ${stream}.`);
  const tasks = ledger.listTasks().filter((t) => t.stream_id === stream && t.status !== "dropped");
  const pr = savedPr(ledger, stream);
  const goal = (t: Task) => [`- ${t.title}${t.issue ? ` (issue #${t.issue})` : ""}`, ...taskChecklist(ledger, t).filter((p) => p !== t.title).map((p) => `  - ${p}`)];
  const range = r?.start && r.head ? `${r.start}..${r.head}` : s.branch ? `<base>...${s.branch}` : "the PR's diff";
  return [
    `# Blind review of stream ${stream}`,
    "",
    "## Goal",
    ...tasks.flatMap(goal),
    "",
    "## The change",
    `- Diff: \`git diff ${range}\`${pr ? ` (PR #${pr.number}${pr.url ? `, ${pr.url}` : ""})` : ""}.`,
    dir
      ? `- Work in your own worktree, ${dir}, detached at ${r?.head?.slice(0, 10) ?? "the landed commit"}: install and run there, and nowhere else (not the project's checkout, no clone elsewhere).`
      : `- Orchid makes your worktree, detached at the landed commit, when you are registered: \`${cmd} agent register --role worker --kind reviewer --review ${stream}\`. Install and run there, and nowhere else.`,
    "",
    "## Your job",
    "Break it. Run the code with inputs it does not expect, follow the undo and error paths, and check every goal point against what the diff really does.",
    "Report only what you reproduced, each with the failure scenario and the exact command and output that shows it:",
    `  ${cmd} review finding ${stream} --title "<short>" --scenario "<what a user does and what goes wrong>" --evidence "<command and its output>"`,
    `Finish with \`${cmd} review done ${stream}\`. Do not read the stream's notes, plans or handoffs: this review is blind on purpose.`,
  ].join("\n");
}

/** A finding the reviewer reproduced: an inbox task with its evidence, filed as an issue by the record. */
export function recordFinding(ledger: Ledger, stream: string, f: { title: string; scenario: string; evidence: string }, actor: string): Task {
  const r = blindReview(ledger, stream) ?? requestBlindReview(ledger, stream);
  if (!f.scenario.trim() || !f.evidence.trim()) throw new Error("A finding needs the failure scenario and the command and output that show it.");
  const n = ledger.listTasks().filter((t) => t.id.startsWith(`REV-${stream}-`)).length + 1;
  const parent = ledger.listTasks().find((t) => t.stream_id === stream);
  const task = ledger.addTask({ id: `REV-${stream}-${n}`, title: f.title, status: "inbox", lane: "fix", ...(parent ? { parent: parent.id } : {}) });
  ledger.setSetting(evidenceKey(task.id), JSON.stringify({ scenario: f.scenario, evidence: f.evidence, stream, head: r.head ?? null }));
  save(ledger, { ...r, findings: [...r.findings, task.id] });
  ledger.logEvent("stream.blind_finding", { stream, task: task.id, title: f.title }, actor);
  return task;
}

export function finishBlindReview(ledger: Ledger, stream: string, actor: string): BlindReview {
  const r = blindReview(ledger, stream);
  if (!r) throw new Error(`Stream ${stream} has no blind review to finish.`);
  const done: BlindReview = { ...r, status: "done", verdict: r.findings.length ? "issues" : "clean" };
  save(ledger, done);
  ledger.logEvent("stream.reviewed", { stream, blind: true, adversarial: true, verdict: done.verdict, findings: done.findings, commit: r.head ?? null }, actor);
  return done;
}

/** The evidence a finding carries, as lines for its issue body. */
export function evidenceLines(ledger: Ledger, taskId: string): string[] {
  try {
    const e = JSON.parse(ledger.getSetting(evidenceKey(taskId)) ?? "null") as { scenario: string; evidence: string; stream: string; head: string | null } | null;
    if (!e) return [];
    return ["", `Found by the blind review of stream ${e.stream}${e.head ? ` at ${e.head.slice(0, 10)}` : ""}.`, "", `**Scenario:** ${e.scenario}`, "", "**Evidence:**", "```", e.evidence, "```"];
  } catch {
    return [];
  }
}
