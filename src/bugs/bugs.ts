import { baseRefs } from "../git/refs.js";
import { baseOf } from "../streams/landed.js";
import { changes, mergeBase } from "../git/gate-read.js";
import { addFoundTask } from "../direction/record.js";
import { createHash } from "node:crypto";
import type { OrchidConfig } from "../config.js";
import { oneLine } from "../ledger/answer-how.js";
import type { Agent, Ledger, Run, Task } from "../ledger/ledger.js";
import { commandPreview, redactSecrets } from "../ledger/redact.js";
import { noteStream } from "../streams/heal.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { findingEvidence } from "../streams/blind-review.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { besidePass, mixedResults, type MixedResults } from "./mixed.js";

export { DEFAULT_BUGS, type BugsConfig } from "./bugs-config.js";

/**
 * Bugs by class (design: "bug tracking by class"). A failure is fingerprinted with the
 * paths, line numbers, ids and numbers taken out, so the same bug seen twice is one row
 * with two hits. A bug seen in two different tasks or streams gets one root-cause task
 * that needs a regression test; a fixed bug that comes back is reopened, with the commit
 * that was meant to fix it.
 */

export type BugStatus = "open" | "fixed" | "wontfix";

export interface Bug {
  id: number;
  fingerprint: string;
  title: string;
  kind: string;
  status: BugStatus;
  task_id: string | null;
  stream_id: string | null;
  fixed_commit: string | null;
  fixed_at: string | null;
  reopened: number;
  lesson: string | null;
  sample: string | null;
  first_seen: string;
  last_seen: string;
}

export interface BugHit {
  id: number;
  bug_id: number;
  task_id: string | null;
  stream_id: string | null;
  run_id: number | null;
  commit_sha: string | null;
  source: string;
  flaky: number;
  at: string;
}

/** Lines that say what went wrong, as test runners and runtimes print them. */
const ERROR_LINE =
  /\b(error|exception|assert(ion)?|expected|failed|fail|panic|traceback|uncaught|unhandled|cannot|undefined is not|is not a function|segmentation)\b|\b\w*(Error|Exception)\b|✗|×|✖/i;
/** The line a runtime prints for the error itself ("TypeError: x is undefined"), the best title. */
const ERROR_HEAD = /^(?:Uncaught\s+)?\w*(Error|Exception)(\s*\[[\w-]+\])?:\s/;
/** Summary lines that change with every run and say nothing about which bug. */
const NOISE = /^(tests?|test files|suites?|duration|start at|time|ran \d|ok \d|not ok \d+ -? *$|# (pass|fail|tests))/i;

/** A bug's title is output nobody vetted, and reports, tasks and issues all quote it: one line, no secrets. A tab separates words, as Go's test output does. */
const shownTitle = (line: string) => commandPreview(oneLine(line.replace(/\t/g, " ")), 140);

/** Make one line comparable across machines and runs. */
export function normalizeLine(line: string): string {
  return line
    .trim()
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\bat (?:async )?([\w$.<>[\] ]+?) \((?:[A-Za-z]:)?[^()]*\)/g, "at $1")
    .replace(/(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\w.@~-]*[\\/])+([\w.@-]+?)(?::\d+)+\b/g, "$1")
    .replace(/(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\\/][\w.@~-]+)+[\\/]([\w.@-]+)/g, "$1")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "#")
    .replace(/\b0x[0-9a-f]+\b/gi, "#")
    .replace(/\d+(\.\d+)?/g, "0")
    .replace(/\s+/g, " ");
}

/**
 * Fingerprint a failure from its output: the lines that say what went wrong and the top
 * frames of the first stack trace, normalised. Undefined when nothing looks like an error.
 */
export function bugFingerprint(text: string): { fingerprint: string; title: string } | undefined {
  const lines = text.split(LINE_BREAK);
  const errors: string[] = [];
  const frames: string[] = [];
  let title: string | undefined;
  let headTitle: string | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^at\s/.test(line)) {
      if (frames.length < 3) frames.push(normalizeLine(line));
      continue;
    }
    if (NOISE.test(line) || !ERROR_LINE.test(line)) continue;
    const n = normalizeLine(line);
    if (errors.includes(n)) continue;
    const clean = line.replace(/\x1b\[[0-9;]*m/g, "");
    title ??= clean;
    if (!headTitle && ERROR_HEAD.test(clean.slice(0, 140))) headTitle = clean;
    if (errors.length < 6) errors.push(n);
  }
  if (!errors.length) return undefined;
  const fingerprint = createHash("sha256").update([...errors, ...frames].join("\n")).digest("hex").slice(0, 16);
  return { fingerprint, title: shownTitle(headTitle ?? title!) };
}

/**
 * Fingerprint a report someone chose to file (#39). One with a real error in it (a stack frame
 * or a "TypeError: ..." line) is fingerprinted like a failure, by its error lines. Any other
 * report, even one using a word like "expected", by its whole text normalised, titled with its
 * first line: so a bug that is not a crash gets in, two different reports stay two bugs, and
 * only the same wording again (numbers and paths aside) is a recurrence. Undefined only when
 * the text is empty.
 */
export function reportFingerprint(text: string): { fingerprint: string; title: string } | undefined {
  const lines = text.split(LINE_BREAK).map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter(Boolean);
  if (!lines.length) return undefined;
  if (lines.some((l) => /^at\s/.test(l) || ERROR_HEAD.test(l))) {
    const fp = bugFingerprint(text);
    if (fp) return fp;
  }
  const fingerprint = createHash("sha256").update(lines.map(normalizeLine).join("\n")).digest("hex").slice(0, 16);
  return { fingerprint, title: shownTitle(lines[0]!) };
}

/**
 * The latest failed run of the agent's task since the agent started, if each of those failures was on a clean tree
 * whose commit also passed the same command. The agent may still have failed on something no run shows.
 */
export function mixedFailure(ledger: Ledger, agent: Pick<Agent, "task_id" | "started_at">): Run | undefined {
  const failed = ledger.listRuns({ task_id: agent.task_id!, limit: 1000 }).filter((r) => r.started_at >= agent.started_at && r.exit_code !== null && r.exit_code !== 0);
  return failed.every((r) => r.clean === 1 && mixedResults(ledger, r)) ? failed.at(-1) : undefined;
}

/** A stored bug as Orchid shows it: v0.7.0 and earlier stored titles and samples with their secrets. */
const redacted = (bug: Bug): Bug => ({ ...bug, title: redactSecrets(bug.title), sample: bug.sample && redactSecrets(bug.sample) });

export function getBug(ledger: Ledger, id: number): Bug | undefined {
  const bug = ledger.db.prepare("SELECT * FROM bugs WHERE id = ?").get(id) as Bug | undefined;
  return bug && redacted(bug);
}

export function listBugs(ledger: Ledger, status?: BugStatus): Bug[] {
  return ((status
    ? ledger.db.prepare("SELECT * FROM bugs WHERE status = ? ORDER BY last_seen DESC").all(status)
    : ledger.db.prepare("SELECT * FROM bugs ORDER BY last_seen DESC").all()) as Bug[]).map(redacted);
}

export function bugHits(ledger: Ledger, bugId: number): BugHit[] {
  return ledger.db.prepare("SELECT * FROM bug_hits WHERE bug_id = ? ORDER BY id").all(bugId) as BugHit[];
}

export function bugForTask(ledger: Ledger, taskId: string): Bug | undefined {
  const bug = ledger.db.prepare("SELECT * FROM bugs WHERE task_id = ?").get(taskId) as Bug | undefined;
  return bug && redacted(bug);
}

/** The distinct places a bug was seen, hits whose command also passed on that commit (`flaky`) left out: tasks, or streams for hits with no task. */
function cases(hits: BugHit[]): string[] {
  const out = new Set<string>();
  for (const h of hits) {
    if (h.flaky) continue;
    out.add(h.task_id ?? (h.stream_id ? `stream ${h.stream_id}` : "outside any task"));
  }
  return [...out];
}

export interface RecordInput {
  text: string;
  kind: string;
  source: string;
  task_id?: string;
  stream_id?: string;
  run_id?: number;
  commit_sha?: string;
  flaky?: boolean;
  /** Someone filed it on purpose (`orchid bug add`): plain text with no error lines is a bug too. */
  report?: boolean;
}

export type RecordOutcome =
  | { action: "ignored" }
  | { action: "new" | "recurred"; bug: Bug }
  | { action: "escalated"; bug: Bug; taskId: string; cases: string[] }
  | { action: "reopened"; bug: Bug; taskId: string; fixedCommit: string | null };

/** Record one failure. Escalates or reopens as the rules say, and logs what it did. */
export function recordBug(ledger: Ledger, config: OrchidConfig, input: RecordInput, now = new Date()): RecordOutcome {
  // A failed run's log with no error lines says nothing about which bug; a report always does.
  const fp = input.report ? reportFingerprint(input.text) : bugFingerprint(input.text);
  if (!fp) return { action: "ignored" };
  const at = now.toISOString();
  const task = input.task_id ? ledger.getTask(input.task_id) : undefined;
  const stream = input.stream_id ?? task?.stream_id ?? null;
  return ledger.transaction(() => {
    const known = ledger.db.prepare("SELECT * FROM bugs WHERE fingerprint = ?").get(fp.fingerprint) as Bug | undefined;
    let bug = known && redacted(known);
    const sample = redactSecrets(input.text).split(LINE_BREAK).filter(Boolean).slice(-40).join("\n").slice(0, 4000);
    let fresh = false;
    if (!bug) {
      const id = ledger.db
        .prepare("INSERT INTO bugs (fingerprint, title, kind, sample, stream_id, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(fp.fingerprint, fp.title, input.kind, sample, stream, at, at).lastInsertRowid as number;
      bug = getBug(ledger, id)!;
      fresh = true;
    } else {
      ledger.db.prepare("UPDATE bugs SET last_seen = ?, sample = ? WHERE id = ?").run(at, sample, bug.id);
    }
    ledger.db
      .prepare("INSERT INTO bug_hits (bug_id, task_id, stream_id, run_id, commit_sha, source, flaky, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(bug.id, input.task_id ?? null, stream, input.run_id ?? null, input.commit_sha ?? null, input.source, input.flaky ? 1 : 0, at);
    ledger.logEvent("bug.seen", { bug: bug.id, task: input.task_id ?? null, stream, run: input.run_id ?? null, flaky: !!input.flaky, title: fp.title }, input.source);
    if (input.flaky) return { action: fresh ? "new" : "recurred", bug: getBug(ledger, bug.id)! } as const;

    // A fixed bug is back: the fix did not hold.
    if (bug.status === "fixed") {
      ledger.db.prepare("UPDATE bugs SET status = 'open', reopened = reopened + 1 WHERE id = ?").run(bug.id);
      const taskId = rootCauseTask(ledger, bug, cases(bugHits(ledger, bug.id)), `came back after ${bug.fixed_commit?.slice(0, 10) ?? "its fix"}`);
      ledger.logEvent("bug.reopened", { bug: bug.id, fixed_commit: bug.fixed_commit, task: taskId }, input.source);
      return { action: "reopened", bug: getBug(ledger, bug.id)!, taskId, fixedCommit: bug.fixed_commit } as const;
    }
    if (bug.status === "wontfix") return { action: "recurred", bug } as const;

    const seenIn = cases(bugHits(ledger, bug.id));
    const rootTask = bug.task_id ? ledger.getTask(bug.task_id) : undefined;
    const rootOpen = rootTask && rootTask.status !== "done" && rootTask.status !== "dropped";
    if (seenIn.length >= config.bugs.rootCauseAt && !rootOpen) {
      const taskId = rootCauseTask(ledger, bug, seenIn, `seen in ${seenIn.length} places`);
      ledger.logEvent("bug.escalated", { bug: bug.id, task: taskId, cases: seenIn }, input.source);
      return { action: "escalated", bug: getBug(ledger, bug.id)!, taskId, cases: seenIn } as const;
    }
    if (rootOpen) {
      // Keep the root-cause task's list of cases current.
      ledger.updateTask(rootTask.id, { title: rootCauseTitle(bug, seenIn) });
    }
    return { action: fresh ? "new" : "recurred", bug: getBug(ledger, bug.id)! } as const;
  });
}

function rootCauseTitle(bug: Bug, seenIn: string[]): string {
  return `Root cause: ${bug.title.slice(0, 90)} (bug #${bug.id}, seen in ${seenIn.join(", ") || "one place"})`;
}

/**
 * One inbox item per bug, with every case in it, so it is fixed once. Its hits are the evidence;
 * it waits under Next release, and the owner promotes it;
 * its done gate needs a test file changed on its branch (the regression test).
 */
function rootCauseTask(ledger: Ledger, bug: Bug, seenIn: string[], why: string): string {
  const existing = bug.task_id ? ledger.getTask(bug.task_id) : undefined;
  const title = rootCauseTitle(bug, seenIn);
  if (existing) {
    ledger.updateTask(existing.id, { title, status: "inbox" });
    return existing.id;
  }
  const id = `BUG-${bug.id}`;
  if (!ledger.getTask(id)) {
    addFoundTask(ledger, { id, title, lane: "fix", ...(bug.stream_id ? { stream_id: bug.stream_id } : {}) }, { kind: "bug", ref: `bug#${bug.id}`, observed: why });
  }
  ledger.db.prepare("UPDATE bugs SET task_id = ? WHERE id = ?").run(id, bug.id);
  ledger.logEvent("bug.task", { bug: bug.id, task: id, why }, "orchid");
  return id;
}

/**
 * Files changed on the task's branch since it left the main line: none known (no `files`) when
 * there is no main line, and a `problem` when git found the branch point but could not list the
 * files (#293), which a gate reading them fails closed on.
 */
export function branchFiles(cwd: string, base: string): { files?: string[]; problem?: string } {
  const from = mergeBase(cwd, baseRefs(base));
  // A base git can't read is not "no main line": the gate reading this fails closed on it (#322).
  if (!from.ok) return { problem: from.why };
  if (!from.out) return {};
  // Every changed tree entry, a submodule link included: diff-tree, not Orchid's porcelain diff.
  const listed = changes(cwd, from.out, "HEAD");
  return listed.ok ? { files: listed.out } : { problem: listed.why };
}

/** The owner's way past a finding's test for one exact commit (override.ts), when it can't be tested deterministically. */
export const findingTestTag = (task: string) => `finding-test:${task}`;

/**
 * A pre-merge finding's fix task (#339 P2): a test this branch adds or changes names the task, so
 * the reproduced case stays in the suite, preferably as a guard or table row for its whole class.
 */
function findingTestCheck(config: OrchidConfig, task: Task, head: string | null, cwd: string): string | undefined {
  const { files: changed, problem } = branchFiles(cwd, baseOf(config));
  const need = `${task.id} fixes a finding of the pre-merge review${head ? ` of ${head.slice(0, 10)}` : ""}, so it needs a test that fails there and names ${task.id} (in its name or a comment)`;
  if (problem) return `${need}, but Orchid can't tell whether one changed: ${problem}.`;
  if (!changed) return undefined;
  const pattern = new RegExp(config.bugs.testPattern);
  const named = new RegExp(`(^|[^\\w-])${task.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
  if (changed.some((f) => pattern.test(f) && existsSync(path.join(cwd, f)) && named.test(readText(path.join(cwd, f))))) return undefined;
  return `${need}: none of this branch's tests does. One guard or table row for the whole class is better than a narrow test. If it can't be tested deterministically, give --reason to ask the owner to pass this commit.`;
}

/** The extra done-gate rule for a bug's root-cause task, or a pre-merge finding's fix: a test changed on its branch. */
export function regressionTestCheck(ledger: Ledger, config: OrchidConfig, task: Task, cwd: string): string | undefined {
  const finding = findingEvidence(ledger, task.id);
  if (finding?.when === "before-merge") return findingTestCheck(config, task, finding.head, cwd);
  const bug = bugForTask(ledger, task.id);
  if (!bug) return undefined;
  const { files: changed, problem } = branchFiles(cwd, baseOf(config));
  if (problem) return `${task.id} fixes bug #${bug.id} (${bug.title.slice(0, 80)}) and needs a regression test, but Orchid can't tell whether one changed: ${problem}.`;
  if (!changed) return undefined; // No main line to compare with; the evidence rule still applies.
  const pattern = new RegExp(config.bugs.testPattern);
  if (changed.some((f) => pattern.test(f))) return undefined;
  return `${task.id} fixes bug #${bug.id} (${bug.title.slice(0, 80)}) and needs a regression test that reproduces it: no test file changed on this branch (${changed.length} file(s) changed).`;
}

/** A root-cause task reached done: the bug is fixed at that commit. */
export function markFixed(ledger: Ledger, taskId: string, commit: string | undefined, now = new Date()): Bug | undefined {
  const bug = bugForTask(ledger, taskId);
  if (!bug || bug.status === "fixed") return undefined;
  ledger.db.prepare("UPDATE bugs SET status = 'fixed', fixed_commit = ?, fixed_at = ? WHERE id = ?").run(commit ?? null, now.toISOString(), bug.id);
  ledger.logEvent("bug.fixed", { bug: bug.id, task: taskId, commit: commit ?? null }, "orchid");
  return getBug(ledger, bug.id);
}

/** Save the lesson from a fix and add it to the owning stream's notes, so the next agent there reads it. */
export function addLesson(ledger: Ledger, orchidDir: string, bugId: number, lesson: string, now = new Date()): Bug {
  const bug = getBug(ledger, bugId);
  if (!bug) throw new Error(`No bug #${bugId}`);
  const task = bug.task_id ? ledger.getTask(bug.task_id) : undefined;
  const stream = task?.stream_id ?? bug.stream_id;
  ledger.db.prepare("UPDATE bugs SET lesson = ? WHERE id = ?").run(lesson, bugId);
  if (stream) noteStream(orchidDir, stream, `Lesson from bug #${bugId} (${bug.title.slice(0, 60)}): ${lesson}`, now.toISOString());
  ledger.logEvent("bug.lesson", { bug: bugId, stream: stream ?? null, lesson });
  return getBug(ledger, bugId)!;
}

export interface BugReport {
  days: number;
  recurring: { bug: Bug; hits: number; cases: string[] }[];
  areas: { stream: string; hits: number }[];
  regressed: Bug[];
  /** Failures whose command also passed on that commit, cause not known: `runs` names one of each. */
  flaky: MixedBug[];
  /** The same, where every failure's log says a declared package could not be found. */
  setup: MixedBug[];
}

/** Failures of one bug or, where a failed log had no error line and so recorded no bug, of one command. */
export interface MixedBug {
  bug?: Bug;
  command?: string;
  hits: number;
  runs: string;
}

/** The weekly report: top recurring classes, which areas produce bugs, fixes that did not hold, and failures whose command also passed on that commit. `paths`: with those runs' logs (besidePass) and commands, both of which can name folders of this computer. */
export function bugReport(ledger: Ledger, days: number, now = new Date(), paths = true): BugReport {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const hits = ledger.db.prepare("SELECT * FROM bug_hits WHERE at >= ?").all(since) as BugHit[];
  const byBug = new Map<number, BugHit[]>();
  for (const h of hits) byBug.set(h.bug_id, [...(byBug.get(h.bug_id) ?? []), h]);
  const recurring = [...byBug.entries()]
    .map(([id, hs]) => ({ bug: getBug(ledger, id)!, hits: hs.filter((h) => !h.flaky).length, cases: cases(hs) }))
    .filter((r) => r.hits > 1 || r.cases.length > 1)
    .sort((a, b) => b.cases.length - a.cases.length || b.hits - a.hits)
    .slice(0, 10);
  const areaCount = new Map<string, number>();
  for (const h of hits) if (!h.flaky) areaCount.set(h.stream_id ?? "(no stream)", (areaCount.get(h.stream_id ?? "(no stream)") ?? 0) + 1);
  const areas = [...areaCount.entries()].map(([stream, n]) => ({ stream, hits: n })).sort((a, b) => b.hits - a.hits);
  const regressed = (ledger.db
    .prepare("SELECT b.* FROM bugs b WHERE b.reopened > 0 AND EXISTS (SELECT 1 FROM events e WHERE e.kind = 'bug.reopened' AND e.ts >= ? AND json_extract(e.payload, '$.bug') = b.id)")
    .all(since) as Bug[]).map(redacted);
  const seen = new Map<number | string, { run?: Run; mixed?: MixedResults }[]>();
  const add = (key: number | string, run?: Run) => seen.set(key, [...(seen.get(key) ?? []), { run, mixed: run && mixedResults(ledger, run) }]);
  for (const h of hits) if (h.flaky) add(h.bug_id, h.run_id === null ? undefined : ledger.getRun(h.run_id));
  // `orchid run` said these failed and passed too (run.mixed). It says so once, so a later failure is in by its own time.
  const said = ledger.db
    .prepare(
      `SELECT DISTINCT f.* FROM events e JOIN runs m ON m.id = json_extract(e.payload, '$.run')
       JOIN runs f ON f.kind = m.kind AND f.command = m.command AND f.commit_sha = m.commit_sha AND f.clean = 1 AND f.exit_code != 0
       WHERE e.kind = 'run.mixed' AND (e.ts >= ? OR f.ended_at >= ?) AND NOT EXISTS (SELECT 1 FROM bug_hits h WHERE h.run_id = f.id) ORDER BY f.id`,
    )
    .all(since, since) as Run[];
  for (const run of said) add(shownTitle(run.command.replaceAll(homedir() + path.sep, "~/")), run);
  const flaky: MixedBug[] = [];
  const setup: MixedBug[] = [];
  for (const [key, failures] of seen) {
    // Judged by its failures from a clean tree. Another one's code may not be the commit's, so it explains nothing and is marked.
    const clean = failures.filter((f) => f.run?.clean === 1);
    const unexplained = clean.find((f) => !f.mixed?.missing.has(f.run!.id));
    const { run, mixed } = unexplained ?? clean[0] ?? failures[0]!;
    const unclean = failures.filter((f) => f.run && f.run.clean !== 1);
    const mark = unclean.length ? `${unclean.length} with uncommitted changes${unclean.some((f) => f.run!.clean === null) ? " or a tree Orchid couldn't read" : ""}, so the code may have differed` : "";
    (unexplained || !clean.length ? flaky : setup).push({
      ...(typeof key === "number" ? { bug: getBug(ledger, key)! } : { command: paths ? key : `orchid run ${run!.kind}` }),
      hits: failures.length,
      runs: [mark, mixed ? besidePass(mixed, run, paths) : ""].filter(Boolean).join("; "),
    });
  }
  for (const list of [flaky, setup]) list.sort((a, b) => b.hits - a.hits);
  return { days, recurring, areas, regressed, flaky, setup };
}

export function formatBugReport(r: BugReport): string {
  const lines = [`Bugs over the last ${r.days} days`];
  if (!r.recurring.length && !r.regressed.length && !r.flaky.length && !r.setup.length) return `${lines[0]}: nothing recurring, nothing regressed, nothing that both passed and failed on one commit.`;
  if (r.recurring.length) {
    lines.push("", "Recurring:");
    for (const x of r.recurring) lines.push(`- #${x.bug.id} ${x.bug.title.slice(0, 80)}: ${x.hits} hit(s) in ${x.cases.join(", ")} [${x.bug.status}${x.bug.task_id ? `, ${x.bug.task_id}` : ""}]`);
  }
  if (r.areas.length) lines.push("", `By area: ${r.areas.map((a) => `${a.stream} ${a.hits}`).join(", ")}`);
  if (r.regressed.length) {
    lines.push("", "Fixes that did not hold:");
    for (const b of r.regressed) lines.push(`- #${b.id} ${b.title.slice(0, 80)} (fixed at ${b.fixed_commit?.slice(0, 10) ?? "?"}, reopened ${b.reopened} time(s))`);
  }
  const mixed = (head: string, bugs: MixedBug[]) => {
    if (bugs.length) lines.push("", head, ...bugs.map((m) => `- ${m.bug ? `#${m.bug.id} ${m.bug.title.slice(0, 80)}` : `\`${m.command!.slice(0, 80)}\``}: ${m.hits} failure(s)${m.runs ? `; ${m.runs}` : ""}`));
  };
  mixed("Passed and failed on the same commit, cause unknown (an intermittent test, or a change in its setup or surroundings; not counted against retries). Compare the logs, or run the command again with --repeat 5:", r.flaky);
  mixed("Points to missing setup (a failed run's log says a declared package could not be found, and the command also passed on the same commit; not counted against retries). Install or build the project's packages, and check with --repeat 5 that nothing else fails:", r.setup);
  return lines.join("\n");
}
