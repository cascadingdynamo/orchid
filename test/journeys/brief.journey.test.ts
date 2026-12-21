import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onCleanup, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { bounded, capturesRoot, journeyEnv, noUpdateCheck, orchid, SIZES, startJourney, WAIT } from "./driver.js";

describe.each(SIZES)("a first brief at $cols x $rows (#491, #495)", size => {
  it("runs from an empty folder with no identity through the first plan and restart, ignoring piped input", async () => {
    const dir = tempDir();
    const cwd = path.join(dir, "demo");
    mkdirSync(cwd);
    const env = journeyEnv(dir);
    noUpdateCheck(env);
    for (const key of Object.keys(env)) if (/^(EMAIL$|GIT_(AUTHOR|COMMITTER|CONFIG)_)/.test(key)) delete env[key];
    env.GIT_CONFIG_NOSYSTEM = "1";
    const git = (...args: string[]) => bounded("git", args, { cwd, env });
    git("init", "-q", "-b", "main");
    git("config", "user.useConfigOnly", "true");
    const cli = (...args: string[]) => orchid(cwd, env, ...args);
    const init = cli("init");
    expect(init).toMatch(/git config user.name.*git config user.email.*git add -A/);
    expect(init).toMatch(/orchid plan brief <file>/);
    expect(init).not.toMatch(/fatal:|Author identity unknown/);
    git("config", "user.name", "Journey Owner");
    git("config", "user.email", "owner@example.invalid");
    const file = path.join(dir, "brief.md");
    writeFileSync(file, "Purpose: A greeting.\nRequirements: Print hello.\nOut of scope: Network.");
    const start = (label: string, argv: string[], pipedStdin?: string) => startJourney({
      argv, cwd, env, dir, ...size, pipedStdin, captures: path.join(capturesRoot(), `${label}-${size.cols}x${size.rows}`),
    }, onCleanup);
    const args = ["plan", "brief", file];
    const piped = start("brief-pipe", args, "yes\nyes\nyes\n");
    await piped.expectScreen(/own interactive terminal/, "a pipe cannot answer", { ms: WAIT.start, inTranscript: true });
    expect((await piped.waitExit())?.exitCode).toBe(1);
    const j = start("brief", args);
    for (const [draft, answer] of [["A greeting", "e"], ["Print hello", "y"], ["Network", "y"]] as const) {
      await j.expectScreen(new RegExp(draft + "[\\s\\S]*Use this answer"), "each proposal has an explicit prompt", { ms: WAIT.start, inTranscript: true });
      j.type(answer);
      j.key("Enter");
      if (answer === "e") {
        await j.expectScreen(/Your answer \(Enter to skip\)/, "the owner can replace the draft");
        j.type("Greet the reader.");
        j.key("Enter");
      }
    }
    expect((await j.waitExit())?.exitCode, j.transcript()).toBe(0);
    await j.captureTranscript();
    expect(j.transcript()).toContain("Answered #1, #2, #3");
    expect(cli("plan", "apply")).toContain("Applied your answer");
    expect(cli("purpose", "show")).toContain("Greet the reader. (from your answer");
    git("add", "-A");
    git("commit", "-qm", "chore: initial commit");
    const supervisor = start("after-brief", ["supervise", "--no-discord"]);
    await supervisor.expectScreen(/Fake orchestrator: ready/, "the orchestrator starts", { ms: WAIT.start, inTranscript: true });
    const [prompt] = supervisor.received("systemPrompt");
    expect(prompt).toContain("Print hello.");
    expect(prompt).toContain("Network.");
    expect((await supervisor.stop())?.exitCode).toBe(0);
    await supervisor.captureTranscript();
    expect(cli("question", "list")).toContain("No open questions");
  }, budget(60_000, "initializes git, runs six CLI commands including two interactive processes and starts and stops the keeper"));
});
