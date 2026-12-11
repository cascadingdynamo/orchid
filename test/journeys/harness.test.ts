import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onCleanup, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { journeyEnv, startJourney } from "./driver.js";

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
    await j.expectScreen(/red line/, "the program's output");
    expect(j.row(0)).toBe("plain line");
    expect(j.colouredCells().map((c) => c.split(":")[0])).toEqual(Array(7).fill("1")); // "red line" less its space
    j.key("C-g");
    await j.expectScreen(/got "\\u0007"/, "the key reached the program");
    expect((await j.waitExit(10_000))?.exitCode).toBe(3);
    const name = await j.capture("done");
    expect(readFileSync(path.join(captures, `${name}.txt`), "utf8")).toMatch(/^# done · 40x8 · .*\nplain line\nred line\n/);
    expect(readFileSync(path.join(captures, `${name}.ansi`), "utf8")).toContain("\x1b[31m");
  }, budget(15_000, "starts one node process in a pseudo-terminal"));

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
