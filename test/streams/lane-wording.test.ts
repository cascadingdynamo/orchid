import { describe, expect, it } from "vitest";
import { hasBugLabel, isBugReport, laneFor } from "../../src/streams/lane.js";

/**
 * #241 review: the wording test reads a bug report from a heading or prefix, or from fixing a bug,
 * crash, regression or defect. A noun phrase that only mentions bugs (a bug report template, a
 * crash reporter, fixed bugs in the notes) is a feature. Misses are safe: a missed fix waits in the
 * feature lane, and labels or `--lane fix` put it right; a wrong fix jumps usage pacing.
 */
const TITLES: [string, "fix" | "feature"][] = [
  ["Fix the crash when opening an empty project", "fix"],
  ["Bug: tally counts words wrong", "fix"],
  ["Fix bug in parser", "fix"],
  ["Fix the counting bug", "fix"],
  ["Fixes #12: export crashes on Windows", "fix"],
  ["Fix login redirect loop", "feature"],
  ["Fix flaky test in merge suite", "feature"],
  ["Fix typo in README", "feature"],
  ["Fix memory leak in watcher", "feature"],
  ["Fix off-by-one in timeline ruler", "feature"],
  ["Crash on startup with no config", "fix"],
  ["App crashes when the window is resized", "feature"],
  ["Regression: undo no longer restores deleted clips", "fix"],
  ["Timeline scroll jumps after zoom (regression from v0.4)", "feature"],
  ["Null pointer when the project has no tracks", "feature"],
  ["Exception thrown in save dialog", "feature"],
  ["Wrong total in the usage report", "feature"],
  ["Broken link in docs", "feature"],
  ["Security: tokens logged in plain text", "feature"],
  ["Patch XSS in the dashboard", "feature"],
  ["Add a debug view for the ledger", "feature"],
  ["Integrate with the bug tracker", "feature"],
  ["Add bug report template", "feature"],
  ["Write a bug report form for the app", "feature"],
  ["Bug report button in the help menu", "feature"],
  ["Add crash reporter", "feature"],
  ["Add crash reporting to the updater", "feature"],
  ["Build a fix-it wizard", "feature"],
  ["Fix the layout of the settings page to add dark mode", "feature"],
  ["Add dark mode", "feature"],
  ["Refactor the stream module", "feature"],
  ["Document the bug triage process", "feature"],
  ["Fixed bugs list in the changelog", "feature"],
  ["Show fixed bugs in the release notes", "feature"],
  ["Fix: Tooltip covers the play button", "fix"],
  ["fix(timeline): playhead drifts", "fix"],
  ["Prevent the crash on Windows paths", "feature"],
  ["Handle crash recovery in the editor", "feature"],
  ["Bugfix: audio desync after seek", "fix"],
  ["Fix regressions found in the v0.3 audit", "fix"],
  ["Fix all lint errors", "feature"],
  ["Debug: log the socket handshake", "feature"],
  ["Investigate why tests are slow", "feature"],
  ["Fix the bug that the parser drops the last line", "fix"],
  ["Fix the CSV export so commas in fields no longer break rows", "feature"],
  ["Make sure the release fixes the defect list", "feature"],
  ["Hotfix for the installer", "fix"],
  ["SPEC.md is a bug report. Fix the bug it describes, with a test, and commit your work.", "fix"],
  ["Fix the bug it describes", "fix"],
  ["Add regression tests for the parser", "feature"],
  ["Write a regression test suite", "feature"],
  ["Fix regression test flakiness", "feature"],
  ["Fix test for crash handler", "feature"],
  ["Fixing a typo bug", "fix"],
  ["Implement fix for issue #44", "feature"],
  ["Fix the bug report form layout", "feature"],
  ["Add a 'fix crash' button", "feature"],
  ["Crash dashboard: show crash counts per version", "feature"],
  // Round 2: the bug word only counts when it heads the fixed phrase, not when it modifies a noun.
  ["Fix the bug bounty page", "feature"],
  ["Fixing crash logs UI", "feature"],
  ["Fix regression testing CI job", "feature"],
  ["Fix crash dumps upload", "feature"],
  ["Fix bugs page styling", "feature"],
  ["Fix crash course docs link", "feature"],
  ["Fix the bug triage dashboard", "feature"],
  ["Fix bug labels in the sync", "feature"],
  ["Hotfix deployment docs", "feature"],
  ["Hotfix process doc", "feature"],
];

describe("the lane's wording test reads bug reports narrowly (#241)", () => {
  it("classifies the reviewer's 68 titles", () => {
    expect(TITLES).toHaveLength(68);
    const got = TITLES.map(([t]) => [t, laneFor({ wording: [t] })]);
    expect(got).toEqual(TITLES);
  });

  it("counts a bug report only as a heading, a prefix or 'is a bug report'", () => {
    for (const t of ["Bug report: export drops the last frame", "## Bug report\n\nExport drops frames", "Bug: wrong count", "> Bug: wrong count", "The attached file is a bug report.", "Hotfix: installer path", "Regression: seek", "Fixes #7", "Crash when saving"]) expect(isBugReport(t), t).toBe(true);
    for (const t of ["Add a bug report template", "Bug report button", "List fixed bugs", "Crash reporter", "Debug view", "Open the bug tracker"]) expect(isBugReport(t), t).toBe(false);
  });

  it("counts the bug word only as the head of the fixed phrase", () => {
    for (const t of ["fix crash", "Fix crashes.", "Fix the bug, then ship", "Fix the crash (seen on Windows)", "Fix the bug\nand more", "Fix the crash reporter crash", "Fix the crash caused by long names", "Fix the regression introduced in v0.3", "Fix the bug they reported", "Fix the bug this causes", "Bugfix for the seek", "Hotfix: installer path"]) expect(isBugReport(t), t).toBe(true);
    for (const t of ["Fix the crash-report uploader", "Fix crash reports page", "Hotfixes page in docs", "Bugfixes changelog page", "Bugfix release notes"]) expect(isBugReport(t), t).toBe(false);
  });

  it("takes any punctuation after the bug word as the end of the fixed phrase, but not a hyphen or apostrophe joined to it (round 3)", () => {
    const fixes = [
      'Fix the bug "export"',
      "Fix the crash “export fails”",
      "Fix the bug — export fails",
      "Fix the bug - export fails",
      "Fix the bug – export fails",
      "Fix the bug。",
      "Fix the bug， export",
      "Fix the bug： export",
      "Fix the crash…",
      "Fix the bug « export »",
      "Fix the crash ¿por qué?",
      "Fix the crash/hang on export",
    ];
    for (const t of fixes) expect(laneFor({ wording: [t] }), t).toBe("fix");
    for (const t of ["Fix the bug-tracker link", "Fix the crash‑report uploader", "Fix the bug's root cause", "Fix the crash’s log viewer"]) expect(laneFor({ wording: [t] }), t).toBe("feature");
  });

  it("takes an en dash, small or fullwidth hyphen, fullwidth apostrophe or undertie joined to the bug word as a compound (round 4)", () => {
    const compounds = [
      "Fix the bug\u2013tracker link",
      "Fix the crash\uFF07s log viewer",
      "Fix the crash\uFE63log viewer",
      "Fix the crash\uFF0Dlog viewer",
      "Fix the bug\u203Ftracker",
    ];
    for (const t of compounds) expect(laneFor({ wording: [t] }), t).toBe("feature");
    // Spaced, the en dash still ends the bug word.
    expect(laneFor({ wording: ["Fix the bug \u2013 export fails"] })).toBe("fix");
  });

  it("takes and, so, by, to, since, under, we, you and an issue number after the bug word as the head (round 3)", () => {
    const fixes = [
      "Fix the bug so export keeps rows",
      "Fix the bug and add a test",
      "Fix bugs and add dark mode",
      "Fix the regression since v0.4",
      "Fix the crash by clamping the index",
      "Fix the bug to unblock release",
      "Fix the bug under Windows",
      "Fix the crash we saw",
      "Fix the crash you reported",
      "Fix the bug #12",
      "Fix bug #12",
      "Fix it: the crash",
    ];
    for (const t of fixes) expect(laneFor({ wording: [t] }), t).toBe("fix");
    for (const t of ["Fix the bug bounty", "Fix bug report template", "Fix the crash screen", "Fix the regression suite", "Fix defect tracking", "Fix crash analytics for iOS", "Fix the bug 12"]) expect(laneFor({ wording: [t] }), t).toBe("feature");
  });

  it("reads bug labels, including kind:bug, bugfix, defect and crash", () => {
    for (const l of ["bug", "Bug", "type: bug", "type:bug", "type/bug", "type::bug", "kind::bug", "kind/bug", "kind:bug", "bugfix", "hotfix", "defect", "crash", "regression", "security"]) expect(hasBugLabel([l]), l).toBe(true);
    for (const l of ["enhancement", "debug", "bug-tracker", "crash-reporter"]) expect(hasBugLabel([l]), l).toBe(false);
    expect(laneFor({ lane: "feature", labels: ["bug"] })).toBe("feature");
  });
});
