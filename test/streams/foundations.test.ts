import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, loadConfig } from "../../src/config.js";
import type { Ledger, Task } from "../../src/ledger/ledger.js";
import { setTaskKind } from "../../src/ledger/spec.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { noteFoundationChange } from "../../src/streams/foundations.js";
import { nextWork, sameFileStream, streamNotesPath } from "../../src/streams/next.js";
import { git, tempRepo, testLedger, testProject, testEnv } from "../helpers.js";

/**
 * #339 P7 and P9: shared foundations are declared in the doc map and announced to the concurrent
 * work they reach when a change to them goes ready; tiers don't mix in a stream.
 */

const MAP = {
  areas: [
    { name: "foundations", code: ["src/text/lines.ts"], docs: ["docs/a.md"], foundation: true, hits: [{ path: "src/app/", why: "the app reads text through it" }] },
    { name: "web", code: ["web/**"], docs: ["docs/a.md"] },
  ],
};

function repo(): string {
  const r = tempRepo();
  for (const f of ["src/text/lines.ts", "src/app/a.ts", "web/x.ts", "docs/a.md", "other/z.ts"]) {
    mkdirSync(path.dirname(path.join(r, f)), { recursive: true });
    writeFileSync(path.join(r, f), "x\n");
  }
  writeFileSync(path.join(r, "docs", "doc-map.json"), JSON.stringify(MAP));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "base");
  return r;
}

/** A stream on its own branch, with `changed` committed there (changedAgainstBase reads them). */
function streamWithChanges(r: string, ledger: Ledger, id: string, changed: string[]): void {
  git(r, "checkout", "-q", "-b", id);
  for (const f of changed) writeFileSync(path.join(r, f), `${id}\n`);
  git(r, "commit", "-q", "-am", id);
  git(r, "checkout", "-q", "-");
  ledger.addStream({ id, branch: id });
}

/** A task whose plan's Files name `files`. */
function taskWithPlan(r: string, ledger: Ledger, id: string, files: string[], stream?: string): void {
  const plan = path.join(r, ".orchid", "plans", `${id}.md`);
  mkdirSync(path.dirname(plan), { recursive: true });
  writeFileSync(plan, `# ${id}\n\n## Scope\nWork.\n\n## Done when\n- the shared module works for both callers\n\n## Risk\nlow.\n\n## Test plan\ntrue\n\n## Files\n${files.map((f) => `- ${f}`).join("\n")}\n`);
  ledger.addTask({ id, title: `Change ${files.join(", ")}`, status: "planned", plan_path: plan, ...(stream ? { stream_id: stream } : {}) });
}

/** A repo where gates are off, so `task ready` moves on the plan alone. */
function cliRepo(): string {
  const r = repo();
  writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ enforcement: "off" }));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "config");
  return r;
}

async function cli(r: string, argv: string[]) {
  const err: string[] = [];
  const code = await runCli(argv, { cwd: r, env: testEnv(), out: () => {}, err: (t) => err.push(t), stdin: async () => "" });
  return { code, err: err.join("\n") };
}

const notes = (r: string, stream: string) => {
  const f = streamNotesPath(path.join(r, ".orchid"), stream);
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};

describe("a change to a shared foundation is announced to the work it reaches when it goes ready (#339 P7)", () => {
  it("notes each open stream whose plan Files or changed files reach the foundation area, naming it", () => {
    const r = repo();
    const ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    const o = { ledger, root: r, config: DEFAULT_CONFIG, orchidDir: path.join(r, ".orchid") };
    // Reached by its branch's changes to the foundation.
    streamWithChanges(r, ledger, "app", ["src/text/lines.ts"]);
    // Not reached: what the area hits is not its code; only work on the foundation itself hears (#452 review: notes stay rare).
    streamWithChanges(r, ledger, "reader", ["src/app/a.ts"]);
    // Reached by its plan's Files: the foundation itself.
    ledger.addStream({ id: "liney" });
    taskWithPlan(r, ledger, "L1", ["src/text/lines.ts"], "liney");
    // Not reached: works elsewhere.
    streamWithChanges(r, ledger, "elsewhere", ["other/z.ts"]);
    // Reached, but no longer open work.
    ledger.addStream({ id: "gone", status: "merged" });
    taskWithPlan(r, ledger, "G1", ["src/app/a.ts"], "gone");

    taskWithPlan(r, ledger, "F1", ["src/text/lines.ts"]);
    expect(noteFoundationChange(o, ledger.getTask("F1")!).sort()).toEqual(["app", "liney"]);
    for (const s of ["app", "liney"]) expect(notes(r, s)).toMatch(/F1 \(Change src\/text\/lines\.ts\) is ready and changes the shared foundation "foundations" \(src\/text\/lines\.ts\)/);
    expect(notes(r, "elsewhere")).toBe("");
    expect(notes(r, "reader")).toBe("");
    expect(notes(r, "gone")).toBe("");
    expect(ledger.listEvents({ kind: "foundation.noted" }).at(-1)?.payload).toMatchObject({ task: "F1", streams: ["app", "liney"] });

    // Work outside a foundation area, of a normal kind, announces nothing, even to work in its area.
    ledger.addStream({ id: "webby" });
    taskWithPlan(r, ledger, "W2", ["web/x.ts"], "webby");
    taskWithPlan(r, ledger, "W1", ["web/x.ts"]);
    expect(noteFoundationChange(o, ledger.getTask("W1")!)).toEqual([]);

    // A foundation task announces itself to the work in the areas its plan touches, and never to its own stream.
    ledger.addStream({ id: "home" });
    taskWithPlan(r, ledger, "N1", ["web/new.ts"], "home");
    setTaskKind(ledger, "N1", "foundation");
    expect(noteFoundationChange(o, ledger.getTask("N1")!)).toEqual(["webby"]);
    expect(notes(r, "webby")).toMatch(/N1 \(Change web\/new\.ts\) is ready and changes the shared foundation "web" \(web\/new\.ts\)/);
    ledger.close();
  });

  it("orchid task ready writes the note", async () => {
    const r = cliRepo();
    let ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    streamWithChanges(r, ledger, "app", ["src/text/lines.ts"]);
    taskWithPlan(r, ledger, "F1", ["src/text/lines.ts"]);
    ledger.close();
    const code = await runCli(["task", "ready", "F1"], { cwd: r, env: testEnv(), out: () => {}, err: () => {}, stdin: async () => "" });
    expect(code).toBe(0);
    expect(notes(r, "app")).toContain("F1 (Change src/text/lines.ts) is ready and changes the shared foundation");
    ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    expect(ledger.getTask("F1")!.status).toBe("ready");
    ledger.updateTask("F1", { status: "blocked" });
    ledger.close();
    // Back from blocked is not a new change: no second note.
    expect(await runCli(["task", "ready", "F1"], { cwd: r, env: testEnv(), out: () => {}, err: () => {}, stdin: async () => "" })).toBe(0);
    expect(notes(r, "app").match(/Foundation change: F1/g)).toHaveLength(1);
  });

  it("orchid task add --status ready writes the note", async () => {
    const r = cliRepo();
    const ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    streamWithChanges(r, ledger, "app", ["src/text/lines.ts"]);
    ledger.close();
    const plan = path.join(r, ".orchid", "plans", "F2.md");
    mkdirSync(path.dirname(plan), { recursive: true });
    writeFileSync(plan, "# F2\n\n## Scope\nWork.\n\n## Done when\n- the shared module works for both callers\n\n## Risk\nlow.\n\n## Test plan\ntrue\n\n## Files\n- src/text/lines.ts\n");
    expect(await cli(r, ["task", "add", "F2", "Split lines", "--status", "ready"])).toMatchObject({ code: 0 });
    expect(notes(r, "app")).toContain("F2 (Split lines) is ready and changes the shared foundation");
  });

  it("a note that can't be written never fails the move: one line says so", async () => {
    const r = cliRepo();
    let ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    streamWithChanges(r, ledger, "app", ["src/text/lines.ts"]);
    taskWithPlan(r, ledger, "F1", ["src/text/lines.ts"]);
    ledger.close();
    // NOTES.md is a folder: appending to it fails (EISDIR).
    mkdirSync(streamNotesPath(path.join(r, ".orchid"), "app"), { recursive: true });
    const ready = await cli(r, ["task", "ready", "F1"]);
    expect(ready.code).toBe(0);
    expect(ready.err.split("\n").filter((l) => /foundation/i.test(l))).toHaveLength(1);
    ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    expect(ledger.getTask("F1")!.status).toBe("ready");
    ledger.close();
    const plan = path.join(r, ".orchid", "plans", "F2.md");
    mkdirSync(path.dirname(plan), { recursive: true });
    writeFileSync(plan, "# F2\n\n## Scope\nWork.\n\n## Done when\n- the shared module works for both callers\n\n## Risk\nlow.\n\n## Test plan\ntrue\n\n## Files\n- src/text/lines.ts\n");
    expect(await cli(r, ["task", "add", "F2", "Split lines", "--status", "ready"])).toMatchObject({ code: 0 });
  });

  it("Orchid's own map marks the measured shared foundations", () => {
    const own = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "..", "docs", "doc-map.json"), "utf8")) as { areas: { name: string; code: string[]; foundation?: boolean }[] };
    const foundations = own.areas.filter((a) => a.foundation);
    expect(foundations.flatMap((a) => a.code).sort()).toEqual(["src/config.ts", "src/ledger/ledger.ts", "src/text/lines.ts"]);
  });
});

describe("the planning prompt lands foundations first and batches by tier (#339 P7, P9)", () => {
  it("says a new shared foundation lands alone first, and tiers don't mix in a batch", () => {
    const r = tempRepo();
    const text = buildOrchestratorPrompt(testProject(r), loadConfig(r), { discord: true });
    expect(text).toContain("When a batch needs a new shared foundation, it lands as its own small PR first: add it with `--kind foundation` and make the batch's tasks `--depends` on it.");
    expect(text).toContain("Batch by tier: high-risk work shares a stream only with high-risk work of the same bug class (#317), and low-risk work goes in a stream of its own.");
  });
});

describe("an idle stream adopts work by area only within its tier (#339 P9)", () => {
  it("a stream holding high-risk work adopts nothing by area; an empty stream does", () => {
    const r = repo();
    const ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    const config = { ...DEFAULT_CONFIG, lanes: {} };
    // Holds unfinished high-risk work that can't run yet (its dependency is not done).
    ledger.addStream({ id: "secure", owned_paths: ["web/**"] });
    ledger.addTask({ id: "D1", title: "dep", status: "planned" });
    ledger.addTask({ id: "H1", title: "high", status: "ready", stream_id: "secure", depends_on: ["D1"] });
    ledger.updateTask("H1", { risk: "high" });
    // Holds finished high-risk work, waiting to land.
    ledger.addStream({ id: "landing", owned_paths: ["web/**"] });
    ledger.addTask({ id: "H2", title: "high done", status: "done", stream_id: "landing" });
    ledger.updateTask("H2", { risk: "high" });
    // A low-risk ready task in their area.
    taskWithPlan(r, ledger, "LOW", ["web/x.ts"]);
    ledger.updateTask("LOW", { status: "ready", risk: "low" });
    const next = nextWork(ledger, config, path.join(r, ".orchid"), r);
    expect(next.action === "continue" && next.adopt).toBeFalsy();
    // The control: an empty stream in the same area takes it.
    ledger.addStream({ id: "fresh", owned_paths: ["web/**"] });
    const fresh = nextWork(ledger, config, path.join(r, ".orchid"), r);
    expect(fresh).toMatchObject({ action: "continue", adopt: true, task: { id: "LOW" } });
    expect(fresh.action === "continue" && fresh.stream.id).toBe("fresh");
    ledger.close();
  });
});

describe("fixes to the same file share one stream; fixes to different files open their own (#638)", () => {
  it("two fixes promoted for the same file land in one stream, beside two for different files landing in two", async () => {
    const r = cliRepo();
    const ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    // The first fix runs in its own stream, an editor at work.
    taskWithPlan(r, ledger, "F1", ["web/x.ts"], "fix-x");
    ledger.addStream({ id: "fix-x", lane: "fix" });
    ledger.updateTask("F1", { status: "running", lane: "fix" });
    ledger.registerAgent({ role: "worker", id: "w1", task_id: "F1", status: "running", stream_id: "fix-x" });
    // A second fix to the same file, and one to another file.
    taskWithPlan(r, ledger, "F2", ["web/x.ts"]);
    taskWithPlan(r, ledger, "F3", ["other/z.ts"]);
    ledger.updateTask("F2", { status: "ready", lane: "fix" });
    ledger.updateTask("F3", { status: "ready", lane: "fix" });
    const out: string[] = [];
    const next = () => runCli(["next"], { cwd: r, env: testEnv(), out: (t) => out.push(t), err: () => {} });
    expect(await next()).toBe(0);
    expect(ledger.getTask("F2")!.stream_id).toBe("fix-x");
    expect(out.join("\n")).toContain("F2 changes web/x.ts, which stream fix-x already changes, so Orchid queued it on fix-x");
    // The fix to another file gets a stream of its own, in parallel.
    expect(await next()).toBe(0);
    expect(out.join("\n")).toMatch(/^Open a fix stream for F3/m);
    expect(ledger.getTask("F3")!.stream_id).toBeNull();
    ledger.close();
  });

  it("shared folders and hub files don't queue work on one stream, critical work never queues, and a waiting stream takes none, beside a shared source file that does", () => {
    const r = cliRepo();
    const ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    taskWithPlan(r, ledger, "F1", ["docs/guide/", "README.md", "docs/doc-map.json", "package.json", "src/**", "web/x.ts"], "fix-x");
    ledger.addStream({ id: "fix-x", lane: "fix" });
    ledger.updateTask("F1", { status: "running", lane: "fix" });
    const ready = (id: string, files: string[], extra: Partial<Task> = {}) => {
      taskWithPlan(r, ledger, id, files);
      ledger.updateTask(id, { status: "ready", lane: "fix", ...extra });
      return ledger.getTask(id)!;
    };
    // Only folders, globs and hub files in common: no reason to share a stream.
    expect(sameFileStream(ledger, ready("H1", ["docs/guide/", "README.md", "docs/doc-map.json", "package.json", "src/**", "other/y.ts"]))).toBeUndefined();
    // The counterpart: a shared source file queues it.
    expect(sameFileStream(ledger, ready("S1", ["web/x.ts"]))).toMatchObject({ stream: { id: "fix-x" }, file: "web/x.ts" });
    // A critical fix to the same file keeps its own stream and the critical path.
    expect(sameFileStream(ledger, ready("C1", ["web/x.ts"], { severity: "critical" }))).toBeUndefined();
    // A stream whose work waits on the owner's answer takes no queued work.
    ledger.registerAgent({ role: "orchestrator", id: "o1", status: "running" });
    ledger.updateTask("F1", { status: "paused" });
    const q = ledger.askQuestion({ agent_id: "o1", subject: "task:F1", text: "Which way should F1 go?", options: ["this way", "that way"], recommend: "this way", why: "It keeps the change small." });
    expect(sameFileStream(ledger, ready("S2", ["web/x.ts"]))).toBeUndefined();
    ledger.answerQuestion(q.id, "this way", OWNER);
    expect(sameFileStream(ledger, ledger.getTask("S2")!)).toMatchObject({ stream: { id: "fix-x" } });
    // A stream waiting on another stream takes no queued work.
    ledger.updateStream("fix-x", { status: "waiting" });
    expect(sameFileStream(ledger, ledger.getTask("S2")!)).toBeUndefined();
    ledger.close();
  });
});
