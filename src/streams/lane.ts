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
 * line, any punctuation follows it (in any script: "the bug。", "the crash “export fails”", "the
 * bug - export"), or a preposition, clause word or issue number does ("the crash when ...", "the
 * bug it describes", "the bug and add a test", "bug #12"). One that modifies another noun ("bug
 * bounty page", "crash logs UI", "regression testing CI job", "bug report template",
 * "bug-tracker link") is a feature, as are "fixed bugs", "a 'fix crash' button" and "Debug view".
 * A head-word rule rather than a list of nouns, so a new noun after the bug word is a feature
 * without anyone adding it. Known miss: "of" counts as a head-word follower, so "Fix the bug of the
 * week page" reads as a fix; telling that from "the crash of the editor" needs more than a word rule.
 */

// A line's start, past heading, quote and list marks.
const LINE = String.raw`^[\t >#*-]*`;
// What may follow the bug word when it heads the fixed phrase: a preposition or clause word.
const AFTER_HEAD = "on|in|when|while|after|at|with|from|that|which|where|if|during|for|of|caused|introduced|found|it|they|this|and|so|by|to|since|under|we|you";
// Bug, crash, regression or defect as the head of the thing fixed: followed by the end of the line,
// any Unicode punctuation, AFTER_HEAD, or an issue number. Punctuation joined to the word counts
// unless it joins a compound or possessive ("bug-tracker", "crash's log", "bug–tracker"): COMPOUND_JOINERS.
// Not as a modifier of another noun ("crash logs", "bug bounty"). Needs the u flag.
// Hyphens (ASCII, U+2010, U+2011, the en dash U+2013 when joined, small U+FE63, fullwidth U+FF0D),
// apostrophes (ASCII, U+2019, fullwidth U+FF07) and connectors (underscore, undertie U+203F).
const COMPOUND_JOINERS = String.raw`\-\u2010\u2011\u2013\uFE63\uFF0D'\u2019\uFF07_\u203F`;
const FIXED_THING = String.raw`(?:bugs?|crash(?:es)?|regressions?|defects?)(?=[ \t]*$|[ \t]+\p{P}|(?![${COMPOUND_JOINERS}])\p{P}|\s+(?:${AFTER_HEAD})\b|\s+#\d)`;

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
  // "Fix it: the crash" names the thing fixed after a colon.
  new RegExp(String.raw`(?<!['"])\bfix(?:es|ing)?\b(?:\s+it\s*:)?(?:\s+[\w'-]+){0,3}?\s+${FIXED_THING}`, "imu"),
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

/**
 * The lane a stream opens in (#315): its tasks' own lane, never a caller's flag, so usage pacing
 * (fix-only, say) judges the work the stream will do. An agent's `--lane` is checked against it:
 * one that differs is refused, as are tasks from two lanes, and a `--lane` with no task to take a
 * lane from (an agent's stream without tasks is feature work, the paced default). The owner may
 * choose any lane (`owner`). #319's finishing rules reuse this.
 */
export function streamLane(tasks: readonly { id: string; lane: string }[], asked: string | undefined, by: { owner: boolean } = { owner: false }): string {
  if (by.owner && asked !== undefined) return asked;
  const lanes = [...new Set(tasks.map((t) => t.lane))];
  if (lanes.length > 1) {
    const list = lanes.map((l) => `${tasks.filter((t) => t.lane === l).map((t) => t.id).join(", ")} (${l})`).join(" and ");
    throw new Error(`Refused: ${list} are in different lanes. A stream works in one lane; open one stream per lane.`);
  }
  const own = lanes[0];
  if (own === undefined) {
    if (asked !== undefined && !by.owner && asked !== "feature") {
      throw new Error(`Refused: a stream takes its lane from its tasks, and this one names none. Name them with --task (their lane is the stream's), or leave out --lane.`);
    }
    return asked ?? "feature";
  }
  if (asked !== undefined && asked !== own) {
    throw new Error(`Refused: --lane ${asked} does not match the lane of ${tasks.map((t) => t.id).join(", ")}, which is ${own}. A stream opened for tasks takes their lane; leave out --lane.`);
  }
  return own;
}

/**
 * The lane a new task goes to, for `orchid task add` (#315): the owner's `--lane` stands; an agent's
 * lane is what the task's own record says (laneFor: its wording, or a bug it serves), and an agent's
 * `--lane` that differs is refused, so an agent cannot put feature work past fix-only pacing.
 */
export function taskLane(src: Omit<LaneSource, "lane">, asked: string | undefined, by: { owner: boolean }): string {
  if (by.owner) return laneFor({ ...src, lane: asked });
  const derived = laneFor(src);
  if (asked !== undefined && asked !== derived) {
    throw new Error(
      `Refused: an agent's task takes its lane from what it is, and this one is ${derived} work. A fix is worded as a bug report ("Fix the crash on save") or serves a reproduced bug (--serves bug:<proof>); leave out --lane, or ask the owner to choose it.`,
    );
  }
  return derived;
}

/** The lanes every project has: fix and feature (the default `lanes`), and the weekly sweep's maintenance. */
export const BUILT_IN_LANES = ["fix", "feature", "maintenance"] as const;

/**
 * A lane someone chose with `--lane`, checked: a built-in one or one in orchid.config.json's
 * `lanes`. An unknown name is refused, so a typo cannot make a lane no slot or pacing rule knows.
 */
export function checkLane(lane: string, configured: Record<string, unknown> = {}): string {
  const name = lane.trim();
  const known = [...new Set<string>([...BUILT_IN_LANES, ...Object.keys(configured)])];
  if (known.includes(name)) return name;
  const list = known.length > 1 ? `${known.slice(0, -1).join(", ")} or ${known.at(-1)}` : known[0];
  throw new Error(`There is no lane "${name}". Use ${list}.`);
}
