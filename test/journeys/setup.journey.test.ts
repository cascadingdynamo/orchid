import path from "node:path";
import { describe, expect, it } from "vitest";
import { EXIT_CONFIG } from "../../src/setup/setup-problem.js";
import { onCleanup, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { capturesRoot, journeyEnv, journeyProject, noUpdateCheck, SIZES, startJourney, WAIT } from "./driver.js";
import { expectedFailTitle, expectStillFailing } from "./expected-fail.js";

/**
 * A new project's first `orchid supervise --no-discord` (#534 "start a new project", J1's first
 * step): a git repository with no commits yet. At 80x24 and 120x40.
 *
 * What holds today (#489, #493): one plain sentence names the problem and what to run, never git's
 * own error, and supervise ends with the setup exit code, so nothing restarts it. What fails: it
 * ends before any window exists, so the owner can't fix it and continue in place (expected failure).
 */
describe.each(SIZES)("a first supervise with no commits yet, at $cols x $rows", (size) => {
  it(expectedFailTitle("setupExitBeforeWindow", "a setup problem shows in a window that stays open and offers Check again"), async () => {
    const dir = tempDir();
    const env = journeyEnv(dir);
    noUpdateCheck(env);
    const project = journeyProject(dir, env, { commits: false });
    const captures = path.join(capturesRoot(), `setup-no-commits-${size.cols}x${size.rows}`);
    const j = startJourney({ argv: ["supervise", "--no-discord"], cwd: project, env, ...size, captures, dir }, onCleanup);
    await j.expectScreen(/has no commits yet/, "the first-run problem in a plain sentence", { ms: WAIT.start, inTranscript: true });
    await j.capture("problem-shown");

    await expectStillFailing("setupExitBeforeWindow", captures, async () => (await j.until(/Check again/i, { ms: WAIT.answer, inTranscript: true })) && !j.done);

    const exit = await j.waitExit();
    await j.capture("after-exit");
    await j.captureTranscript();
    // What #493 fixed, and holds: the setup exit code, the command to run, no raw git error.
    expect(exit?.exitCode, j.transcript()).toBe(EXIT_CONFIG);
    expect(j.transcript()).toMatch(/git add -A/);
    expect(j.transcript()).not.toMatch(/fatal:|ambiguous argument|unknown revision/);
    expect(j.received(), "no orchestrator session started").toEqual([]);
  }, budget(60_000, "starts supervise from source on a project with no commits and waits for its exit"));
});
