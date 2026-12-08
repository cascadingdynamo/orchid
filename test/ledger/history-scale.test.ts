import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import Database, { type Statement } from "../../src/db/sqlite.js";
import { FakeSessionProbe, tempRepo, testProject } from "../helpers.js";
import { buildHistory } from "../orchestrator/history-ledger.js";

/**
 * Status and list commands grow linearly with history, never quadratically (#248). Each command
 * runs against a history and one twice its size, counting the rows SQLite hands back to code: a
 * per-stream full scan (the old status and stream list) makes that count four times larger; a
 * linear path makes it about twice. Rows, not milliseconds, so a busy machine can't fail it.
 */

let rows = 0;
afterEach(() => vi.restoreAllMocks());

function countRows(): void {
  const prepare = Database.prototype.prepare;
  vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database, sql: string): Statement {
    const st = prepare.call(this, sql);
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
      iterate: function* (...p: unknown[]) {
        for (const r of st.iterate(...p)) {
          rows++;
          yield r;
        }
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

async function rowsPerCommand(history: number): Promise<Record<string, number>> {
  const repo = tempRepo();
  const clock = { t: Date.parse("2026-01-01T00:00:00Z") };
  const project = testProject(repo, new FakeSessionProbe({ "worker-a1": "live", "worker-a2": "live", "worker-a3": "live" }), { now: () => new Date(clock.t) });
  buildHistory(project, repo, history, clock);
  project.close();
  const out: Record<string, number> = {};
  for (const argv of COMMANDS) {
    const err: string[] = [];
    const run = () => runCli(argv, { cwd: repo, env: { PATH: process.env.PATH }, out: () => {}, err: (t) => err.push(t) });
    // Once to settle first-run work (reconcile's records, STATE.md), then counted.
    await run();
    rows = 0;
    const code = await run();
    expect(code, `${argv.join(" ")}: ${err.join("\n")}`).toBe(0);
    out[argv.join(" ")] = rows;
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
  }, 600_000);
});
