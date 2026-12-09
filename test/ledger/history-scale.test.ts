import path from "node:path";
import { budget } from "../time-budget.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { projectView } from "../../src/dashboard-view.js";
import Database, { type Statement } from "../../src/db/sqlite.js";
import { SELECTION_SQL } from "../../src/ledger/context.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionProbe, tempRepo, testProject } from "../helpers.js";
import { buildHistory } from "../orchestrator/history-ledger.js";
import { JobQueue } from "../../src/jobs/queue.js";

/**
 * Status and list commands grow linearly with history, never quadratically (#248). Each command
 * runs against a history and one twice its size, counting the rows SQLite hands back to code: a
 * per-stream full scan (the old status and stream list) makes that count four times larger; a
 * linear path makes it about twice. Rows, not milliseconds, so a busy machine can't fail it.
 */

let rows = 0;
/** The command running now, and a check run on each SQL text it prepares (while the database is open). */
let running = "";
let onPrepare: ((sql: string, db: Database, by: string) => void) | undefined;
afterEach(() => vi.restoreAllMocks());

function countRows(): void {
  const prepare = Database.prototype.prepare;
  vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string): Statement {
    const st = prepare.call(this, sql);
    onPrepare?.(sql, this, running);
    return {
      run: (...p: unknown[]) => st.run(...p),
      get: (...p: unknown[]) => {
        const r = st.get(...p);
        if (r !== undefined) rows++;
        return r;
      },
      all: (...p: unknown[]) => {
        const r = st.all(...p);
        rows += r.length;
        return r;
      },
    };
  });
}

const COMMANDS = [
  ["status"],
  ["status", "--no-reconcile", "--json"],
  ["stream", "list"],
  ["gates", "show"],
  ["task", "show", "A1"],
  ["question", "ask", "Which parser release gets the new lexer?", "--type", "text"],
  ["agent", "register", "--role", "worker"],
];

/** The dashboard's view of the project (its streams, waiting rows and health), as the page builds it. */
function dashboard(repo: string): number {
  const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
  try {
    projectView({ name: "repo", ledger, config: loadConfig(repo) }, Date.parse("2026-01-02T00:00:00Z"));
    return 0;
  } finally {
    ledger.close();
  }
}

async function rowsPerCommand(history: number): Promise<Record<string, number>> {
  const repo = tempRepo();
  const clock = { t: Date.parse("2026-01-01T00:00:00Z") };
  const project = testProject(repo, new FakeSessionProbe({ "worker-a1": "live", "worker-a2": "live", "worker-a3": "live" }), { now: () => new Date(clock.t) });
  buildHistory(project, repo, history, clock);
  const root = project.paths.root;
  project.close();
  // The machine's job queue, always there and holding one of this project's jobs for memory: status
  // reads the queue only when it exists, so without it the queue's query ran in some runs and not
  // others, as another test happened to make a jobs.db (#354).
  const jobs = path.join(repo, "..", "jobs.db");
  const queue = new JobQueue(jobs);
  const id = queue.enqueue({ pool: "test", slots: 1, kind: "test", project: root, command: "npm test", cwd: repo, task_id: "A1" });
  queue.db.prepare("UPDATE jobs SET wait_reason = ? WHERE id = ?").run("waiting for 1.8 GB free", id);
  queue.close();
  const out: Record<string, number> = {};
  const runs: [string, () => Promise<number> | number][] = [
    ...COMMANDS.map((argv): [string, () => Promise<number>] => {
      const err: string[] = [];
      return [argv.join(" "), () => runCli(argv, { cwd: repo, env: { PATH: process.env.PATH, ORCHID_JOBS_DB: jobs }, out: () => {}, err: (t) => err.push(t) })];
    }),
    ["dashboard", () => dashboard(repo)],
  ];
  for (const [name, run] of runs) {
    // Once to settle first-run work (reconcile's records, STATE.md), then counted.
    await run();
    rows = 0;
    running = name;
    const code = await run();
    running = "";
    expect(code, name).toBe(0);
    out[name] = rows;
  }
  return out;
}

describe("status and list commands are linear in history (#248)", () => {
  it("reads about twice the rows for twice the history, not four times", async () => {
    countRows();
    const small = await rowsPerCommand(1250);
    const large = await rowsPerCommand(2500);
    const ratios = Object.fromEntries(Object.keys(small).map((k) => [k, Math.round((large[k]! / Math.max(1, small[k]!)) * 100) / 100]));
    for (const [k, r] of Object.entries(ratios)) expect(r, `${k}: ${small[k]} -> ${large[k]} rows`).toBeLessThan(2.5);
  }, budget(600_000, "builds histories of 1,250 and 2,500 tasks and runs every command on each"));
});

/**
 * What the plan check allows: the context selection walks tasks_updated newest first and stops at
 * its LIMIT (src/ledger/context.ts), so that SCAN reads a bounded number of rows.
 */
const BOUNDED_SCANS: { sql: string; detail: RegExp }[] = [{ sql: SELECTION_SQL, detail: /^SCAN tasks USING INDEX tasks_updated$/ },
  // `p` is the picked-ids CTE, whose parts are each bounded or indexed above.
  { sql: SELECTION_SQL, detail: /^SCAN p$/ },
];

/** Queries the plan check must see on every run: status's read of the machine's job queue (#354). */
const ALWAYS_PLANNED: RegExp[] = [/^SELECT kind, task_id, wait_reason FROM jobs WHERE state = 'waiting'/];

/** The plan lines of `sql` that read a whole table, whatever its name or alias, unless the allowlist bounds them. */
function fullScans(db: Database, sql: string): string[] {
  if (!/^\s*(WITH|SELECT|UPDATE|DELETE|INSERT|REPLACE)\b/i.test(sql)) return [];
  const details = (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
  // A scan of something the query itself built (a named CTE, a subquery, a json_each) reads only what an
  // inner, checked line already bounded. The streams table is one row per stream, not history.
  const ctes = new Set([...sql.matchAll(/\b(\w+)\s+AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/gi)].map((m) => m[1]!.toLowerCase()));
  const derived = (d: string) => /^SCAN (CONSTANT ROW|\(subquery-\d+\))/.test(d) || /^SCAN \w+ VIRTUAL TABLE/.test(d) || ctes.has(/^SCAN (\w+)/.exec(d)?.[1]?.toLowerCase() ?? "");
  return details.filter((d) => /^SCAN\b/.test(d) && !derived(d) && !/^SCAN streams$/.test(d) && !BOUNDED_SCANS.some((b) => b.sql === sql && b.detail.test(d)));
}

describe("status, stream list and the dashboard read no table of history in full (#248)", () => {
  it("every query they run searches an index, by its query plan", async () => {
    countRows();
    const bad = new Set<string>();
    const planned = new Set<string>();
    onPrepare = (sql, db, by) => {
      if (!/^(status|stream list|dashboard)/.test(by)) return;
      planned.add(sql.replace(/\s+/g, " ").trim());
      for (const d of fullScans(db, sql)) bad.add(`[${by}] ${d}: ${sql.replace(/\s+/g, " ").trim().slice(0, 160)}`);
    };
    try {
      await rowsPerCommand(40);
    } finally {
      onPrepare = undefined;
    }
    expect([...bad]).toEqual([]);
    // Each query listed here ran and was checked, in every run: none depends on what else ran (#354).
    for (const q of ALWAYS_PLANNED) expect([...planned].some((p) => q.test(p)), String(q)).toBe(true);
  }, budget(120_000, "builds a history and runs every status and list command on it"));

  it("one stream's agents and the open questions are read through an index (the history-lookup-indexes migration)", () => {
    const ledger = new Ledger(path.join(tempRepo(), ".orchid", "orchid.db"));
    try {
      const plan = (sql: string) => (ledger.db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
      const streamAgents = plan("SELECT * FROM agents WHERE stream_id = ? ORDER BY started_at, id");
      expect(streamAgents.filter((d) => /^SCAN agents\b/.test(d))).toEqual([]);
      expect(streamAgents.join("\n")).toMatch(/SEARCH agents USING INDEX agents_stream \(stream_id=\?\)/);
      const open = plan("SELECT * FROM questions WHERE status = ? ORDER BY id");
      expect(open.join("\n")).toMatch(/SEARCH questions USING INDEX questions_status \(status=\?\)/);
    } finally {
      ledger.close();
    }
  });

  it("the plan check catches a full scan", () => {
    const db = new Database(":memory:", { busyTimeoutMs: 1000 });
    db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, stream_id TEXT)");
    expect(fullScans(db, "SELECT * FROM tasks WHERE stream_id = ?")).toEqual(["SCAN tasks"]);
    expect(fullScans(db, "SELECT * FROM tasks WHERE id = ?")).toEqual([]);
    // An alias, an UPDATE or DELETE, and any other table are covered.
    expect(fullScans(db, "SELECT * FROM tasks AS t WHERE t.stream_id = ?")).toEqual(["SCAN t"]);
    expect(fullScans(db, "UPDATE tasks SET stream_id = ? WHERE stream_id = ?")).toEqual(["SCAN tasks"]);
    expect(fullScans(db, "DELETE FROM tasks WHERE stream_id = ?")).toEqual(["SCAN tasks"]);
    db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)");
    expect(fullScans(db, "SELECT * FROM kv WHERE key LIKE 'x%'")).toEqual(["SCAN kv"]);
    expect(fullScans(db, "SELECT * FROM kv WHERE key >= ? AND key < ?")).toEqual([]);
    db.close();
  });
});
