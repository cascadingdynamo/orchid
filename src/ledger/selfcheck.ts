import { redactSecrets } from "./redact.js";
import { existsSync } from "node:fs";
import type { GateName } from "./gate-names.js";
import { branchFiles } from "../bugs/bugs.js";
import { emptyTree, isAncestor, mergedTree, treeOf } from "../git/gate-read.js";
import type { OrchidConfig } from "../config.js";
import { configuredTestCommands, testCommandRun } from "./evidence-command.js";
import { syncMade } from "./task-ids.js";
import { findingEvidence } from "../streams/blind-review.js";
import { finishCriteria } from "../streams/finish.js";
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
  /** Recorded by Orchid itself for its own merge-main task (#638), not by an agent. */
  byOrchid?: true;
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

type CriterionHeading = "done when" | "acceptance criteria";

/** A completion heading's text, optionally emphasized or followed by a note or colon. */
export function isDoneWhenHeading(text: string, section?: CriterionHeading): boolean {
  const name = /^(done when|acceptance criteria)(?:\s*\(.*\))?$/i.exec(text.replace(/[*_]/g, "").trim().replace(/:$/, "").trim())?.[1]?.toLowerCase();
  return !!name && (!section || name === section);
}

/** An empty checkbox, a template comment or a placeholder is no completion criterion. */
function criterion(line: string): boolean {
  const claim = line.replace(/^\**AC\d+\**\s*(?::|$)/i, "").replace(/<!--.*?-->/g, "").trim();
  return /[\p{L}\p{N}]/u.test(claim) && !/^(?:\[x\]|todo|tbd|n\/a|<[^>]+>|an outcome a test can check)[.!]?$/i.test(claim);
}
/**
 * A line that opens a Done when section without a heading: `Done when:` alone (`**Done when:**`,
 * `_Done when:_`, also as a bullet), or a lead-in sentence that ends in ":" (`**Done when** the fixture
 * drafts:`). The lead-in itself is not an item; the bullets under it are (#650). A bullet that ends
 * in ":" (`- Done when the CLI prints:` over indented code) is an item, not a lead-in.
 */
const DONE_WHEN_LEAD_IN = /^\s*(?:(?:[-*+]\s+)?[*_]*done when[*_]*:?[*_]*\s*$|[*_]*done when\b.*:[*_]*\s*$)/i;

/**
 * Completion lines in a plan or an issue body. A gate may ask for one specific heading. By default
 * read both, plus lead-ins and sentences starting "Done when". Several points in one sentence stay one
 * line. "for each Done when line" mid-sentence is not one (#639). `unread` is true when a Done when
 * section has text but no item Orchid can read (a paragraph or a table): that text would be
 * required by nobody, so the self-check gate names it instead of passing with no lines. Any one such
 * section sets it, even beside sections that were read; so does a comment still open when the section ends.
 */
export function doneWhenSection(text: string | undefined, section?: CriterionHeading): { lines: string[]; unread: boolean } {
  if (!text) return { lines: [], unread: false };
  const out: string[] = [];
  let unread = false;
  let inSection = false;
  let headed = false;
  let found = 0;
  let content = false;
  let comment = false;
  const close = () => {
    // A comment still open at the section's end hid whatever followed it: unread, not empty.
    if (inSection && (comment || (content && !found))) unread = true;
    inSection = false;
  };
  for (let line of text.replace(/```[\s\S]*?```/g, "").split(LINE_BREAK)) {
    const h = /^#{1,6}\s+(.+?)\s*:?\s*$/.exec(line);
    if (h || (!section && DONE_WHEN_LEAD_IN.test(line))) {
      close();
      inSection = !h || isDoneWhenHeading(h[1]!, section);
      headed = !!h;
      found = 0;
      content = false;
      comment = false;
      continue;
    }
    if (inSection) {
      // A comment that starts a line is not text, over one line or several (the template's guide);
      // text after its `-->` is. Only a line that starts with `<!--` opens one, so an item quoting `<!--` in code stays whole.
      if (comment || /^\s*<!--/.test(line)) {
        const end = line.indexOf("-->", comment ? 0 : line.indexOf("<!--") + 4);
        comment = end < 0;
        line = line.slice(end + 3).trimStart();
        if (comment || !line.trim()) continue;
      }
      const b = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/.exec(line);
      if (b) {
        out.push(b[1]!);
        found++;
      } else if (line.trim() && /^\s/.test(line) && found) out[out.length - 1] += ` ${line.trim()}`;
      // A flush paragraph ends an informal lead-in. Under a heading it can introduce another group of checks.
      else if (line.trim() && found && !headed) close();
      else if (line.trim()) content = true;
      if (inSection) continue;
    }
    if (section) continue;
    for (const m of line.matchAll(/(?:^\s*(?:(?:[-*+]|\d+[.)])\s+)?|[.!?]\s+)\**Done when\**:?\**\s+([^.]+(?:\.(?=\S)[^.]*)*)\.?/gi)) out.push(m[1]!.trim());
  }
  close();
  return { lines: [...new Set(out.filter(criterion))], unread };
}

export const doneWhenLines = (text: string | undefined, section?: CriterionHeading): string[] => doneWhenSection(text, section).lines;

/**
 * Lowercase, punctuation gone, and `/`, `-` and dashes splitting words as spaces do (#191). Every
 * look-alike of a quote, apostrophe or dash is folded to the ASCII one first, here and nowhere else,
 * so "doesn\u2019t" (curly) reads as "doesn't" and still counts as a negation.
 */
const norm = (s: string) =>
  s
    .replace(/[\u2018\u2019\u201B\u02BC\u02B9\u2032\uFF07\u00B4`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033\uFF02]/g, '"')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-")
    .toLowerCase()
    .replace(/[`*_"'.,:;!?()]/g, "")
    .replace(/[/\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Words that carry no claim of their own, so a reword may add or drop them. Negations are never here. */
const STOP = new Set(["a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "for", "with", "by", "from", "as", "is", "are", "be", "been", "being", "was", "were", "it", "its", "this", "that", "these", "those", "then", "so", "into", "onto", "has", "have", "had", "does", "do", "did"]);

/** Words that turn a claim around: a line and the entry for it must agree on having one. */
const NEGATION = /^(not|no|never|none|nothing|nor|neither|without|cannot|(do|does|did|is|are|was|were|has|have|had|ca|wo|would|should|could|must)nt)$/;

/**
 * A light stem, so shows/showing/shown-style endings match: -s, -es, -ies, -ed and -ing come off,
 * a doubled last consonant is undone (logged, running) and a final e is dropped (delete, deleted).
 */
function stem(w: string): string {
  if (w.length <= 3) return w;
  let s = w;
  if (s.endsWith("ing") && s.length > 5) s = s.slice(0, -3);
  else if (s.endsWith("ed") && !s.endsWith("eed") && s.length > 4) s = s.slice(0, -2);
  else if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (/(ss|sh|ch|x|z)es$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s !== w && /([b-df-hj-np-tv-z])\1$/.test(s) && !/(ll|ss|zz)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

const contentWords = (normed: string) => normed.split(" ").filter((w) => w && !STOP.has(w));

/**
 * Whether a self-check entry is the given "Done when" line: it holds the whole line (copied, maybe
 * with more around it), or it is the line reworded a little. A reword is judged on the line's content
 * words (small words like "the" or "and" dropped, endings stripped, `/` and `-` splitting words):
 * a line of three needs all three, a longer one may miss one word in four. A line of one or two
 * content words must be there as written, and a line with a negation needs an entry with one (and
 * the other way round). So "sums" can't stand for "sums two numbers and rejects strings", a dropped
 * clause isn't a reword, and "deletes a branch" can't stand for "never deletes a branch" (#191, #285).
 */
const covers = (line: string, entry: string) => {
  const a = norm(line);
  const b = norm(entry);
  if (!a || !b) return false;
  const words = contentWords(a);
  const have = contentWords(b);
  // Similar acceptance criteria still need their own proof. An id is never a dispensable word.
  if (/^ac\d+$/.test(words[0] ?? "") && !have.includes(words[0]!)) return false;
  // Negation parity comes first, before any shortcut: "never deletes an unmerged branch" holds
  // "deletes an unmerged branch" word for word but claims the opposite. This may over-refuse an
  // entry that negates some other clause; copying the line as written still passes.
  if (words.some((w) => NEGATION.test(w)) !== have.some((w) => NEGATION.test(w))) return false;
  if (b.includes(a)) return true;
  if (words.length <= 2) return false;
  // Every negation reads as "not", so "doesn't" and "does not" are the same word.
  const token = (w: string) => (NEGATION.test(w) ? "not" : stem(w));
  const need = new Set(words.map(token));
  const got = new Set(have.map(token));
  const matched = [...need].filter((w) => got.has(w)).length;
  return matched >= need.size - (need.size >= 4 ? Math.floor(need.size / 4) : 0);
};

const key = (task: string) => `task.selfcheck:${task}`;
/** The owner's question about going past an incomplete self-check. */
export const selfcheckTag = (task: string) => `selfcheck:${task}`;

export function recordSelfCheck(ledger: Ledger, taskId: string, check: SelfCheck, actor: string): SelfCheck {
  // Keep a generated task's checks for verification after it is built. Older completed tasks stay as they were.
  if (!storedDoneWhen(ledger, taskId).length) {
    const task = ledger.getTask(taskId);
    const lines = task ? generatedCriteria(ledger, task) : [];
    if (lines.length) ledger.setSetting(fixedKey(taskId), JSON.stringify(lines));
  }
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
export function fixDoneWhen(ledger: Ledger, task: Task, replace: boolean): string | undefined {
  if (replace || ledger.getSetting(fixedKey(task.id)) === undefined) ledger.setSetting(fixedKey(task.id), JSON.stringify(doneWhenLines(planText(task))));
  return unreadDoneWhen(ledger, task);
}

function storedDoneWhen(ledger: Ledger, task: string): string[] {
  try {
    const lines: unknown = JSON.parse(ledger.getSetting(fixedKey(task)) ?? "[]");
    return Array.isArray(lines) ? lines.filter((line) => typeof line === "string" && criterion(line)) : [];
  } catch {
    return [];
  }
}

/**
 * These corrections go straight to ready without a plan, including ones already in flight on upgrade.
 * Use the recorded scope that admitted them, never a worker's task title or a reserved-looking id.
 */
function generatedCriteria(ledger: Ledger, task: Task): string[] {
  if (!task.stream_id || task.plan_path || task.status === "done" || task.status === "dropped") return [];
  const finding = findingEvidence(ledger, task.id);
  if (finding?.when === "before-merge" && finding.stream === task.stream_id) {
    return [`The failure the reviewer recorded for ${task.id} no longer reproduces with the recorded steps`];
  }
  return task.parent ? finishCriteria(ledger, task.id) : [];
}

export function fixedDoneWhen(ledger: Ledger, task: Task): string[] {
  const saved = storedDoneWhen(ledger, task.id);
  return saved.length ? saved : generatedCriteria(ledger, task);
}

/** A merge-main task's built-in "Done when" (#638): it has no plan, and Orchid can prove this line itself. */
export const SYNC_DONE_WHEN = "Main is merged in and the checks pass on the merged commit";

/** The "Done when" lines a task must map: those fixed at planning, its plan's now, then its issue's (saved by the intake); a merge-main task's built-in one. */
export function taskDoneWhen(ledger: Ledger, task: Task): string[] {
  const issue = task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined;
  const own = syncMade(ledger, task.id) ? [SYNC_DONE_WHEN] : [];
  return [...new Set([...own, ...fixedDoneWhen(ledger, task), ...doneWhenLines(planText(task)), ...doneWhenLines(issue ?? undefined)])];
}

/**
 * What a worker on Orchid's own merge-main task is told (#638, gate run 2: a sync whose merge
 * conflicted sat in verifying, its worker never having written a self-check). Empty for any other task.
 */
export function syncBrief(ledger: Ledger, taskId: string, config: Pick<OrchidConfig, "release" | "jobKinds" | "hookCommand">): string[] {
  if (!syncMade(ledger, taskId)) return [];
  const cmd = config.hookCommand;
  const tests = configuredTestCommands(config);
  return [
    "",
    `## ${taskId} is Orchid's merge-main task`,
    "",
    `It has no plan. Its one Done when line is built in: "${SYNC_DONE_WHEN}".`,
    `Merge main in, commit, then run the project's test command exactly as configured, with nothing added: \`${cmd} run test --task ${taskId} -- ${tests[0] ?? "<the project's test command>"}\`.`,
    `If git merged main in with no conflict and you changed nothing else, Orchid records the self-check itself at \`${cmd} task done ${taskId}\`.`,
    `If you resolved a conflict or changed anything else, record the self-check yourself before \`${cmd} task done ${taskId}\`: \`${cmd} task selfcheck ${taskId} --template\` prints it with the Done when line; map that line to the passing run, name how your conflict resolution could fail and the test that catches it, and pass it on stdin with \`${cmd} task selfcheck ${taskId} --file -\`.`,
  ];
}

/** What Orchid needs to judge its own merge-main task (#638): its main checkout, the config, and the head the done gate judges. */
export interface SyncJudge {
  root: string;
  config: OrchidConfig;
  commit: string;
}

/**
 * Orchid's own self-check for a merge-main task it made (#638, gate run 2: one sat in verifying with
 * no self-check, since its worker had no plan to check against). Orchid vouches only from facts the
 * worker can't forge: its own note that it made the task, with main's and the old head's full ids
 * (syncMade); `commit`'s tree being exactly git's own clean merge of the two, worked out in Orchid's
 * main checkout; and a passing run of the project's test command on it. `record` when all hold;
 * else what is missing; undefined when it does not apply (the worker writes the self-check as for
 * any task): not Orchid's task, other Done when lines, or a self-check an agent recorded already.
 */
function syncSelfCheck(ledger: Ledger, task: Task, cwd: string, judge: SyncJudge, doneWhen: string[], changed: { docs: string[]; problem?: string }): { record: () => void } | string | undefined {
  const made = syncMade(ledger, task.id);
  const recorded = selfCheck(ledger, task.id);
  if (!made || (recorded && !recorded.byOrchid) || changed.problem || doneWhen.some((l) => l !== SYNC_DONE_WHEN)) return undefined;
  if (!made.main || !made.head) return undefined;
  const { root, config, commit } = judge;
  const [main, head, at] = [made.main.slice(0, 10), made.head.slice(0, 10), commit.slice(0, 10)];
  const holds = isAncestor(cwd, made.main, commit);
  if (!holds.ok) return `Orchid can't tell whether main (${main}) is merged in: ${holds.why}`;
  if (!holds.out) return `main (${main}) is not merged into ${at} yet: merge it in and run the checks again`;
  const empty = emptyTree(root);
  const merged = empty.ok ? mergedTree(root, made.head, made.main, empty.out) : empty;
  if (!merged.ok) return `Orchid can't work out git's own merge of main (${main}) into ${head}: ${merged.why}`;
  if (merged.out.conflicts.length) return `merging main (${main}) into ${head} conflicts in ${merged.out.conflicts.join(", ")}, and Orchid does not vouch for how a conflict was resolved`;
  const tree = treeOf(cwd, commit);
  if (!tree.ok) return `Orchid can't read the tree of ${at}: ${tree.why}`;
  if (tree.out !== merged.out.tree) return `${at} is not git's own merge of main (${main}) into ${head}: it changes more than that merge does, and Orchid does not vouch for those changes`;
  const run = testCommandRun(ledger, config, task, commit, cwd);
  const wanted = configuredTestCommands(config);
  if (!run) return wanted.length ? `no passing run of the project's test command (${wanted.map((c) => `\`${c}\``).join(" or ")}) on ${at}: run it with orchid run test --task ${task.id} -- ${wanted[0]}` : "the project names no test command (release.checks), so Orchid has no checks of its own to vouch with";
  return {
    record: () =>
      recordSelfCheck(
        ledger,
        task.id,
        {
          doneWhen: [{ text: SYNC_DONE_WHEN, proof: `${at} is git's own clean merge of main (${main}) into ${head}, and run #${run.id} (${redactSecrets(run.command)}) passed on it` }],
          failureModes: [{ text: "none credible: the commit is exactly git's own merge of main, and the project's tests passed on it", proof: "" }],
          docPromises: changed.docs.map((doc) => ({ doc, text: "no promise changed: merging main in adds none; the stream's own tasks pin theirs", proof: "" })),
          commit,
          byOrchid: true,
        },
        "supervisor",
      ),
  };
}

/**
 * Why `orchid task ready` refuses a plan: its Done when section has text but no item Orchid can read
 * (a paragraph, a table, or a comment never closed), so nothing in it would be required. It refuses even
 * when another section's lines were read. The planner who runs `task ready` can edit the plan, so the
 * refusal is theirs; undefined when every section is read or there is none (#650).
 */
export function unreadPlanDoneWhen(taskId: string, file: string, text: string): string | undefined {
  // Any unread section refuses, even beside read lines: its text would otherwise be dropped silently.
  if (!doneWhenSection(text).unread) return undefined;
  return `Orchid couldn't read the completion criteria in the plan for ${taskId} (a paragraph or table is not read). Write each item as a bullet under "## Done when" in ${file}, or under "## Acceptance criteria" for the spec, then run \`orchid task ready ${taskId}\` again.`;
}

/**
 * An unreadable section stays visible even when other criteria can be mapped (#650).
 * The worker needs the planner to correct it if no usable criteria remain.
 */
export function unreadDoneWhen(ledger: Ledger, task: Task): string | undefined {
  const issue = task.issue ? ledger.getSetting(`github.body:${task.issue}`) : undefined;
  const where = doneWhenSection(planText(task)).unread ? `the plan ${task.plan_path}` : doneWhenSection(issue ?? undefined).unread ? `issue #${task.issue}` : undefined;
  if (!where) return undefined;
  return `Note: ${task.id}: Orchid couldn't read some completion criteria in ${where}. The self-check covers only the criteria it could read.`;
}

/** Docs whose promises a self-check must pin: guides and hubs, not decision records or the changelog. */
export const isPromiseDoc = (file: string) => /\.md$/i.test(file) && !/^(\.orchid|\.claude|docs\/decisions|plugin)\//.test(file) && !/(^|\/)CHANGELOG\.md$/i.test(file);

const NO_CRITERIA = 'no completion criteria found. Ask the orchestrator to move the task back to planned, add a testable bullet under "## Done when" and mark it ready again';
const PROOF_PLACEHOLDER = "<test name or command that proves it>";

/** What is missing from the task's self-check, as one sentence each; empty when it is complete. */
export function selfCheckProblems(check: SelfCheck | undefined, doneWhen: string[], changedDocs: string[]): string[] {
  const problems = doneWhen.length ? [] : [NO_CRITERIA];
  if (!check) return ["no self-check is recorded", ...problems];
  const unmapped = doneWhen.filter((line) => !check.doneWhen.some((e) => e.proof && e.proof !== PROOF_PLACEHOLDER && covers(line, e.text)));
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

/**
 * The done gate's self-check rule. For Orchid's own merge-main task (`judge` given), the finding may
 * carry `record`: the done gate makes that record, which settles it, only once no other gate blocks.
 */
export function selfCheckGate(ledger: Ledger, task: Task, cwd: string, base: string, judge?: SyncJudge): { ok: false; reason: string; gate: GateName; record?: () => void } | undefined {
  const doneWhen = taskDoneWhen(ledger, task);
  const changed = changedPromiseDocs(cwd, base);
  // Orchid's own record vouches for the one commit it names, never a later one (#638).
  const stored = selfCheck(ledger, task.id);
  const check = stored?.byOrchid && stored.commit !== judge?.commit ? undefined : stored;
  const problems = selfCheckProblemsAt(check, doneWhen, changed);
  if (!problems.length) return undefined;
  const write = `Write it and record it: orchid task selfcheck ${task.id} --file - (the self-check on stdin; orchid task selfcheck ${task.id} --template prints one to fill in).`;
  const own = judge ? syncSelfCheck(ledger, task, cwd, judge, doneWhen, changed) : undefined;
  if (typeof own === "object") return { ok: false, gate: "selfcheck", reason: `${task.id}'s self-check is not complete: Orchid records it itself once no other gate holds the task.`, record: own.record };
  if (own) return { ok: false, gate: "selfcheck", reason: `${task.id}'s self-check is not complete: ${own}. Orchid records it itself only when the head is git's own clean merge of main and the project's test command passed on it; for anything else the worker writes it. ${write}` };
  return { ok: false, gate: "selfcheck", reason: `${task.id}'s self-check is not complete: ${problems.join("; ")}. ${write}` };
}

/** A self-check to fill in, with the task's "Done when" lines and changed docs already listed. */
export function selfCheckTemplate(doneWhen: string[], docs: string[]): string {
  return [
    "## Done when",
    ...(doneWhen.length ? doneWhen.map((l) => `- ${l} => ${PROOF_PLACEHOLDER}`) : [`<!-- ${NO_CRITERIA}. -->`]),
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
