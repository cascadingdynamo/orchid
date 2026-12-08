/**
 * Which lane a new task goes to (#241). A task whose source is a bug report is fix work, wherever
 * it is made: `orchid task add`, an accepted plan piece, an issue the sync takes in. Usage pacing
 * and the roadmap-done Idle let the fix lane through when nothing else starts, so a bug the owner
 * asked to fix must not land in the feature lane by default (the #107 pilot waited 40 minutes).
 *
 * A lane someone chose (`--lane`, a `lane:<x>` label) always stands. Otherwise a task is a fix when
 * it serves a bug (`--serves bug:<proof>`), carries a bug label, or its wording reads as a bug
 * report. The wording test is deliberately narrow, since a wrong fix jumps usage pacing while a
 * missed one only waits in the feature lane (a label or `--lane fix` puts it right): a bug-report
 * heading or prefix ("Bug report:", "Bug:", "Bugfix:", "Hotfix:", "Hotfix for ...", "Regression:",
 * "Fix:", "fix(scope):", "Fixes #N", "Crash on/when ..."), "is a bug report", or fixing a bug,
 * crash, regression or defect. The bug word counts only as the head of what is fixed: it ends the
 * line or a clause, or a preposition or clause word follows it ("the crash when ...", "the bug it
 * describes"). One that modifies another noun ("bug bounty page", "crash logs UI", "regression
 * testing CI job", "bug report template") is a feature, as are "fixed bugs", "a 'fix crash'
 * button" and "Debug view". A head-word rule rather than a list of nouns, so a new noun after the
 * bug word is a feature without anyone adding it.
 */

// A line's start, past heading, quote and list marks.
const LINE = String.raw`^[\t >#*-]*`;
// What may follow the bug word when it heads the fixed phrase: a preposition or clause word.
const AFTER_HEAD = "on|in|when|while|after|at|with|from|that|which|where|if|during|for|of|caused|introduced|found|it|they|this";
// Bug, crash, regression or defect as the head of the thing fixed: followed by the end of the line,
// punctuation, or AFTER_HEAD. Not as a modifier of another noun ("crash logs", "bug bounty").
const FIXED_THING = String.raw`(?:bugs?|crash(?:es)?|regressions?|defects?)(?=[ \t]*$|[ \t]*[,.;:!?()]|\s+(?:${AFTER_HEAD})\b)`;

const BUG_WORDING: readonly RegExp[] = [
  // A heading or prefix: "Bug:", "Bug report:", "Bugfix:", "Regression:", "Fix:", "fix(scope):".
  new RegExp(`${LINE}(?:bug(?:\\s+report)?|bug-?fix|hot-?fix|regression|fix(?:\\([^)\\n]*\\))?)\\s*:`, "im"),
  // A heading that is only "Bug" or "Bug report".
  /^#+[ \t]*bug(?:\s+report)?[ \t]*$/im,
  // "Hotfix for ..." or "Bugfix for ..." at the start (bare, without the colon, it names a thing:
  // "Hotfix process doc"), "Fixes #12", "Crash on/when ...".
  new RegExp(`${LINE}(?:hot-?fix|bug-?fix)\\s+for\\b`, "im"),
  new RegExp(`${LINE}fix(?:es)?\\s+#\\d+`, "im"),
  new RegExp(`${LINE}crash(?:es)?\\s+(?:on|when|while|after)\\b`, "im"),
  /\bis\s+a\s+bug\s+report\b/i,
  // Fixing a bug, crash, regression or defect, up to three words between ("fix the counting bug").
  // Not "fixed bugs" (a noun phrase), and not a quoted label ("a 'fix crash' button").
  new RegExp(String.raw`(?<!['"])\bfix(?:es|ing)?\b(?:\s+[\w'-]+){0,3}?\s+${FIXED_THING}`, "im"),
];

const BUG_LABELS = new Set(["bug", "type: bug", "type:bug", "type/bug", "type::bug", "kind/bug", "kind:bug", "kind::bug", "bugfix", "hotfix", "defect", "crash", "regression", "security"]);

/** Whether some wording reads as a bug report. */
export function isBugReport(text: string | null | undefined): boolean {
  return !!text && BUG_WORDING.some((re) => re.test(text));
}

/** Whether a forge's labels mark an issue as a bug report. */
export function hasBugLabel(labels: readonly string[] | undefined): boolean {
  return !!labels?.some((l) => BUG_LABELS.has(l.trim().toLowerCase()));
}

export interface LaneSource {
  /** The lane someone chose: it stands. */
  lane?: string;
  /** What the task itself says: its title and text. */
  wording?: readonly (string | null | undefined)[];
  labels?: readonly string[];
  /** What the task serves; `bug` is a reproduced bug. */
  serves?: { kind: string };
}

/** The lane for a new task: the chosen one, else fix for a bug report, else feature. */
export function laneFor(src: LaneSource): string {
  if (src.lane) return src.lane;
  if (src.serves?.kind === "bug" || hasBugLabel(src.labels) || src.wording?.some(isBugReport)) return "fix";
  return "feature";
}
