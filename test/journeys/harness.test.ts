import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onCleanup, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { answersTyped, fitsTest, journeyEnv, startJourney, WAIT } from "./driver.js";
import { GUARD_SHARE } from "../time-budget.js";

/**
 * The journey harness itself (#544 slice 1), in `npm test` on every platform: the pseudo-terminal
 * and headless terminal load and read a screen, and the fakes reach the CLI only through the
 * harness's own entry (review L3), never through anything the real CLI reads.
 */
const ROOT = path.join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

function srcFiles(dir = path.join(ROOT, "src")): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? srcFiles(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
}

describe("the journey harness", () => {
  it("drives a program in a pseudo-terminal and reads its screen, colours and captures", async () => {
    const dir = tempDir();
    const captures = path.join(dir, "captures");
    const program = `process.stdout.write("plain line\\r\\n\\x1b[31mred line\\x1b[0m\\r\\n"); process.stdin.setRawMode?.(true); process.stdin.once("data", (d) => { process.stdout.write("got " + JSON.stringify(String(d)) + "\\r\\n"); process.exit(3); });`;
    const j = startJourney({ argv: [], cwd: dir, env: journeyEnv(dir), cols: 40, rows: 8, captures, dir, rawCommand: ["-e", program] }, onCleanup);
    await j.expectScreen(/red line/, "the program's output", { ms: 5_000 });
    expect(j.row(0)).toBe("plain line");
    expect(j.colouredCells().map((c) => c.split(":")[0])).toEqual(Array(7).fill("1")); // "red line" less its space
    j.key("C-g");
    await j.expectScreen(/got "\\u0007"/, "the key reached the program", { ms: 5_000 });
    expect((await j.waitExit(5_000))?.exitCode).toBe(3);
    const name = await j.capture("done");
    expect(readFileSync(path.join(captures, `${name}.txt`), "utf8")).toMatch(/^# done · 40x8 · .*\nplain line\nred line\n/);
    expect(readFileSync(path.join(captures, `${name}.ansi`), "utf8")).toContain("\x1b[31m");
  }, budget(15_000, "starts one node process in a pseudo-terminal"));

  it("no wait can outlive its test: a wait past the test's guard share throws at once, naming the fix", async () => {
    const test = { started: 1_000_000, timeout: 60_000 };
    expect(() => fitsTest(10_000, "a short wait", test, 1_000_000 + 30_000)).not.toThrow();
    expect(() => fitsTest(20_000, "a long wait", test, 1_000_000 + 30_000)).toThrow(/would end 5000 ms past 75% of its test's 60000 ms timeout/);
    // A journey's waits add up to less than the guard share of its 60 s budget.
    expect(WAIT.start + WAIT.answer + WAIT.stop).toBeLessThan(60_000 * GUARD_SHARE);
    // And the driver applies the check to every wait of a running journey: this test's own budget is 15 s.
    const dir = tempDir();
    const j = startJourney({ argv: [], cwd: dir, env: journeyEnv(dir), cols: 40, rows: 8, captures: path.join(dir, "c"), dir, rawCommand: ["-e", "setTimeout(() => {}, 5000)"] }, onCleanup);
    await expect(j.until(/never/, { ms: 60_000 })).rejects.toThrow(/would end .* past 75%/);
    await expect(j.waitExit(60_000)).rejects.toThrow(/would end .* past 75%/);
  }, budget(15_000, "starts one node process in a pseudo-terminal"));

  it("the dropped-input expected failure flips when a reply answers the typed line, in any shape", () => {
    // The journey's own words (supervise.journey.test.ts) and line.
    const typed = "please add a README section";
    const words = /received|queued|not sent|not taken|can't act|cannot act/i;
    // Today: the tty's bare echo, then unrelated output. Still failing.
    expect(answersTyped(`${typed}\n[demo] orchestrator: Fake orchestrator: step 2 of 5, reading the plan.`, typed, words)).toBe(false);
    // A fix whose reply quotes the line after its status word: fixed, with or without the echo.
    expect(answersTyped(`${typed}\nQueued: "${typed}"`, typed, words)).toBe(true);
    expect(answersTyped(`Queued: "${typed}"`, typed, words)).toBe(true);
    expect(answersTyped(`${typed}\nyou · received`, typed, words)).toBe(true);
    expect(answersTyped(`Not taken: this window can't act as you yet ("${typed}")`, typed, words)).toBe(true);
  });

  it("every child process the harness starts outside the pty has a bounded lifetime", () => {
    const driver = read("test/journeys/driver.ts");
    // One call to a synchronous child process, inside bounded(), with a timeout; no async spawn outside the pty.
    expect(driver.match(/\b(execFileSync|execSync|spawnSync)\(/g)).toEqual(["execFileSync("]);
    expect(driver).toMatch(/function bounded\([\s\S]*?execFileSync\([^)]*timeout,/);
    // The pty's own spawn is the journey (disposed after each test); the piped-stdin wrapper runs inside it.
    const outsidePty = driver.replace(/const PIPE_WRAPPER = `[\s\S]*?`;/, "");
    expect(outsidePty).not.toMatch(/(?<![.\w])(spawn|exec|execFile|fork)\(/);
  });

  it("the fake model and the swapped child reach the CLI only through the harness's own entry", () => {
    // The real CLI's entry sets none of them.
    const main = read("src/cli/main.ts");
    for (const name of ["spawnChild", "sessionRunner", "claudeCli"]) expect(main, name).not.toContain(name);
    // In src, only supervise reads them, from its deps: no environment variable or flag reaches them.
    for (const file of srcFiles()) {
      const text = readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      for (const name of ["sessionRunner", "claudeCli"]) if (text.includes(name)) expect(rel, name).toBe("src/cli/app.ts");
    }
    const app = read("src/cli/app.ts");
    expect(app.match(/deps\.(spawnChild|sessionRunner|claudeCli)\b/g)?.sort()).toEqual(["deps.claudeCli", "deps.sessionRunner", "deps.spawnChild", "deps.spawnChild"]);
    expect(app).not.toMatch(/env\.[A-Z_]*(FAKE|JOURNEY)/);
    // The harness sets each in one place: the keeper's entry swaps the child, the child the model.
    expect(read("test/journeys/entry.ts")).toMatch(/spawnChild:/);
    expect(read("test/journeys/child.ts")).toMatch(/sessionRunner:[\s\S]*claudeCli:/);
  });

  it("the harness runs the CLI as src/cli/main.ts does", () => {
    const main = read("src/cli/main.ts");
    const copy = read("test/journeys/cli-main.ts");
    for (const step of ["runsDaemon(argv)", "keepRunningOnClosedPipe(", "endOnClosedPipe(", "sendsToDaemon(argv, deps.env)", "runThroughDaemon(argv, deps)", "processVerdict(sup)", "process.exitCode = code", "setTimeout(() => process.exit(code), 1000).unref()"]) {
      expect(main, step).toContain(step);
      expect(copy, step).toContain(step);
    }
    expect(existsSync(path.join(ROOT, "test", "journeys", "child.ts"))).toBe(true);
  });
});
