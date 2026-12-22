import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { setGoal } from "../../src/direction/goals.js";
import { recordServes } from "../../src/direction/record.js";
import { admissionFor, FROZEN_AFTER_ADMISSION, type AdmissionFacts } from "../../src/direction/serves.js";
import { Ledger } from "../../src/ledger/ledger.js";

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const RULE = "direction/evidence.ts";
const text = (f: string) => readFileSync(path.join(SRC, f), "utf8");

/** The body of function `name` in `source`, from its signature to the next top-level declaration. */
function body(source: string, name: string): string {
  const start = source.search(new RegExp(`function ${name}\\(`));
  expect(start, name).toBeGreaterThanOrEqual(0);
  const rest = source.slice(start + 1);
  const end = rest.search(/\n(?:export )?(?:function|const|interface|type) /);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("one rule decides what proves a failure (#317 class 5, #314)", () => {
  it("defines the rule only in src/direction/evidence.ts: no second proof rule anywhere", () => {
    // The two rules #314 found (serves.ts bugProof and provesFailure) are gone; nothing else defines one.
    const second = files(SRC).filter((f) => rel(f) !== RULE && /\bfunction\s+(whyNotEvidence|failureEvidence)\b|\b(provesFailure|bugProof)\b/.test(readFileSync(f, "utf8")));
    expect(second.map(rel)).toEqual([]);
  });

  it("has admission and bug proof call the rule, and read no run as proof themselves", () => {
    const serves = text("direction/serves.ts");
    for (const fn of ["judgeServes", "admissionFor"]) expect(body(serves, fn), fn).toMatch(/\bfailureEvidence\(/);
    // Reading a run's exit code, its hits or its mixed results here would be a second rule.
    expect(serves).not.toMatch(/\bgetRun\(|\bbugHits\(|\bmixedResults\(|\bexit_code\b|\.clean\b/);
  });

  it("lets only Orchid's own forge read mark a run as forge CI: the mark is written by ci sync alone and read by the rule alone", () => {
    const readers = files(SRC).filter((f) => rel(f) !== RULE && /run\.forge:/.test(readFileSync(f, "utf8")));
    expect(readers.map(rel)).toEqual([]);
    const markers = files(SRC).filter((f) => rel(f) !== RULE && /\bmarkForgeRun\(/.test(readFileSync(f, "utf8")));
    expect(markers.map(rel)).toEqual(["cli/app.ts"]);
    const app = text("cli/app.ts");
    const calls = [...app.matchAll(/\bmarkForgeRun\(/g)];
    expect(calls).toHaveLength(1);
    // ...inside `orchid ci sync`, after it asked the forge.
    const ciSync = app.slice(app.indexOf('.command("sync")'), app.indexOf('.command("reuse")'));
    expect(ciSync).toMatch(/latestRuns\(source, sha\)[\s\S]*markForgeRun\(/);
  });
});

describe("what admission read is decided before it and frozen after it (#286 D2, #317)", () => {
  it("lists every fact admissionFor reads about the admitted task as frozen after admission", () => {
    // At run time: every key admissionFor reads from the facts it is given.
    const read = new Set<string>();
    const facts = new Proxy({ kind: "normal", serves: { kind: "bug", ref: "run:1" }, parent: "P1", stream: "s1" } as AdmissionFacts, {
      get(target, key) {
        read.add(String(key));
        return Reflect.get(target, key);
      },
    });
    // Seeded so admissionFor passes every early return and reaches the evidence rule: a goal the
    // owner set, a parent serving it in an open stream, and a failed run (it cannot prove a failure
    // in /nonexistent, but every fact has been read by then).
    const ledger = new Ledger(":memory:");
    try {
      setGoal(ledger, "M3", {}, { owner: true, actor: "owner" });
      ledger.addStream({ id: "s1", branch: "orchid/s1" });
      ledger.addTask({ id: "P1", title: "Parser", status: "planned", stream_id: "s1" });
      recordServes(ledger, "P1", { kind: "goal", ref: "M3" });
      const run = ledger.startRun({ task_id: "P1", stream_id: "s1", kind: "ci", command: "github checks", cwd: ".", commit_sha: "a".repeat(40), clean: true });
      ledger.finishRun(run.id, 1, 0);
      const verdict = admissionFor(ledger, { root: "/nonexistent", config: DEFAULT_CONFIG }, facts);
      // It got as far as judging the run: the rule's reason names it.
      expect(verdict.admitted).toBeUndefined();
      expect(verdict.why).toMatch(/\brun 1\b/);
    } finally {
      ledger.close();
    }
    // `reviewed` is no field of the task: the blind review's proof, given only by recordFinding at filing and kept nowhere a command could change (#623).
    read.delete("reviewed");
    expect([...read].sort()).toEqual([...FROZEN_AFTER_ADMISSION].filter((k) => k !== "milestone" && k !== "roadmap_ref").sort());
    for (const key of read) expect(FROZEN_AFTER_ADMISSION as readonly string[], key).toContain(key);
    // In the source: every `facts.<name>` the function names, on any path.
    const named = [...body(text("direction/serves.ts"), "admissionFor").matchAll(/\bfacts\.(\w+)/g)].map((m) => m[1]!).filter((k) => k !== "reviewed");
    expect(named.length).toBeGreaterThan(0);
    for (const key of named) expect(FROZEN_AFTER_ADMISSION as readonly string[], key).toContain(key);
    // ...and nothing else about the task reaches it: it takes the facts, not the task's id.
    expect(text("direction/serves.ts")).toMatch(/function admissionFor\(ledger: Ledger, ctx: EvidenceContext, facts: AdmissionFacts\)/);
  });
});

describe("an admission is written in one place, in one transaction (#286 D2, #317)", () => {
  it("logs task.admitted, claims evidence and admits only through fileTask", () => {
    const using = (re: RegExp) => files(SRC).filter((f) => re.test(readFileSync(f, "utf8"))).map(rel).sort();
    // The event, written only by fileTask; the claim and the admission, reached only from it.
    expect(using(/logEvent\(TASK_ADMITTED\b|logEvent\(\s*"task\.admitted"/)).toEqual(["direction/admit.ts"]);
    expect(using(/\bclaimEvidence\(/)).toEqual(["direction/record.ts", "direction/serves.ts"]);
    expect(using(/\badmitAgentTask\(/)).toEqual(["direction/admit.ts", "direction/serves.ts"]);
    expect(using(/\bfileTask\(/)).toEqual(["cli/app.ts", "direction/admit.ts", "streams/blind-review.ts"]);
    // ...and fileTask does all of it inside one ledger transaction, after a look with git outside it:
    // git's answers are kept and sealed before the transaction, so git never runs under the lock.
    expect(body(text("direction/admit.ts"), "fileTask")).toMatch(/const ctx = rememberGit\(input\.ctx\);[\s\S]*judge\(true\);\s*ctx\.git\.sealed = true;\s*return ledger\.transaction\(\(\) => \{/);
  });
});

/** Each `updateTask(...)` call in `source`, with its arguments, parentheses balanced. */
function updateTaskCalls(source: string): string[] {
  const calls: string[] = [];
  for (const m of source.matchAll(/\bupdateTask\(/g)) {
    let depth = 0;
    let i = m.index! + "updateTask".length;
    for (; i < source.length; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")" && --depth === 0) break;
    }
    calls.push(source.slice(m.index!, i + 1));
  }
  return calls;
}

/**
 * Whether an updateTask call's patch is built elsewhere: anything but an object literal, or a literal
 * that spreads another object (`{ ...patch }`, `{ status, ...rest }`), whose fields the call's own
 * text does not show (#332 item 5).
 */
function builtElsewhere(call: string): boolean {
  const args = call.slice("updateTask(".length, -1);
  let depth = 0;
  let comma = -1;
  for (let i = 0; i < args.length && comma < 0; i++) {
    if ("([{".includes(args[i]!)) depth++;
    else if (")]}".includes(args[i]!)) depth--;
    else if (args[i] === "," && depth === 0) comma = i;
  }
  const patch = args.slice(comma + 1).trim();
  if (!patch.startsWith("{")) return true;
  // A spread at the literal's own level (depth 1): inside nested brackets it builds a field's value.
  depth = 0;
  for (let i = 0; i < patch.length; i++) {
    if ("([{".includes(patch[i]!)) depth++;
    else if (")]}".includes(patch[i]!)) depth--;
    else if (depth === 1 && patch.startsWith("...", i)) return true;
  }
  return false;
}

describe("a task's stream is set in one place (#286 D2, #317 class 5)", () => {
  /**
   * Orchid's own bookkeeping, which takes a task out of its stream (to none), never into another:
   * a landed revert and a regression on main plan it again in a new stream, and Not now parks it.
   */
  const CLEARS: Record<string, string> = {
    "streams/landed.ts": "afterRevertLanded: a revert landed, so the reverted work is planned again, out of its merged stream",
    "streams/verify.ts": "reopenForRegression: CI on main failed in the task's test, so it is planned again, out of its landed stream",
    "direction/not-now.ts": "notNow: the owner stopped the stream, so its open tasks go back to the inbox",
  };

  it("writes every task's stream through assignStream, which asks streamLock; only Orchid's own clears to none are exempt", () => {
    const writers: string[] = [];
    for (const f of files(SRC)) {
      if (rel(f) === "ledger/ledger.ts") continue;
      for (const call of updateTaskCalls(readFileSync(f, "utf8"))) {
        if (!/\bstream_id\b/.test(call)) continue;
        writers.push(rel(f));
        if (rel(f) === "direction/record.ts") continue;
        expect(CLEARS[rel(f)], `${rel(f)} writes a task's stream outside assignStream: ${call}`).toBeDefined();
        expect(call, `${rel(f)} may only clear a task's stream`).toMatch(/\bstream_id: null\b/);
      }
    }
    expect([...new Set(writers)].sort()).toEqual(["direction/record.ts", ...Object.keys(CLEARS)].sort());
    // The one write in record.ts is assignStream's, after streamLock in the same transaction.
    const record = text("direction/record.ts");
    expect(updateTaskCalls(record).filter((c) => /stream_id/.test(c))).toHaveLength(1);
    expect(body(record, "assignStream")).toMatch(/ledger\.transaction\(\(\) => \{\s*const why = streamLock\([\s\S]*updateTask\(taskId, \{ stream_id: to \}\)/);
    // No raw SQL writes a task's stream either.
    expect(files(SRC).filter((f) => /UPDATE tasks SET[^"`]*stream_id/.test(readFileSync(f, "utf8"))).map(rel)).toEqual([]);
    // And the CLI's paths (stream open --task, next's adoption, next's same-file queue from #638) call it.
    expect([...text("cli/app.ts").matchAll(/\bassignStream\(/g)]).toHaveLength(3);
  });

  /**
   * A patch built elsewhere could carry stream_id past the guard above, which reads the call's own
   * text. Each one here is typed to fields that leave out stream_id.
   */
  const BUILT_PATCHES: Record<string, string> = {
    "github/issues.ts": "the GitHub sync collects what changed on the issue (title, lane, severity, priority, milestone) into one patch, typed GithubTaskPatch",
  };

  it("passes every updateTask patch as an object literal, or as a patch typed without stream_id", () => {
    const built: string[] = [];
    for (const f of files(SRC)) {
      if (rel(f) === "ledger/ledger.ts") continue;
      for (const call of updateTaskCalls(readFileSync(f, "utf8"))) {
        if (!builtElsewhere(call)) continue;
        built.push(rel(f));
        expect(BUILT_PATCHES[rel(f)], `${rel(f)} passes a patch built elsewhere: ${call}`).toBeDefined();
      }
    }
    expect([...new Set(built)].sort()).toEqual(Object.keys(BUILT_PATCHES).sort());
    // The sync's patch type names its fields, and stream_id is not one of them.
    const issues = text("github/issues.ts");
    const type = /type GithubTaskPatch = Pick<TaskPatch, ([^>]*)>/.exec(issues);
    expect(type, "GithubTaskPatch is a Pick of TaskPatch").not.toBeNull();
    expect(type![1]).not.toMatch(/stream_id/);
    expect(issues).toMatch(/const patch: GithubTaskPatch = \{\}/);
  });

  it("the patch check catches a spread literal, and passes literals that name their fields (mutations, #332)", () => {
    const caught = ["updateTask(id, { ...patch })", "updateTask(id, { status: to, ...(extra ?? {}) })", "updateTask(id, {...rest, priority: 1})", "updateTask(id, patch)", "updateTask(id, makePatch())"];
    for (const call of caught) expect(builtElsewhere(call), call).toBe(true);
    const named = ["updateTask(id, { status: \"done\" })", "updateTask(id, { depends_on: [...a, ...b] })", "updateTask(id, { title: f({ ...o }) })", "updateTask(id, { plan_path: result.patch?.plan_path })"];
    for (const call of named) expect(builtElsewhere(call), call).toBe(false);
    // Each caught form, put into a copy of a real caller, fails the guard's scan the same way.
    const source = text("cli/app.ts").replace(/updateTask\(id, \{ status: to, plan_path: result\.patch\?\.plan_path, risk: result\.patch\?\.risk \}\)/, "updateTask(id, { status: to, ...(result.patch ?? {}) })");
    expect(updateTaskCalls(source).filter(builtElsewhere)).toHaveLength(1);
  });
});
