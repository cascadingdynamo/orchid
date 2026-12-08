/**
 * Which lane a new task goes to (#241). A task whose source is a bug report is fix work, wherever
 * it is made: `orchid task add`, an accepted plan piece, an issue the sync takes in. Usage pacing
 * and the roadmap-done Idle let the fix lane through when nothing else starts, so a bug the owner
 * asked to fix must not land in the feature lane by default (the #107 pilot waited 40 minutes).
 *
 * A lane someone chose (`--lane`, a `lane:<x>` label) always stands. Otherwise a task is a fix when
 * it serves a bug (`--serves bug:<proof>`), carries a bug or security label, or its wording reads
 * as a bug report. The wording test is deliberately narrow: "Bug:", "bug report", or fixing a
 * bug, crash, regression or defect. "Debug view" or "bug tracker" is not a bug report.
 */

const BUG_WORDING: readonly RegExp[] = [
  // "Bug:" at the start of a line or heading, as a bug report or a SPEC opens.
  /^[\s#>*-]*bug\s*:/im,
  /\bbug\s+report\b/i,
  // Fixing a bug, crash, regression or defect, up to three words between ("fix the counting bug").
  /\bfix(?:es|ed|ing)?\b(?:\s+[\w'-]+){0,3}?\s+(?:bugs?|crash(?:es)?|regressions?|defects?)\b/i,
];

const BUG_LABELS = new Set(["bug", "type: bug", "type:bug", "kind/bug", "regression", "security"]);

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
  /** What the task says and where it came from: its title, text, goal, the owner's request. */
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
