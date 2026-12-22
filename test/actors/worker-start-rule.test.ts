import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enterIdle, ROADMAP_DONE, workerStartHeld, workerStartRefusal } from "../../src/actors/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { spawnProblem } from "../../src/supervisor/spawn.js";
import { recordReproduction } from "../../src/streams/verify.js";
import { tempRepo, testProject } from "../helpers.js";

/** Every .ts file under src/, relative to the repo, with its text. */
function sources(dir = "src"): { file: string; text: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return full.endsWith(".ts") ? [{ file: full.split(path.sep).join("/"), text: readFileSync(full, "utf8") }] : [];
  });
}

// One rule written in several places (#317, class 5): whether Idle lets a worker start is decided
// by workerStartHeld alone (src/actors/idle.ts), and every place a worker starts asks it.
describe("Idle's worker-start rule has one owner (#170, #317)", () => {
  const all = sources();
  const IDLE = "src/actors/idle.ts";

  it("no file but idle.ts works out whether a worker serves fix work, or writes the worker refusal", () => {
    for (const { file, text } of all) {
      if (file === IDLE) continue;
      expect(text, file).not.toMatch(/\bworkerIsFixWork\b/);
      expect(text, file).not.toMatch(/idleRefusal\(\s*["'`]starting a worker/);
    }
  });

  it("the files where workers start decide Idle only through workerStartHeld or workerStartRefusal", () => {
    const starts = ["src/supervisor/spawn.ts", "src/supervisor/workers.ts", "src/supervisor/supervisor.ts", "src/hooks/handlers.ts"];
    for (const file of starts) {
      const text = all.find((s) => s.file === file)!.text;
      expect(text, file).not.toMatch(/\b(idleHolds|isFixWork|fixesAllowed|idleRefusal)\(/);
    }
    const callers = all.filter((s) => s.file !== IDLE && /\bworkerStart(Held|Refusal)\(/.test(s.text)).map((s) => s.file).sort();
    // task-review.ts starts none: it asks whether the reviewer a merge waits for could start, for what the owner is told (#710).
    expect(callers).toEqual(["src/cli/app.ts", "src/hooks/handlers.ts", "src/streams/task-review.ts", "src/supervisor/spawn.ts", "src/supervisor/supervisor.ts"]);
  });

  it("every caller passes the checking fact Orchid set, never an agent's --kind (#433)", () => {
    for (const { file, text } of all) {
      if (file === IDLE) continue;
      for (const m of text.matchAll(/\bworkerStart(?:Held|Refusal)\(([^;]*)\)/g)) {
        const args = m[1]!;
        // checking reads the binding `agent register --reproduce/--verify/--review` wrote; app.ts's
        // are that command's own options, before the row exists, and what the ledger says landed.
        expect(args, `${file}: ${m[0]}`).toMatch(file === "src/cli/app.ts" ? /,\s*landedWork \? "landed" : checker\s*\)?$/ : /\bchecking\(/);
        expect(args, `${file}: ${m[0]}`).not.toMatch(/\.kind\b|"reviewer"/);
      }
    }
    expect(all.find((s) => s.file === "src/cli/app.ts")!.text).toContain("const checker = !!(opts.verify ?? opts.reproduce);");
    expect(all.find((s) => s.file === "src/cli/app.ts")!.text).toContain('const landedWork = opts.review ? blindReview(p.ledger, opts.review)?.status === "pending" : !!verifies && workState(p.ledger, verifies) === "landed";');
  });

  it("spawnProblem, the gate of orchid agent start and the hook, refuses exactly when the rule holds", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n");
    const project = testProject(repo);
    const { ledger } = project;
    ledger.addTask({ id: "F1", title: "Dark mode", status: "ready" });
    ledger.addTask({ id: "BUG-1", title: "Crash", lane: "fix", status: "ready" });
    // Maintenance lets through reproduced bugs only (#415).
    recordReproduction(ledger, ledger.getTask("BUG-1")!, { command: "npm test", output: "the crash", actor: "verifier" }, { id: "owner", kind: "owner" });
    ledger.registerAgent({ id: "wf", role: "worker", task_id: "F1" });
    ledger.registerAgent({ id: "wb", role: "worker", task_id: "BUG-1" });
    const ctx = { project, config: DEFAULT_CONFIG };

    enterIdle(ledger, ROADMAP_DONE);
    expect(workerStartHeld(ledger, "F1", false)).toBe(true);
    expect(workerStartHeld(ledger, "BUG-1", false)).toBe(false);
    expect(spawnProblem(ctx, "wf", "test")).toBe(workerStartRefusal(ledger, "F1", DEFAULT_CONFIG, false));
    expect(spawnProblem(ctx, "wb", "test")).toBeUndefined();
  });

  it("in the owner's Idle no worker starts, fix work included", () => {
    const repo = tempRepo();
    const project = testProject(repo);
    const { ledger } = project;
    ledger.addTask({ id: "BUG-1", title: "Crash", lane: "fix", status: "ready" });
    ledger.registerAgent({ id: "wb", role: "worker", task_id: "BUG-1" });
    enterIdle(ledger, "owner");
    expect(workerStartHeld(ledger, "BUG-1", false)).toBe(true);
    expect(spawnProblem({ project, config: DEFAULT_CONFIG }, "wb", "test")).toMatch(/^Refused: Orchid is idle, so starting a worker waits/);
  });
});
