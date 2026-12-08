import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { setGoal } from "../../src/direction/goals.js";
import { CONTEXT_TASK_CAP, contextTasks, listTaskPage, SELECTION_SQL } from "../../src/ledger/context.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { FakeSessionProbe, tempRepo, testProject } from "../helpers.js";
import { buildHistory, OPEN_QUESTIONS } from "../orchestrator/history-ledger.js";

const LIVE = new FakeSessionProbe({ "worker-a1": "live", "worker-a2": "live", "worker-a3": "live" });

function fixture(history = 200) {
  const repo = tempRepo();
  const clock = { t: Date.parse("2026-01-01T00:00:00Z") };
  const project = testProject(repo, LIVE, { now: () => new Date(clock.t) });
  const shape = buildHistory(project, repo, history, clock);
  return { repo, project, shape, clock, prompt: () => buildOrchestratorPrompt(project, loadConfig(repo)) };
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
  it("lists every active task, and an active task's done dependency", () => {
    const { prompt, shape } = fixture();
    const rows = taskRows(prompt());
    for (const id of shape.active) expect(rows).toContain(id);
    expect(shape.doneDeps.length).toBe(5);
    for (const id of shape.doneDeps) expect(rows).toContain(id);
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

  it("lists the last ten finished tasks, newest first, after the active ones", () => {
    const { project, shape } = fixture();
    const { tasks } = contextTasks(project.ledger);
    const ids = tasks.map((t) => t.id);
    expect(ids.slice(0, shape.active.length).sort()).toEqual([...shape.active].sort());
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
    const { tasks, more } = contextTasks(project.ledger);
    expect(tasks).toHaveLength(CONTEXT_TASK_CAP);
    const unfinished = project.ledger.listTasks().filter((t) => t.status !== "done" && t.status !== "dropped").length;
    expect(unfinished).toBeGreaterThan(CONTEXT_TASK_CAP);
    expect(more).toBeGreaterThan(0);
    const text = prompt();
    expect(taskRows(text)).toHaveLength(CONTEXT_TASK_CAP);
    expect(text).toContain(`${more} more tasks not shown. \`orchid task list\` lists every unfinished task.`);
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

describe("the selection reads through indexes (#247, migration 9)", () => {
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
