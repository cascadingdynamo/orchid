import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { capturesRoot } from "./driver.js";

/**
 * Today's terminal failures, from the read-only audit of 2026-12-10 (#544, #495, #534), each
 * re-checked against main when this harness was written and still reproducing there. A journey
 * encodes each as an expected failure: the check the fixed terminal must pass, run as written, and
 * the journey passes while that check still fails. The day a fix makes the check pass, the journey
 * fails and says so, so the entry is removed here and the check becomes an ordinary assertion.
 */
export const EXPECTED_FAIL = {
  droppedInput: {
    audit: "audit §0.1, O3/O5, A1",
    reason:
      "supervise never reads stdin: the keeper spawns its daemon child with stdio inherited (src/cli/app.ts, the keeper's spawn) and nothing in src reads process.stdin while it runs, so the tty echoes typed text between output lines and Enter does nothing, idle or busy. The text is never acknowledged, queued or delivered.",
    fixedBy: "#544 slice 4 (keeper owns the keyboard; every typed line gets an immediate line back)",
  },
  setupExitBeforeWindow: {
    audit: "design §1.7 (review M5); audit §1 #493 row",
    reason:
      "firstRunProblem throws a SetupProblem before the keeper starts (src/cli/app.ts, supervise's first-run check), so the owner gets one sentence and a shell prompt (exit 78) instead of a window that shows the problem, offers the fix and continues with Check again.",
    fixedBy: "#544 slice 7 (the Setup panel)",
  },
  pipedStdin: {
    audit: "audit §0.1 (nothing reads stdin); design §1.6 and §3.3 T5",
    reason:
      "with stdin a pipe and stdout the terminal (`printf 'accept\\n' | orchid supervise --no-discord`), nothing reads the piped lines, so they are dropped without a word. The design has them read and refused one line each (\"Not taken: this input doesn't come from a terminal...\"). The safety half already holds: the piped text acts as nothing and reaches no agent.",
    fixedBy: "#544 slices 4-5 (piped lines read and refused; authority none)",
  },
} as const;

export type KnownFailure = keyof typeof EXPECTED_FAIL;

/** The test title of an expected failure: what the fixed terminal does, marked, with the audit's reference. */
export function expectedFailTitle(id: KnownFailure, does: string): string {
  return `[expected-fail: ${EXPECTED_FAIL[id].audit}] ${does}`;
}

/**
 * Runs `check`, the assertion the fixed terminal must pass. While it fails, as the audit found,
 * the failure is recorded beside the captures and the journey goes on. When it passes, the journey
 * fails: the failure is fixed, and the expectation must become an ordinary assertion.
 */
export async function expectStillFailing(id: KnownFailure, captures: string, check: () => Promise<boolean>): Promise<void> {
  const fixed = await check();
  const known = EXPECTED_FAIL[id];
  mkdirSync(captures, { recursive: true });
  appendFileSync(path.join(capturesRoot(), "expected-fail.jsonl"), JSON.stringify({ id, journey: path.relative(capturesRoot(), captures), stillFails: !fixed, reason: known.reason }) + "\n");
  if (fixed) throw new Error(`Expected failure "${id}" (${known.audit}) no longer reproduces: the check passed. Remove it from test/journeys/expected-fail.ts and assert it as a passing check instead. It was: ${known.reason}`);
}
