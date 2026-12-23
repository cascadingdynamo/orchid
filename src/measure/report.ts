import type { RunRecord } from "./run.js";
import type { TokenCounts } from "./transcript.js";

/**
 * The measurement report (#107): Markdown tables per task, one row per run and one median row per
 * arm. Numbers only. It never ranks the arms, names a winner or compares against a target: the
 * results are evidence for the owner's decisions (#103 rule 5), and the caveats block says what
 * each number can and cannot carry.
 */

export const CAVEATS = [
  "Few runs: one or two per task and arm. A gap between arms smaller than the spread within one arm says nothing.",
  "Tokens come from the Claude Code transcripts for every arm, subagents included. The subscription does not report usage per run, so tokens stand in for it.",
  "Interventions come from the ledger when the arm kept one (the owner's decisions: answers, owner commands, inbox card clicks, forced gates, pauses, resumes and settings), and otherwise from the messages typed after the first prompt.",
  "A decision counts once, however many ledger records it left: an answer typed in a terminal leaves two, a command confirmed on its Discord card three or more. Earlier reports gave the ledger records as interventions, so compare those with the Ledger records column.",
  "A crash is an orchestrator session that died while Orchid ran. Workers cut off by Orchid's own stop are planned stops, and an ending nothing explains is unknown. Earlier reports gave the three together as crashes, and left out workers whose session failed.",
  "Every arm is graded by the same hidden tests, copied into a copy of the finished tree only at grading. The owner skimmed them before the runs. A run whose transcripts name them may have read them.",
  "Wall time runs from the first to the last transcript line, so it includes time waiting for the owner and for usage limits; the limit wait is shown on its own where a ledger recorded it.",
  "Rework counts commits that change lines an earlier commit of the same run added (docs/guide/honesty.md); a run that never committed has none to count.",
  "Owner load counts what a run put in front of the owner. The recommendation take rate is context only: a taken recommendation never shows on its own that a question was unneeded, and fewer questions are no aim in themselves.",
  "These are numbers, not verdicts: reading them is the owner's call.",
];

const DASH = "–";

export function median(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

function int(n: number | null | undefined): string {
  if (n === null || n === undefined) return DASH;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function tokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return DASH;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return DASH;
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

const sum = (t: TokenCounts | undefined, k: keyof TokenCounts) => (t ? t[k] : 0);

/** A collected run whose ledger was counted before decisions were (#711): its interventions are records, its crashes every ending recorded as one. */
const oldCount = (r: RunRecord) => !!r.metrics?.ledger && !r.metrics.ledger.decisions;

const byKind = (kinds: Record<string, number>) => Object.entries(kinds).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(", ") || "0";

interface Row {
  label: string;
  run: RunRecord;
}

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

function ofTotal(failedOrPassed: number | null | undefined, total: number | null | undefined): string {
  return failedOrPassed === null || failedOrPassed === undefined || total === null || total === undefined ? DASH : `${failedOrPassed} of ${total}`;
}

/** An arm's median of each column over its collected runs. */
function medianRow(arm: string, runs: RunRecord[], cols: ((r: RunRecord) => number | null | undefined)[], fmt: ((n: number | null) => string)[], extra = 0): string[] {
  return [arm, "median", ...cols.map((c, i) => fmt[i]!(median(runs.map(c)))), ...Array<string>(extra).fill(DASH)];
}

function section(task: string, runs: RunRecord[]): string {
  const difficulty = runs[0]!.difficulty;
  const arms = [...new Set(runs.map((r) => r.arm))].sort();
  const out: string[] = [`## ${task} (${difficulty})`, ""];
  const collected = (arm: string) => runs.filter((r) => r.arm === arm && r.metrics);
  const rows: Row[] = arms.flatMap((arm) => runs.filter((r) => r.arm === arm).sort((a, b) => a.repeat - b.repeat).map((run) => ({ label: arm, run })));
  const pending = rows.filter((r) => !r.run.metrics).map((r) => `${r.label} ${r.run.repeat}`);

  // Outcomes.
  const hiddenTotal = (r: RunRecord) => {
    const h = r.metrics?.grade.hidden;
    return h && h.passed !== null && h.failed !== null ? h.passed + h.failed : null;
  };
  const regTotal = (r: RunRecord) => {
    const g = r.metrics?.grade.regression;
    return g && g.passed !== null && g.failed !== null ? g.passed + g.failed : null;
  };
  const outcomeCols: ((r: RunRecord) => number | null | undefined)[] = [
    (r) => r.metrics?.grade.hidden.passed,
    (r) => r.metrics?.grade.regression?.failed,
    (r) => r.metrics?.grade.rework?.rework,
    (r) => (oldCount(r) ? null : r.metrics?.interventions.count),
    (r) => r.metrics?.wallMs,
    (r) => r.metrics?.ledger?.limitWaitMs,
  ];
  const outcomeFmt = [int, int, int, int, duration, duration];
  out.push(
    "Outcomes",
    "",
    table(
      ["Arm", "Run", "Hidden tests passed", "Regression tests failed", "Rework commits", "Interventions", "Wall time", "Limit wait", "Hidden tests named in a transcript"],
      [
        ...rows.filter((r) => r.run.metrics).map(({ label, run }) => {
          const m = run.metrics!;
          return [
            label,
            String(run.repeat),
            ofTotal(m.grade.hidden.passed, hiddenTotal(run)),
            m.grade.regression ? ofTotal(m.grade.regression.failed, regTotal(run)) : DASH,
            m.grade.rework ? ofTotal(m.grade.rework.rework, m.grade.rework.total) : DASH,
            `${m.interventions.count} (${m.interventions.source}${oldCount(run) ? " records" : ""})`,
            duration(m.wallMs),
            m.ledger ? duration(m.ledger.limitWaitMs) : DASH,
            m.hiddenTestsSeen ? "yes" : "no",
          ];
        }),
        ...arms.filter((a) => collected(a).length).map((a) => medianRow(a, collected(a), outcomeCols, outcomeFmt, 1)),
      ],
    ),
    "",
  );
  const verified = arms.map((a) => `${a} ${collected(a).filter((r) => r.metrics!.grade.verified).length} of ${collected(a).length}`);
  out.push(`Runs whose hidden tests all passed: ${verified.join(", ")}.`, "");

  // Usage.
  const usageCols: ((r: RunRecord) => number | null | undefined)[] = [
    (r) => sumAll(r, "input"),
    (r) => sumAll(r, "output"),
    (r) => sumAll(r, "cacheWrite"),
    (r) => sumAll(r, "cacheRead"),
    (r) => (r.metrics ? sum(r.metrics.transcript.subagent, "output") : null),
  ];
  const usageFmt = [tokens, tokens, tokens, tokens, tokens];
  out.push(
    "Usage (tokens, all sessions and subagents)",
    "",
    table(
      ["Arm", "Run", "Input", "Output", "Cache write", "Cache read", "Subagent output"],
      [
        ...rows.filter((r) => r.run.metrics).map(({ label, run }) => [label, String(run.repeat), ...usageCols.map((c, i) => usageFmt[i]!(c(run) ?? null))]),
        ...arms.filter((a) => collected(a).length).map((a) => medianRow(a, collected(a), usageCols, usageFmt)),
      ],
    ),
    "",
  );

  // What the harness did, where a ledger recorded it.
  const ledgerRuns = rows.filter((r) => r.run.metrics?.ledger);
  if (ledgerRuns.length) {
    out.push(
      "Harness events (from the ledger)",
      "",
      table(
        ["Arm", "Run", "Compactions", "Resets", "Crashes", "Workers failed", "Planned stops", "Unknown endings", "Blind reviews", "Findings", "Flagged, then approved", "Regressions caught", "Recommendation taken"],
        ledgerRuns.map(({ label, run }) => {
          const l = run.metrics!.ledger!;
          return [label, String(run.repeat), int(l.compactions), int(l.resets), l.endings ? int(l.crashes) : `${l.crashes} (all endings)`, int(l.endings?.workersFailed), int(l.endings?.planned), int(l.endings?.unknown), int(l.blindReviews), int(l.blindFindings), int(l.flaggedApproved), int(l.regressions), ofTotal(l.recommendationTaken, l.questionsAnswered)];
        }),
      ),
      "",
      "Owner decisions (from the ledger)",
      "",
      table(
        ["Arm", "Run", "Decisions", "Questions answered", "Decisions by kind", "Answers changed later", "Ledger records", "Records by kind"],
        ledgerRuns.map(({ label, run }) => {
          const l = run.metrics!.ledger!;
          const records = Object.values(l.interventionKinds).reduce((a, b) => a + b, 0);
          return [label, String(run.repeat), l.decisions ? int(l.interventions) : DASH, int(l.questionsAnswered), l.decisions ? byKind(l.decisions.kinds) : DASH, int(l.decisions?.answersChanged), int(records), byKind(l.interventionKinds)];
        }),
      ),
      "",
    );
    const old = ledgerRuns.filter((r) => oldCount(r.run)).map((r) => `${r.label} ${r.run.repeat}`);
    if (old.length) out.push(`Collected before decisions were counted once: ${old.join(", ")}. Their interventions are ledger records, left out of the median, and their crashes are all endings recorded as one. Collect them again to compare.`, "");
  }
  const loadRuns = ledgerRuns.filter((r) => r.run.metrics!.ledger!.ownerLoad);
  if (loadRuns.length) {
    out.push(
      "Owner load (from the ledger)",
      "",
      table(
        ["Arm", "Run", "Questions by kind", "Refused repeats", "Inbox clicks", "Reminders", "Discord posts", "Pushes", "Median ask to answer", "Tasks held by a question", "Recommendation taken"],
        loadRuns.map(({ label, run }) => {
          const l = run.metrics!.ledger!;
          const o = l.ownerLoad!;
          const answer = o.medianAnswerMinutes === null ? DASH : `${Math.round(o.medianAnswerMinutes * 10) / 10} min`;
          return [label, String(run.repeat), byKind(o.questionsByKind), int(o.refusedRepeats), int(o.inboxClicks), int(o.reminders), int(o.posts), int(o.pushes), answer, int(o.tasksHeld), ofTotal(l.recommendationTaken, l.questionsAnswered)];
        }),
      ),
      "",
    );
  }
  if (pending.length) out.push(`Not collected yet: ${pending.join(", ")}.`, "");
  return out.join("\n");
}

function sumAll(r: RunRecord, k: keyof TokenCounts): number | null {
  if (!r.metrics) return null;
  return sum(r.metrics.transcript.main, k) + sum(r.metrics.transcript.subagent, k);
}

export function renderReport(runs: RunRecord[], options: { title?: string } = {}): string {
  const out = [`# ${options.title ?? "Orchid harness measurements"}`, "", "Caveats:", "", ...CAVEATS.map((c) => `- ${c}`), ""];
  if (!runs.length) return [...out, "No runs yet.", ""].join("\n");
  const tasks = [...new Set(runs.map((r) => r.task))].sort();
  for (const t of tasks) out.push(section(t, runs.filter((r) => r.task === t)));
  return out.join("\n");
}
