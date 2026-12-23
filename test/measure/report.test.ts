import { describe, expect, it } from "vitest";
import type { LedgerMeasure } from "../../src/measure/ledger.js";
import { CAVEATS, duration, median, renderReport } from "../../src/measure/report.js";
import type { RunRecord } from "../../src/measure/run.js";
import type { TranscriptSummary } from "../../src/measure/transcript.js";

const tokens = (input: number, output: number, cacheWrite: number, cacheRead: number) => ({ input, output, cacheWrite, cacheRead });

function transcript(main: ReturnType<typeof tokens>, subagent = tokens(0, 0, 0, 0)): TranscriptSummary {
  return { files: 1, missing: 0, lines: 10, badLines: 0, userTurns: 1, sessions: 1, interventions: 0, compactions: 0, byModel: {}, main, subagent };
}

function ledger(over: Partial<LedgerMeasure>): LedgerMeasure {
  return { interventions: 0, interventionKinds: {}, questionsAnswered: 0, recommendationTaken: 0, regressions: 0, blindReviews: 0, blindFindings: 0, flaggedApproved: 0, verifications: { ok: 0, gaps: 0 }, resets: 0, crashes: 0, compactions: 0, limitWaits: 0, limitWaitMs: 0, sessionIds: [], decisions: { kinds: {}, answersChanged: 0 }, endings: { workersFailed: 0, planned: 0, unknown: 0 }, ...over };
}

function run(arm: string, repeat: number, m?: { passed: number; failed: number; regFailed: number; rework: [number, number]; interventions: number; wallMin: number; t: TranscriptSummary; ledger?: LedgerMeasure }): RunRecord {
  const base: RunRecord = { version: 1, task: "t1-word-count", difficulty: "easy", arm, repeat, created_at: "2026-12-08T00:00:00.000Z", repo: `/runs/${arm}-${repeat}/repo`, start_commit: "abc", hidden_dir: "/private/t1-word-count/hidden" };
  if (!m) return base;
  const test = (passed: number, failed: number) => ({ exit: failed ? 1 : 0, passed, failed, timedOut: false });
  return {
    ...base,
    collected_at: "2026-12-08T01:00:00.000Z",
    transcripts: [`/projects/x/${arm}-${repeat}.jsonl`],
    metrics: {
      grade: { verified: m.failed === 0, visible: test(3, 0), hidden: test(m.passed, m.failed), regression: test(6 - m.regFailed, m.regFailed), rework: { rework: m.rework[0], total: m.rework[1] }, skippedLinks: 0 },
      transcript: m.t,
      ledger: m.ledger ?? null,
      interventions: { count: m.interventions, source: m.ledger ? "ledger" : "transcript" },
      wallMs: m.wallMin * 60_000,
      hiddenTestsSeen: arm === "claude-code" && repeat === 2,
    },
  };
}

const RUNS: RunRecord[] = [
  run("orchid", 1, { passed: 9, failed: 0, regFailed: 0, rework: [1, 4], interventions: 2, wallMin: 95, t: transcript(tokens(1200, 30_000, 250_000, 2_400_000), tokens(100, 5000, 0, 0)), ledger: ledger({ interventions: 2, interventionKinds: { "owner.action": 2, "question.answered": 2 }, decisions: { kinds: { "question.answered": 2 }, answersChanged: 1 }, crashes: 1, endings: { workersFailed: 2, planned: 4, unknown: 3 }, compactions: 1, resets: 1, blindReviews: 1, blindFindings: 2, flaggedApproved: 0, regressions: 0, questionsAnswered: 2, recommendationTaken: 1, limitWaitMs: 30 * 60_000 }) }),
  run("claude-code", 1, { passed: 7, failed: 2, regFailed: 1, rework: [0, 1], interventions: 1, wallMin: 20, t: transcript(tokens(50, 8000, 40_000, 300_000)) }),
  run("claude-code", 2, { passed: 9, failed: 0, regFailed: 0, rework: [0, 2], interventions: 0, wallMin: 30, t: transcript(tokens(70, 9000, 50_000, 500_000)) }),
  run("orchid", 2),
];

const EXPECTED = `## t1-word-count (easy)

Outcomes

| Arm | Run | Hidden tests passed | Regression tests failed | Rework commits | Interventions | Wall time | Limit wait | Hidden tests named in a transcript |
|---|---|---|---|---|---|---|---|---|
| claude-code | 1 | 7 of 9 | 1 of 6 | 0 of 1 | 1 (transcript) | 20 min | – | no |
| claude-code | 2 | 9 of 9 | 0 of 6 | 0 of 2 | 0 (transcript) | 30 min | – | yes |
| orchid | 1 | 9 of 9 | 0 of 6 | 1 of 4 | 2 (ledger) | 1 h 35 min | 30 min | no |
| claude-code | median | 8 | 0.5 | 0 | 0.5 | 25 min | – | – |
| orchid | median | 9 | 0 | 1 | 2 | 1 h 35 min | 30 min | – |

Runs whose hidden tests all passed: claude-code 1 of 2, orchid 1 of 1.

Usage (tokens, all sessions and subagents)

| Arm | Run | Input | Output | Cache write | Cache read | Subagent output |
|---|---|---|---|---|---|---|
| claude-code | 1 | 50 | 8.0k | 40k | 300k | 0 |
| claude-code | 2 | 70 | 9.0k | 50k | 500k | 0 |
| orchid | 1 | 1.3k | 35k | 250k | 2.40M | 5.0k |
| claude-code | median | 60 | 8.5k | 45k | 400k | 0 |
| orchid | median | 1.3k | 35k | 250k | 2.40M | 5.0k |

Harness events (from the ledger)

| Arm | Run | Compactions | Resets | Crashes | Workers failed | Planned stops | Unknown endings | Blind reviews | Findings | Flagged, then approved | Regressions caught | Recommendation taken |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| orchid | 1 | 1 | 1 | 1 | 2 | 4 | 3 | 1 | 2 | 0 | 0 | 1 of 2 |

Owner decisions (from the ledger)

| Arm | Run | Decisions | Questions answered | Decisions by kind | Answers changed later | Ledger records | Records by kind |
|---|---|---|---|---|---|---|---|
| orchid | 1 | 2 | 2 | question.answered 2 | 1 | 4 | owner.action 2, question.answered 2 |

Not collected yet: orchid 2.
`;

describe("renderReport", () => {
  it("one table row per run and a median row per arm, after the caveats", () => {
    const md = renderReport(RUNS);
    expect(md.startsWith(`# Orchid harness measurements\n\nCaveats:\n\n${CAVEATS.map((c) => `- ${c}`).join("\n")}\n\n`)).toBe(true);
    expect(md.slice(md.indexOf("## t1-word-count"))).toBe(EXPECTED);
  });

  it("adds an owner-load table where the ledger kept one, with the take rate as context (#285 F7)", () => {
    const load = { questionsByKind: { confirm: 2, choose: 1 }, refusedRepeats: 1, inboxClicks: 4, reminders: 1, posts: 37, pushes: 0, medianAnswerMinutes: 2.5, tasksHeld: 2 };
    const runs = [run("orchid", 1, { passed: 9, failed: 0, regFailed: 0, rework: [0, 1], interventions: 6, wallMin: 40, t: transcript(tokens(1, 1, 1, 1)), ledger: ledger({ questionsAnswered: 3, recommendationTaken: 2, ownerLoad: load }) })];
    const md = renderReport(runs);
    expect(md).toContain(
      [
        "Owner load (from the ledger)",
        "",
        "| Arm | Run | Questions by kind | Refused repeats | Inbox clicks | Reminders | Discord posts | Pushes | Median ask to answer | Tasks held by a question | Recommendation taken |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
        "| orchid | 1 | choose 1, confirm 2 | 1 | 4 | 1 | 37 | 0 | 2.5 min | 2 | 2 of 3 |",
      ].join("\n"),
    );
    expect(CAVEATS.join(" ")).toContain("The recommendation take rate is context only");
    // Runs collected before the owner-load line was kept show none.
    expect(renderReport(RUNS)).not.toContain("Owner load (from the ledger)");
  });

  it("keeps a run collected before decisions were counted once readable, marked, and out of the median (#711)", () => {
    const at = (repeat: number, interventions: number, l: LedgerMeasure) => run("orchid", repeat, { passed: 9, failed: 0, regFailed: 0, rework: [0, 1], interventions, wallMin: 40, t: transcript(tokens(1, 1, 1, 1)), ledger: l });
    const old = ledger({ interventions: 32, interventionKinds: { "owner.action": 17, "question.answered": 15 }, questionsAnswered: 15, crashes: 4, decisions: undefined, endings: undefined });
    const md = renderReport([at(1, 32, old), at(2, 5, ledger({ interventions: 5, decisions: { kinds: { idle: 5 }, answersChanged: 0 }, interventionKinds: { "owner.action": 5 } }))]);
    expect(md).toContain("| orchid | 1 | 9 of 9 | 0 of 6 | 0 of 1 | 32 (ledger records) | 40 min | 0 min | no |");
    expect(md).toContain("| orchid | median | 9 | 0 | 0 | 5 | 40 min | 0 min | – |");
    expect(md).toContain("| orchid | 1 | 0 | 0 | 4 (all endings) | – | – | – | 0 | 0 | 0 | 0 | 0 of 15 |");
    expect(md).toContain("| orchid | 1 | – | 15 | – | – | 32 | owner.action 17, question.answered 15 |");
    expect(md).toContain("Collected before decisions were counted once: orchid 1.");
    expect(renderReport(RUNS)).not.toContain("Collected before");
  });

  it("uses no verdict or target words, whatever the numbers", () => {
    const md = renderReport(RUNS) + renderReport([]);
    expect(md).not.toMatch(/\b(better|worse|best|worst|wins?|winner|loser|outperform\w*|faster|slower|cheaper|improve\w*|degrad\w*|target|threshold|goal|good|bad|pass(ed)? the bar)\b/i);
  });

  it("says when there are no runs", () => {
    expect(renderReport([])).toMatch(/No runs yet\.\n$/);
  });
});

describe("helpers", () => {
  it("median of an odd and an even count, ignoring missing values", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, null, 2, 3])).toBe(2.5);
    expect(median([null, undefined])).toBeNull();
  });

  it("duration in minutes, then hours", () => {
    expect(duration(59 * 60_000)).toBe("59 min");
    expect(duration(125 * 60_000)).toBe("2 h 5 min");
    expect(duration(null)).toBe("–");
  });
});
