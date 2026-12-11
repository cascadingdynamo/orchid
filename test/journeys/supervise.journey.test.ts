import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onCleanup, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { afterEcho, capturesRoot, journeyEnv, journeyProject, noUpdateCheck, orchid, SIZES, startJourney, WAIT, type Journey } from "./driver.js";
import { expectedFailTitle, expectStillFailing } from "./expected-fail.js";
import { READY_TEXT } from "./fake-runner.js";

/**
 * `orchid supervise --no-discord` in a terminal, as an owner starts it (#544 slice 1, #534):
 * a project that is set up (a commit, a git identity, `orchid init`), the real keeper and daemon
 * child, and the fake orchestrator in place of the model. At 80x24 and 120x40.
 *
 * Today's baseline: it starts, shows the orchestrator's words and stops cleanly on Ctrl+C; what the
 * owner types or pipes in is dropped without a word (expected failures, test/journeys/expected-fail.ts).
 */

/** A set-up project and `orchid supervise --no-discord` started in a terminal of this size. */
function supervise(name: string, size: { cols: number; rows: number }, o: { pipedStdin?: string; script?: "quiet" | "busy" } = {}): { j: Journey; project: string; captures: string } {
  const dir = tempDir();
  const env = journeyEnv(dir);
  noUpdateCheck(env);
  const project = journeyProject(dir, env);
  orchid(project, env, "init");
  const captures = path.join(capturesRoot(), `${name}-${size.cols}x${size.rows}`);
  const j = startJourney({ argv: ["supervise", "--no-discord"], cwd: project, env, ...size, captures, dir, ...o }, onCleanup);
  return { j, project, captures };
}


/** The line the owner types, and the words an answer to it would use. */
const TYPED = "please add a README section";
const ANSWER = /received|queued|not sent|not taken|can't act|cannot act/i;

describe.each(SIZES)("supervise --no-discord at $cols x $rows", (size) => {
  it("starts, shows the orchestrator's first words, and stops cleanly on Ctrl+C", async () => {
    const { j, project } = supervise("start-stop", size);
    await j.expectScreen(new RegExp(READY_TEXT.replace(/\./g, "\\.")), "the orchestrator's first words show once supervise has started", { ms: WAIT.start, inTranscript: true });
    await j.capture("started");
    expect(j.transcript()).toMatch(/\[demo\] supervising /);
    expect(existsSync(path.join(project, ".orchid", "supervisor.json")), "the supervisor's lock while it runs").toBe(true);

    const exit = await j.stop();
    await j.capture("stopped");
    await j.captureTranscript();
    expect(exit, `supervise still running after Ctrl+C:\n${j.text()}`).toBeDefined();
    expect(exit!.exitCode).toBe(0);
    expect(j.transcript()).toMatch(/Stopping\.\.\./);
    expect(j.transcript().split("Stopping...").length - 1, "one stop, said once").toBe(1);
    expect(existsSync(path.join(project, ".orchid", "supervisor.json")), "the lock is gone after the stop").toBe(false);
    // The orchestrator was told only what Orchid sent it: its first message.
    expect(j.received()).toHaveLength(1);
  }, budget(60_000, "inits a project, starts supervise with its keeper and daemon child from source, stops it"));

  it(expectedFailTitle("droppedInput", "a line typed while Orchid runs gets an immediate acknowledgement"), async () => {
    // Typed while the orchestrator is working through its steps: busy is when an owner most wants an answer.
    const { j, captures } = supervise("typed-input", size, { script: "busy" });
    await j.expectScreen(/Fake orchestrator: step 1 of 5/, "supervise has started and the orchestrator is working", { ms: WAIT.start, inTranscript: true });
    await j.capture("working");
    const mark = j.mark();
    j.type(TYPED);
    j.key("Enter");
    await expectStillFailing("droppedInput", captures, async () => {
      // Any answer to the line counts: received, queued, refused with a reason. So does the
      // orchestrator receiving it. Today neither happens: the tty only echoes it. Only what is
      // printed after the echo of the line counts, so an earlier or unrelated line can't pass it.
      const acked = await j.until((x) => ANSWER.test(afterEcho(x.transcriptSince(mark), TYPED)), { ms: WAIT.answer });
      return acked || j.received().some((m) => m.includes(TYPED));
    });
    await j.capture("typed-no-answer");
    const exit = await j.stop();
    await j.captureTranscript();
    expect(exit?.exitCode, j.transcript()).toBe(0);
  }, budget(60_000, "inits a project, starts supervise, types a line and waits for an answer, stops it"));

  it(expectedFailTitle("pipedStdin", "lines piped into supervise are read and refused, one line each"), async () => {
    const { j, captures } = supervise("piped-stdin", size, { pipedStdin: "accept\n" });
    await j.expectScreen(/Fake orchestrator: ready/, "supervise has started with stdin a pipe", { ms: WAIT.start, inTranscript: true });
    await j.capture("started");
    await expectStillFailing("pipedStdin", captures, () => j.until(/not taken/i, { ms: WAIT.answer, inTranscript: true }));
    // The half that holds today: piped text acts as no one and reaches no agent.
    expect(j.received().some((m) => /\baccept\b/.test(m)), "the orchestrator got the piped text").toBe(false);
    await j.capture("piped-no-answer");
    const exit = await j.stop();
    await j.captureTranscript();
    expect(exit?.exitCode, j.transcript()).toBe(0);
  }, budget(60_000, "inits a project, starts supervise with piped stdin, waits for a refusal, stops it"));
});
