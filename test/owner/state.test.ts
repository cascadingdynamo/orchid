import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { startDaemon } from "../../src/daemon.js";
import { projectView } from "../../src/dashboard-view.js";
import { Links } from "../../src/discord/links.js";
import { waitingItems, waitingText } from "../../src/discord/waiting.js";
import { ownerStateOf, type StateInput } from "../../src/owner/snapshot.js";
import type { WaitingEntry } from "../../src/owner/waiting.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo, testEnv } from "../helpers.js";

/**
 * The owner's state (#539): the supervise window, `orchid status`, the dashboard and Discord print
 * one builder's line (src/owner/snapshot.ts), never the supervisor's process state.
 */

const q = (id: number, title: string) => ({ key: `q:${id}`, kind: "question", title, question: { id } }) as unknown as WaitingEntry;
const base: StateInput = { paused: false, idle: null, supervisor: { state: "running" }, running: true, turnActive: false, agentsRunning: 0, waiting: [] };

async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("ownerStateOf: five states, each beside its counterpart", () => {
  it("says Waiting on you with the count and the question's number while nothing runs, and Working while a turn runs", () => {
    const waiting = [q(7, "Ship the site?")];
    expect(ownerStateOf({ ...base, waiting })).toEqual({ state: "waiting", line: 'Waiting on you (1): question #7 "Ship the site?".' });
    expect(ownerStateOf({ ...base, waiting, turnActive: true })).toEqual({ state: "working", line: 'Working: the orchestrator is mid-turn. 1 thing waits on you: question #7 "Ship the site?".' });
    expect(ownerStateOf({ ...base, waiting: [...waiting, q(8, "Name?")], agentsRunning: 2 }).line).toBe('Working: 2 workers run. 2 things wait on you: question #7 "Ship the site?", and 1 more.');
    expect(ownerStateOf({ ...base, waiting: [...waiting, q(8, "Name?")] }).line).toBe('Waiting on you (2): question #7 "Ship the site?", and 1 more.');
  });

  it("says Idle when nothing runs and nothing waits, and Paused or Blocked before anything else", () => {
    expect(ownerStateOf(base)).toEqual({ state: "idle", line: "Idle: nothing is running and nothing needs you." });
    expect(ownerStateOf({ ...base, running: false, supervisor: undefined }).line).toBe("Idle: Orchid is not running here; `orchid supervise` starts it.");
    expect(ownerStateOf({ ...base, idle: { maintenance: false, reason: "Idle outside working hours; work starts again Mon 09:00." } }).line).toBe("Idle: outside working hours; work starts again Mon 09:00.");
    const waiting = [q(7, "Ship?")];
    expect(ownerStateOf({ ...base, paused: true, turnActive: true, waiting }).line).toBe('Paused: the owner paused Orchid, so nothing new starts. 1 thing waits on you: question #7 "Ship?".');
    expect(ownerStateOf({ ...base, supervisor: { state: "halted", haltReason: "Claude Code has no sandbox here.\nFix it." }, turnActive: true, waiting })).toEqual({ state: "blocked", line: 'Blocked: Claude Code has no sandbox here. 1 thing waits on you: question #7 "Ship?".' });
    expect(ownerStateOf({ ...base, supervisor: { state: "limited", limit: { resumeAt: "2026-12-10T14:00:00.000Z" } } }).line).toBe("Blocked: usage limit reached; work resumes at 14:00 UTC.");
  });
});

describe("every surface prints the one owner state (#539)", () => {
  it("guard: with one open question and no ready task, the window, `orchid status`, the dashboard and Discord's pin all say waiting on you (1) and name question #1; after the answer, none does", async () => {
    const root = tempRepo();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, questionMs: 0, log: (t) => lines.push(t) });
    const status = async () => {
      const out: string[] = [];
      expect(await runCli(["status", "--no-reconcile"], { cwd: root, env: testEnv(), out: (t) => out.push(t), err: () => {} })).toBe(0);
      return out[0]!;
    };
    try {
      const r = daemon.projects[0]!;
      const sup = r.supervisor!;
      const ledger = r.project.ledger;
      await waitFor(() => !sup.status().turnActive, "the first turn to end");
      // The supervisor's own state stays "running" throughout: the window never prints it.
      expect(sup.state).toBe("running");
      const ask = ledger.askQuestion({ text: "Ship the site?\nDetails.", recommend: "approve", why: "The checks pass." });
      daemon.tellState();
      const line = `Waiting on you (1): question #${ask.id} "Ship the site?".`;
      expect(lines.filter((l) => l.startsWith("[app] state:")).at(-1)).toBe(`[app] state: ${line}`);
      expect(lines.some((l) => /state: running/.test(l))).toBe(false);
      expect(await status()).toBe(`State: ${line}\n`);
      const view = projectView({ name: "app", root, ledger, config: loadConfig(root), supervisor: sup }, Date.now());
      expect(view.owner).toBe(line);
      expect(view.waiting.map((w) => w.key)).toEqual([`q:${ask.id}`]);
      const links = new Links({ messageUrl: (c, m) => `https://discord.test/${c}/${m}` });
      expect(waitingText(waitingItems(ledger, links, "inbox", "orch"), "")).toBe(`**Waiting on you** · 1\n1. Approve or reject: Ship the site? (#${ask.id}, <t:${Math.floor(Date.parse(ask.created_at) / 1000)}:R>)`);

      // Its counterpart: answered, nothing waits, and every surface says so.
      ledger.answerQuestion(ask.id, "Approved", OWNER);
      await waitFor(() => !sup.status().turnActive, "the answer's turn to end");
      daemon.tellState();
      expect(lines.filter((l) => l.startsWith("[app] state:")).at(-1)).toBe("[app] state: Idle: nothing is running and nothing needs you.");
      expect(await status()).toBe("State: Idle: nothing is running and nothing needs you.\n");
      expect(projectView({ name: "app", root, ledger, config: loadConfig(root), supervisor: sup }, Date.now()).owner).toBe("Idle: nothing is running and nothing needs you.");
      expect(waitingText(waitingItems(ledger, links, "inbox", "orch"), "")).toMatch(/· 0\nNothing needs you/);
      // A look with nothing changed prints nothing again.
      const before = lines.length;
      daemon.tellState();
      expect(lines.length).toBe(before);
    } finally {
      await daemon.stop();
    }
    // Orchid stopped: `orchid status` reads the ledger itself, and says Orchid is not running.
    expect(await status()).toBe("State: Idle: Orchid is not running here; `orchid supervise` starts it.\n");
  });

  it("guard: no surface prints the supervisor's state or collects what waits on the owner itself (#317 class 5)", () => {
    const src = path.join(__dirname, "..", "..", "src");
    const read = (f: string) => readFileSync(path.join(src, f), "utf8");
    // Each surface reads the one builder.
    for (const file of ["daemon.ts", "cli/app.ts", "dashboard-view.ts", "discord/control.ts"]) {
      expect(read(file), `${file} must read the owner's state from ownerState (src/owner/snapshot.ts)`).toMatch(/\bownerState\(/);
    }
    // The window's state line is the owner's, never the supervisor's process state.
    expect(read("daemon.ts")).not.toMatch(/state: \(s\) =>|state: \$\{s\}/);
    // Discord's presence and summary no longer word the supervisor's state as the owner's.
    expect(read("discord/control.ts")).not.toMatch(/"waiting for the usage limit" : sup/);
    for (const file of ["discord/waiting.ts", "dashboard-view.ts"]) {
      const code = read(file);
      expect(code, `${file} reads open questions itself; read waitingOnOwner (src/owner/waiting.ts) instead`).not.toMatch(/listQuestions\(\s*["']open["']\s*\)/);
      expect(code, `${file} collects blocked tasks or merges itself`).not.toMatch(/tasksWithStatus\(|awaitingMerge\(/);
    }
  });
});
