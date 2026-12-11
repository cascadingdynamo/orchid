import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { setGoal } from "../../src/direction/goals.js";
import { CONTEXT_TASK_CAP, contextTasks, listTaskPage, moreLine, SELECTION_SQL } from "../../src/ledger/context.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { codeSpan, quoteLine } from "../../src/cli/hint.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { FakeSessionProbe, tempRepo, testProject } from "../helpers.js";
import { buildHistory, OPEN_QUESTIONS } from "../orchestrator/history-ledger.js";

const LIVE = new FakeSessionProbe({ "worker-a1": "live", "worker-a2": "live", "worker-a3": "live" });

function fixture(history = 200) {
  const repo = tempRepo();
  const clock = { t: Date.parse("2026-01-01T00:00:00Z") };
  const project = testProject(repo, LIVE, { now: () => new Date(clock.t) });
  const shape = buildHistory(project, repo, history, clock);
  return { repo, project, shape, clock, prompt: () => buildOrchestratorPrompt(project, loadConfig(repo), { discord: true }) };
}

/** The ids in the prompt's task table. */
function taskRows(prompt: string): string[] {
  const section = prompt.slice(prompt.indexOf("### Tasks"), prompt.indexOf("### Open questions"));
  return [...section.matchAll(/^\| ([A-Za-z0-9_-]+) \| /gm)].map((m) => m[1]!).filter((id) => id !== "id");
}

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("bounded initial context (#247)", () => {
  it("lists every active task, and the done dependencies of those that are not inbox ideas", () => {
    const { prompt, project, shape } = fixture();
    const rows = taskRows(prompt());
    for (const id of shape.active) expect(rows).toContain(id);
    expect(shape.doneDeps.length).toBe(5);
    // A1..A5 depend on the five; A3 is an inbox idea, so its dependency is not picked.
    expect(project.ledger.getTask("A3")?.status).toBe("inbox");
    for (const [i, id] of shape.doneDeps.entries()) {
      if (i === 2) expect(rows).not.toContain(id);
      else expect(rows).toContain(id);
    }
    // Not everything: the oldest history stays out.
    expect(rows).not.toContain("H1");
  });

  it("lists built-not-landed work, and drops it once it lands", () => {
    const { prompt, project, shape } = fixture();
    expect(prompt()).toContain(`| ${shape.builtNotLanded} | built |`);
    recordLanding(project.ledger, shape.builtNotLanded, { commit: "abc123" });
    // Landed, it is ordinary history: it may stay among the last ten finished, but not as built.
    expect(prompt()).not.toContain(`| ${shape.builtNotLanded} | built |`);
  });

  it("lists built-not-landed work through the built group, not as recent history", () => {
    const { project, shape } = fixture();
    // With no recent group, B1 can only come from the built group.
    const ids = () => contextTasks(project.ledger, { recent: 0 }).tasks.map((t) => t.id);
    expect(ids()).toContain(shape.builtNotLanded);
    // A done task on an open stream that has landed is not built work.
    project.ledger.addTask({ id: "L1", title: "Landed work on an open stream", status: "done", stream_id: "parser" });
    recordLanding(project.ledger, "L1", { commit: "def456" });
    expect(ids()).not.toContain("L1");
    recordLanding(project.ledger, shape.builtNotLanded, { commit: "abc123" });
    expect(ids()).not.toContain(shape.builtNotLanded);
  });

  it("lists the last ten finished tasks, newest first, after the active ones and before inbox ideas", () => {
    const { project, shape } = fixture();
    const { tasks } = contextTasks(project.ledger);
    const ids = tasks.map((t) => t.id);
    const inbox = new Set(tasks.filter((t) => t.status === "inbox").map((t) => t.id));
    expect(inbox.size).toBeGreaterThan(0);
    const working = shape.active.filter((id) => !inbox.has(id));
    // Work under way and queued, with the built B1 ranked between them.
    expect(ids.slice(0, working.length + 1).sort()).toEqual([...working, "B1"].sort());
    expect(ids.slice(-inbox.size).sort()).toEqual([...inbox].sort());
    const recent = ["B1", ...Array.from({ length: 9 }, (_, i) => `H${200 - i}`)];
    // B1 is built (listed before the dependencies), so the recent group holds H191..H200.
    expect(ids).toEqual(expect.arrayContaining(recent));
    expect(ids.indexOf("H200")).toBeLessThan(ids.indexOf("H199"));
  });

  it("gives exact history counts in one line, with where the rest is", () => {
    const { prompt, project, shape } = fixture();
    const all = project.ledger.listTasks();
    const done = all.filter((t) => t.status === "done").length;
    const dropped = all.filter((t) => t.status === "dropped").length;
    const milestones = new Set(all.filter((t) => t.status === "done" || t.status === "dropped").map((t) => t.milestone)).size;
    const closed = project.ledger.listStreams().filter((s) => s.status === "merged" || s.status === "dropped").length;
    expect([done, dropped, milestones, closed]).toEqual([shape.doneCount, shape.droppedCount, shape.milestones, shape.closedStreams]);
    expect(prompt()).toContain(
      `History: ${done} done, ${dropped} dropped across ${milestones} milestones, ${closed} closed streams. ` +
        "Finished tasks not listed above are in the ledger: `orchid task show <id>`, `orchid recall <topic>`, `orchid task list --all`.",
    );
  });

  it("keeps roadmap gaps empty when the only covering task is done and not listed", () => {
    const { prompt, project, repo } = fixture();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## Phase one\n\n### Section M1\n\nThe first section.\n\n### Section M2\n\nThe second.\n");
    setGoal(project.ledger, "Now", { text: "Ship the lexer" }, { owner: true, actor: "owner" });
    const text = prompt();
    // H1 covers Section M1 and is long finished: it is not in the table, yet M1 is no gap.
    expect(taskRows(text)).not.toContain("H1");
    expect(text).not.toContain("## Roadmap sections without a task");
    project.ledger.addTask({ id: "X1", title: "Something else", roadmap_ref: "Section M9" });
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## Phase one\n\n### Section M1\n\nThe first.\n\n### Section New\n\nNot covered.\n");
    expect(prompt()).toContain("## Roadmap sections without a task");
    expect(prompt()).toContain("- Section New");
  });

  it("keeps the checkpoint's decisions and the open questions in the prompt", () => {
    const text = fixture().prompt();
    expect(text).toContain("Lexer work in progress.");
    expect(text).toContain("- Keep the lexer table-driven");
    expect(text).toContain("- Finish A1");
    for (const q of OPEN_QUESTIONS) expect(text).toContain(q);
    expect(text).not.toContain("Old question about");
  });

  it("caps the list and says how many more are not shown", () => {
    const { prompt, project } = fixture(20);
    for (let i = 1; i <= 70; i++) project.ledger.addTask({ id: `Q${i}`, title: `Queued work ${i}`, status: "planned" });
    const { tasks, more, hidden } = contextTasks(project.ledger);
    expect(tasks).toHaveLength(CONTEXT_TASK_CAP);
    expect(hidden.queued).toBeGreaterThan(0);
    expect(hidden.queued + hidden.finished + hidden.inbox).toBe(more);
    const unfinished = project.ledger.listTasks().filter((t) => t.status !== "done" && t.status !== "dropped").length;
    expect(unfinished).toBeGreaterThan(CONTEXT_TASK_CAP);
    expect(more).toBeGreaterThan(0);
    const text = prompt();
    expect(taskRows(text)).toHaveLength(CONTEXT_TASK_CAP);
    expect(text).toContain(moreLine(hidden)!);
    expect(text).toContain(`${more} more tasks not shown: ${hidden.queued} ready or planned (\`orchid task list --status ready,planned\`)`);
  });

  it("never hides in-flight work behind inbox items past the cap", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    for (let i = 1; i <= 65; i++) p.ledger.addTask({ id: `I${i}`, title: `Inbox idea ${i}`, status: "inbox" });
    p.ledger.addTask({ id: "R1", title: "Running work", status: "running" });
    p.ledger.addTask({ id: "BL1", title: "Blocked work", status: "blocked" });
    p.ledger.addTask({ id: "V1", title: "Verifying work", status: "verifying" });
    p.ledger.addTask({ id: "P1", title: "Paused work", status: "paused" });
    // Higher priority than the work under way: rank order alone would list it before R1.
    p.ledger.addTask({ id: "RD1", title: "Ready work", status: "ready", priority: 5 });
    const { tasks, more, hidden } = contextTasks(p.ledger);
    const ids = tasks.map((t) => t.id);
    expect(ids).toHaveLength(CONTEXT_TASK_CAP);
    expect(more).toBe(70 - CONTEXT_TASK_CAP);
    // In flight first (paused leading, as in `orchid next`), then ready and planned, inbox last.
    expect(ids.slice(0, 5)).toEqual(["P1", "R1", "BL1", "V1", "RD1"]);
    expect(ids[5]).toBe("I1");
    expect(hidden).toEqual({ queued: 0, finished: 0, inbox: 70 - CONTEXT_TASK_CAP });
  });

  it("lists built work, dependencies and recent history before inbox ideas, however many ideas wait", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    p.ledger.addStream({ id: "s1", status: "open" });
    p.ledger.addTask({ id: "B1", title: "Built on an open stream", status: "done", stream_id: "s1" });
    p.ledger.addTask({ id: "D1", title: "A finished dependency", status: "done" });
    p.ledger.addTask({ id: "H1", title: "Older finished work", status: "dropped" });
    p.ledger.addTask({ id: "W1", title: "Waits on D1", status: "planned", depends_on: ["D1"] });
    for (let i = 1; i <= 70; i++) p.ledger.addTask({ id: `I${i}`, title: `Inbox idea ${i}`, status: "inbox" });
    const { tasks, more } = contextTasks(p.ledger);
    const ids = tasks.map((t) => t.id);
    expect(ids).toHaveLength(CONTEXT_TASK_CAP);
    // Built, ready and planned, dependencies, recent, then inbox ideas.
    expect(ids.slice(0, 4)).toEqual(["B1", "W1", "D1", "H1"]);
    expect(ids[4]).toBe("I1");
    expect(more).toBe(74 - CONTEXT_TASK_CAP);
  });

  it("keeps recent history listed when many inbox ideas each depend on a different finished task", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    for (let i = 1; i <= 70; i++) p.ledger.addTask({ id: `OLD${i}`, title: `Old work ${i}`, status: "done" });
    for (let i = 1; i <= 5; i++) p.ledger.addTask({ id: `NEW${i}`, title: `Recent work ${i}`, status: "done" });
    p.ledger.addTask({ id: "P1", title: "Planned work", status: "planned" });
    for (let i = 1; i <= 70; i++) p.ledger.addTask({ id: `I${i}`, title: `Inbox idea ${i}`, status: "inbox", depends_on: [`OLD${i}`] });
    const { tasks, hidden } = contextTasks(p.ledger);
    const ids = tasks.map((t) => t.id);
    // An inbox idea's dependencies are no group of their own: P1, the last ten finished, then the ideas.
    expect(ids.slice(0, 11)).toEqual(["P1", "NEW5", "NEW4", "NEW3", "NEW2", "NEW1", "OLD70", "OLD69", "OLD68", "OLD67", "OLD66"]);
    expect(ids.filter((id) => id.startsWith("OLD"))).toHaveLength(5);
    expect(hidden).toEqual({ queued: 0, finished: 0, inbox: 81 - CONTEXT_TASK_CAP });
  });

  it("lists built-not-landed work above ready and planned tasks, however many are queued", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    p.ledger.addStream({ id: "s1", status: "open" });
    p.ledger.addTask({ id: "B1", title: "Built on an open stream", status: "done", stream_id: "s1" });
    for (let i = 1; i <= 70; i++) p.ledger.addTask({ id: `R${i}`, title: `Ready work ${i}`, status: "ready" });
    p.ledger.addTask({ id: "X1", title: "Running work", status: "running" });
    const { tasks, hidden } = contextTasks(p.ledger);
    // In flight first, then built, then queued.
    expect(tasks.map((t) => t.id).slice(0, 3)).toEqual(["X1", "B1", "R1"]);
    expect(hidden).toEqual({ queued: 72 - CONTEXT_TASK_CAP, finished: 0, inbox: 0 });
  });

  it("keeps an inbox idea that a planned task depends on in the inbox group", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    for (let i = 1; i <= 70; i++) p.ledger.addTask({ id: `I${i}`, title: `Inbox idea ${i}`, status: "inbox" });
    p.ledger.addTask({ id: "W", title: "Waits on an idea", status: "planned", depends_on: ["I70"] });
    const { tasks, hidden } = contextTasks(p.ledger);
    const ids = tasks.map((t) => t.id);
    expect(ids.slice(0, 2)).toEqual(["W", "I1"]);
    expect(ids).not.toContain("I70");
    expect(hidden).toEqual({ queued: 0, finished: 0, inbox: 71 - CONTEXT_TASK_CAP });
  });

  it("lists inbox ideas in `orchid next`'s rank order, not the order added", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    p.ledger.addTask({ id: "I1", title: "Plain idea", status: "inbox" });
    p.ledger.addTask({ id: "I2", title: "Higher-priority idea", status: "inbox", priority: 5 });
    p.ledger.addTask({ id: "I3", title: "Critical idea", status: "inbox", severity: "critical" });
    // A ready task raises the idea it depends on to its own priority.
    p.ledger.addTask({ id: "I4", title: "Idea a ready task needs", status: "inbox" });
    p.ledger.addTask({ id: "R1", title: "Ready work", status: "ready", priority: 9, depends_on: ["I4"] });
    expect(contextTasks(p.ledger).tasks.map((t) => t.id)).toEqual(["R1", "I3", "I4", "I2", "I1"]);
  });

  it("says what kind of task was hidden and which command lists it", () => {
    expect(moreLine({ queued: 0, finished: 0, inbox: 0 })).toBeUndefined();
    expect(moreLine({ queued: 0, finished: 0, inbox: 14 })).toBe("14 more tasks not shown: 14 inbox ideas (`orchid task list --status inbox`).");
    expect(moreLine({ queued: 3, finished: 1, inbox: 1 }, "x")).toBe(
      "5 more tasks not shown: 3 ready or planned (`x task list --status ready,planned`), 1 finished (`x task list --all`), 1 inbox idea (`x task list --status inbox`).",
    );
  });

  it("lists every in-flight task even when they alone pass the cap", () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    for (let i = 1; i <= 5; i++) p.ledger.addTask({ id: `I${i}`, title: `Inbox idea ${i}`, status: "inbox" });
    for (let i = 1; i <= CONTEXT_TASK_CAP + 3; i++) p.ledger.addTask({ id: `R${i}`, title: `Running work ${i}`, status: "running" });
    const { tasks, more } = contextTasks(p.ledger);
    expect(tasks).toHaveLength(CONTEXT_TASK_CAP + 3);
    expect(tasks.every((t) => t.status === "running")).toBe(true);
    expect(more).toBe(5);
  });

  it("deletes and changes no record: row counts and task rows are the same after the prompt, status and task list", async () => {
    const { prompt, project, repo } = fixture();
    const db = project.ledger.db;
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
    const counts = () => Object.fromEntries(tables.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n]));
    const rows = () => JSON.stringify(db.prepare("SELECT * FROM tasks ORDER BY id").all());
    // A first build may record what reconcile learns; after that, reading changes nothing.
    prompt();
    const before = { counts: counts(), tasks: rows() };
    prompt();
    project.snapshot();
    expect((await orchid(repo, ["task", "list", "--all", "--limit", "0"])).code).toBe(0);
    expect((await orchid(repo, ["status", "--no-reconcile"])).code).toBe(0);
    expect({ counts: counts(), tasks: rows() }).toEqual(before);
  });
});

describe("the selection reads through indexes (#247, the bounded-context-indexes migration)", () => {
  it("scans no table of history to pick the tasks", () => {
    const { project } = fixture(40);
    const plan = (sql: string, ...p: unknown[]) => (project.ledger.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p) as { detail: string }[]).map((r) => r.detail);
    const details = plan(SELECTION_SQL, 10);
    // A SCAN of a ledger table (or its alias t, s) grows with history; the walk down tasks_updated
    // stops after the LIMIT, and SCANs of the CTEs and json_each are bounded.
    expect(details.filter((d) => /^SCAN (tasks|streams|agents|kv|t|s)\b/.test(d) && !/USING INDEX tasks_updated/.test(d))).toEqual([]);
    expect(details).toContain("SEARCH t USING INDEX sqlite_autoindex_tasks_1 (id=?)");
  });
});

describe("orchid task list (#247)", () => {
  it("returns every task with --all, page by page, each once", async () => {
    const { repo, project } = fixture(150);
    const every = project.ledger.listTasks().map((t) => t.id).sort();
    expect(every.length).toBeGreaterThan(100);
    const seen: string[] = [];
    let args = ["task", "list", "--all"];
    for (let pages = 0; pages < 10; pages++) {
      const r = await orchid(repo, args);
      expect(r.code).toBe(0);
      const lines = r.out.split("\n");
      seen.push(...lines.filter((l) => /^\S+ {2}/.test(l)).map((l) => l.split("  ")[0]!));
      const next = /Next: `orchid (task list [^`]+)`/.exec(r.out);
      if (!next) break;
      args = next[1]!.split(" ");
    }
    expect(seen.sort()).toEqual(every);
    const once = await orchid(repo, ["task", "list", "--all", "--limit", "0", "--json"]);
    expect((JSON.parse(once.out) as { tasks: { id: string }[] }).tasks.map((t) => t.id).sort()).toEqual(every);
  });

  it("lists unfinished tasks by default, and filters by status and milestone", async () => {
    const { repo, project, shape } = fixture(40);
    const unfinished = (await orchid(repo, ["task", "list"])).out.split("\n").map((l) => l.split("  ")[0]);
    expect(unfinished.sort()).toEqual([...shape.active].sort());
    const dropped = JSON.parse((await orchid(repo, ["task", "list", "--status", "dropped", "--json"])).out) as { total: number; tasks: { status: string }[] };
    expect(dropped.total).toBe(shape.droppedCount);
    expect(dropped.tasks.every((t) => t.status === "dropped")).toBe(true);
    const m2 = listTaskPage(project.ledger, { all: true, milestone: "M2" });
    expect(m2.total).toBe(15);
    expect((await orchid(repo, ["task", "list", "--all", "--milestone", "M2"])).out).toContain("H26  landed  Historic change 26 to the parser module  [M2]");
    expect((await orchid(repo, ["task", "list", "--status", "finished"])).err).toContain('Unknown task status "finished"');
  });
});

describe("orchid task list paging hint (#247)", () => {
  it("single-quotes the milestone in the next-page command, so a shell passes it back as one word", async () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    const milestone = `Bob's "M2" $HOME`;
    for (let i = 1; i <= 3; i++) p.ledger.addTask({ id: `T${i}`, title: `Work ${i}`, milestone });
    const r = await orchid(repo, ["task", "list", "--milestone", milestone, "--limit", "1"]);
    expect(r.out).toContain(`Next: \`orchid task list --milestone 'Bob'\\''s "M2" $HOME' --limit 1 --offset 1\``);
  });

  it("keeps the hint one line of Markdown when the milestone holds a newline or a backtick", async () => {
    const repo = tempRepo();
    const p = testProject(repo, new FakeSessionProbe({}));
    const milestone = "M`3`\nsecond line";
    for (let i = 1; i <= 2; i++) p.ledger.addTask({ id: `T${i}`, title: `Work ${i}`, milestone });
    const r = await orchid(repo, ["task", "list", "--milestone", milestone, "--limit", "1"]);
    const hint = r.out.split("\n").find((l) => l.includes("Next:"))!;
    expect(hint).toBe("1-1 of 2. Next: ``orchid task list --milestone $'M`3`\\nsecond line' --limit 1 --offset 1``");
  });
});

describe("one-line shell words and code spans for hints (#247)", () => {
  it("escapes control characters, backslashes and quotes only when a control character forces $'...'", () => {
    expect(quoteLine("plain 'one'")).toBe(String.raw`'plain '\''one'\'''`);
    expect(quoteLine("a\tb\\c'd\x01")).toBe(`$'a\\tb\\\\c\\'d\\x01'`);
  });

  it("fences a code span past any backtick run, padding one that starts or ends with a backtick", () => {
    expect(codeSpan("a")).toBe("`a`");
    expect(codeSpan("a``b")).toBe("```a``b```");
    expect(codeSpan("`a")).toBe("`` `a ``");
  });
});

describe("duplicates of finished work (#247)", () => {
  it("task add with a finished task's title prints the duplicate note", async () => {
    const { repo } = fixture(40);
    const r = await orchid(repo, ["task", "add", "N1", "Historic change 13 to the parser module"], { ORCHID_ROLE: "worker" });
    expect(r.code).toBe(0);
    expect(r.err).toContain('Note: this looks like finished work: H13 ("Historic change 13 to the parser module", landed). `orchid task show H13` shows it.');
    // A note, not a refusal: the task is added.
    expect((await orchid(repo, ["task", "show", "N1"])).code).toBe(0);
    const owner = await orchid(repo, ["task", "add", "N2", "Historic change 15 to the parser module"]);
    expect(owner.err).toContain("looks like finished work: H15");
  });

  it("says nothing for a title unlike any finished task", async () => {
    const { repo } = fixture(40);
    const r = await orchid(repo, ["task", "add", "N1", "Translate the settings page into Welsh"]);
    expect(r.err).not.toContain("looks like");
  });
});
