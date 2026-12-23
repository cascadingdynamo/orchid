import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DISCORD_OWNER_LABEL } from "../../src/authority/applied.js";
import { OWNER, OWNER_ACTION_EVENT, withOwnerActionLog, worktreesRoot } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { isPaused } from "../../src/actors/pause.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { startDaemon, type Daemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import type { Ledger, Question } from "../../src/ledger/ledger.js";
import { measureLedger } from "../../src/measure/ledger.js";
import { renderReport } from "../../src/measure/report.js";
import type { RunRecord } from "../../src/measure/run.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempDir, tempRepo, testEnv, testLedger, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/** The report of one collected run, from its ledger as `collect` reads it. */
function reportOf(file: string): string {
  const ledger = measureLedger(file);
  const tokens = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  const test = { exit: 0, passed: 1, failed: 0, timedOut: false };
  const run: RunRecord = {
    version: 1, task: "t1", difficulty: "easy", arm: "orchid", repeat: 1, created_at: "2026-12-22T00:00:00.000Z", repo: "/r", start_commit: "abc", hidden_dir: "/h",
    metrics: {
      grade: { verified: true, visible: test, hidden: test, regression: null, rework: null, skippedLinks: 0 },
      transcript: { files: 0, missing: 0, lines: 0, badLines: 0, userTurns: 0, sessions: 0, interventions: 0, compactions: 0, byModel: {}, main: tokens, subagent: tokens },
      ledger, interventions: { count: ledger.interventions, source: "ledger" }, wallMs: null, hiddenTestsSeen: false,
    },
  };
  return renderReport([run]);
}

/** The run's row of the table called `name`, by column. */
function row(report: string, name: string): Record<string, string> {
  const lines = report.slice(report.indexOf(`\n${name}\n`)).split("\n");
  const cells = (line: string) => line.split("|").slice(1, -1).map((c) => c.trim());
  const values = cells(lines[5]!);
  return Object.fromEntries(cells(lines[3]!).map((c, i) => [c, values[i]!]));
}
const owner = (report: string) => row(report, "Owner decisions (from the ledger)");
const harness = (report: string) => row(report, "Harness events (from the ledger)");

const ask = (l: Ledger, text: string) => l.askQuestion({ text, options: ["a", "b"], recommend: "a", why: "x" }).id;
/** An owner command as the CLI runs it: each permission it needs is recorded before it acts. */
const typed = <T>(l: Ledger, argv: string[], act: () => T): T => withOwnerActionLog((action) => l.logEvent(OWNER_ACTION_EVENT, { action, argv }, "owner"), act);
const permit = (l: Ledger, argv: string[], ...actions: string[]) => actions.forEach((action) => l.logEvent(OWNER_ACTION_EVENT, { action, argv }, "owner"));
/** A press of Run on a question's card: the permission its command asked for, if it got that far, then how it ended. */
const pressRun = (l: Ledger, q: Question, code: number, action?: string) => {
  if (action) l.logEvent(OWNER_ACTION_EVENT, { action, argv: q.action }, DISCORD_OWNER_LABEL);
  l.logEvent("owner.action", { question: q.id, argv: q.action, code }, "owner");
};

describe("each owner decision is counted once (#711)", () => {
  it("a terminal run of 15 answers and two merges: 17 decisions, 15 answered questions, and the 32 records they left", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    // Some saved together by one command, the rest typed one at a time.
    const ids = Array.from({ length: 15 }, (_, n) => ask(l, `Question ${n + 1}?`));
    const together = ids.splice(0, 5);
    typed(l, ["plan", "answer", "answers.md"], () => together.forEach((id) => l.answerQuestion(id, "a", OWNER)));
    for (const id of ids) typed(l, ["question", "answer", String(id), "a"], () => l.answerQuestion(id, "a", OWNER));
    permit(l, ["stream", "merge", "one", "--commit", "1111111"], "stream.merged");
    permit(l, ["stream", "merge", "two", "--commit", "2222222"], "stream.merged");

    const report = reportOf(file);
    expect(row(report, "Outcomes")).toMatchObject({ Interventions: "17 (ledger)" });
    expect(report).toContain(
      [
        "Owner decisions (from the ledger)",
        "",
        "| Arm | Run | Decisions | Questions answered | Decisions by kind | Answers changed later | Ledger records | Records by kind |",
        "|---|---|---|---|---|---|---|---|",
        "| orchid | 1 | 17 | 15 | question.answered 15, stream.merged 2 | 0 | 32 | owner.action 17, question.answered 15 |",
      ].join("\n"),
    );
    // The relation between the totals is said where they are shown.
    expect(report).toContain("Earlier reports gave the ledger records as interventions");
  });

  it("through the real terminal: distinct answers and actions stay distinct, and an answer refused as a repeat is no second decision", async () => {
    const repo = tempRepo();
    const file = path.join(repo, ".orchid", "orchid.db");
    const l = testLedger(file);
    const [one, two] = [ask(l, "Which name?"), ask(l, "Which colour?")];
    const orchid = (...argv: string[]) => runCli(argv, { cwd: repo, env: testEnv(), out: () => {}, err: () => {}, supervision: () => ({ running: false }) });
    expect(await orchid("question", "answer", String(one), "a")).toBe(0);
    expect(await orchid("question", "answer", String(one), "b")).toBe(1);
    expect(await orchid("question", "answer", String(two), "b")).toBe(0);
    expect(await orchid("idle")).toBe(0);
    expect(await orchid("idle", "off")).toBe(0);
    expect(owner(reportOf(file))).toMatchObject({
      Decisions: "4", "Questions answered": "2", "Decisions by kind": "idle 2, question.answered 2",
      "Ledger records": "7", "Records by kind": "owner.action 5, question.answered 2",
    });
  });

  it("records with no partner count on their own: an answer, an action, a forced gate, a pause, a setting", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    l.answerQuestion(ask(l, "Which name?"), "a", OWNER);
    permit(l, ["release"], "release");
    // Records that name no command are not taken for one command.
    for (const action of ["undo", "skills.toggle"]) l.logEvent(OWNER_ACTION_EVENT, { action }, "owner");
    l.logEvent("gate.forced", { gate: "slots" }, "owner");
    l.logEvent("orchid.paused", {}, "supervisor");
    l.logEvent("orchid.resumed", {}, "supervisor");
    l.logEvent("authority.owner_applied", { what: "setting:idle" }, "supervisor");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "8", "Ledger records": "8", "Decisions by kind": "gate.forced 1, orchid.paused 1, orchid.resumed 1, question.answered 1, release 1, setting 1, skills.toggle 1, undo 1" });
  });

  it("one command that needs two permissions and forces a gate is one decision, as is a resume the next start carries out; the same command again is another", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    const argv = ["stream", "update", "web", "--status", "merged", "--force"];
    for (let i = 0; i < 2; i++) {
      permit(l, argv, "stream.merged", "force");
      l.logEvent("gate.forced", { gate: "pr_links", stream: "web" }, "cli");
    }
    permit(l, ["resume"], "pause");
    l.logEvent("orchid.resumed", {}, "supervisor");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "3", "Decisions by kind": "pause 1, stream.merged 2", "Ledger records": "8" });
    // Carried out already: a later pause nobody asked for by command is one more.
    l.logEvent("orchid.paused", {}, "supervisor");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "4", "Decisions by kind": "orchid.paused 1, pause 1, stream.merged 2" });
  });

  /**
   * Orchid with its Discord bot, inside the action log of its own command line, as `orchid supervise`
   * runs it: a permission its handlers need is recorded under that argv. Paused in the terminal first,
   * so a test that needs no orchestrator starts none.
   */
  async function supervised(act: (o: { l: Ledger; client: FakeChatClient; counts: () => number[]; press: (button: string, ...ids: number[]) => Promise<unknown>; inTerminal: (...argv: string[]) => Promise<number>; daemon: Daemon }) => Promise<void>) {
    const repo = tempRepo();
    const l = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const terminal = async (...argv: string[]) => expect(await runCli(argv, { cwd: repo, env: testEnv(), out: () => {}, err: () => {}, processCheck: () => "outside" })).toBe(0);
    await terminal("pause");
    await typed(l, ["supervise", "--child"], async () => {
      const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
      const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), chat: { client, ownerId: "me" }, pollMs: 0, watchMs: 0, log: () => {} });
      try {
        await act({
          daemon,
          l,
          client,
          counts: () => {
            const { Decisions, "Questions answered": answered, "Answers changed later": changed, "Ledger records": records } = owner(reportOf(l.file));
            return [Decisions, answered, changed, records].map(Number);
          },
          press: async (button, ...ids) => {
            await daemon.projects[0]!.bot!.sync();
            return Promise.all(ids.map((id) => client.press(l.getQuestion(id)!.discord_message_id!, `q:${id}:${button}`, "me")));
          },
          inTerminal: async (...argv) => {
            await terminal(...argv);
            return l.listQuestions("open").find((q) => q.agent_id === "terminal:confirm")!.id;
          },
        });
      } finally {
        await daemon.stop();
      }
    });
  }
  const card = (l: Ledger, run: string) => l.askQuestion({ text: `Run ${run}?`, kind: "action", run, recommend: "run", why: "x" }).id;

  it("through the real Discord bot under `orchid supervise`: a press, a changed answer, and a command run from its card are each one decision", () =>
    supervised(async ({ l, client, counts, press, inTerminal }) => {
      // The pause typed before the start.
      expect(counts()).toEqual([1, 0, 0, 1]);
      const name = ask(l, "Which name?");
      await press("o0", name);
      expect(counts()).toEqual([2, 1, 0, 3]);
      // The same question answered another way: its decision, revised.
      await client.command("answer", "me", { id: name, text: "b" });
      expect(counts()).toEqual([2, 1, 1, 4]);
      // An owner command run from its card: the command's permission, what it did, the run and the answer with its own.
      l.addTask({ id: "T1", title: "Parse", status: "inbox" });
      await press("run", card(l, "task promote T1"));
      expect(l.getTask("T1")!.status).toBe("planned");
      expect(counts()).toEqual([3, 2, 1, 9]);
      // An answer typed in a terminal and confirmed on its card answers two questions with one decision.
      const colour = ask(l, "Which colour?");
      await press("run", await inTerminal("question", "answer", String(colour), "a"));
      expect(l.getQuestion(colour)).toMatchObject({ status: "answered", answer: "a" });
      expect(counts()).toEqual([4, 4, 1, 14]);
    }));

  it("through the real Discord bot: Run pressed on four cards at once is four decisions, and a confirmation that was refused does not swallow the next answer", () =>
    supervised(async ({ l, counts, press, inTerminal }) => {
      for (const id of ["T1", "T2"]) l.addTask({ id, title: "Parse", status: "inbox" });
      await press("run", ...["task promote T1", "task promote T2", "network allow docs.example.com", "network allow api.example.com"].map((run) => card(l, run)));
      expect(l.listQuestions("open")).toEqual([]);
      expect(counts()).toEqual([5, 4, 0, 21]);
      // Answered on its own card before the typed answer is confirmed: the command is let through, then refused.
      const [name, colour] = [ask(l, "Which name?"), ask(l, "Which colour?")];
      const confirm = await inTerminal("question", "answer", String(name), "a");
      await press("o1", name);
      await press("run", confirm);
      expect(l.getQuestion(confirm)!.status).toBe("open");
      expect(counts()).toEqual([7, 5, 0, 25]);
      await press("o0", colour);
      expect(counts()).toEqual([8, 6, 0, 27]);
    }));

  it("through the real Discord bot: each slash command is one decision with what Orchid did to carry it out", () =>
    supervised(async ({ l, client, counts }) => {
      l.setSetting("usage.window.seven_day", JSON.stringify({ status: "allowed", utilization: 0.5, window: "seven_day", resetsAt: Date.now() + 86_400_000, at: new Date().toISOString(), from: "test" }));
      const seen = [];
      for (const [command, options] of [["resume"], ["usage", { set: "free" }], ["usage", { set: "paced" }], ["idle"], ["resume"], ["pause"], ["resume"], ["pause"]] as const) {
        await client.command(command, "me", options);
        const [decisions, , , records] = counts();
        seen.push([decisions, records]);
      }
      expect(seen).toEqual([[2, 2], [3, 4], [4, 6], [5, 7], [6, 8], [7, 10], [8, 11], [9, 13]]);
    }));

  it("through the real Discord bot: a pause or resume sent again, which changes nothing, is no decision", () =>
    supervised(async ({ client, counts }) => {
      await client.command("resume", "me");
      const [start] = counts();
      const seen = [];
      for (const command of ["resume", "pause", "pause", "resume", "resume", "pause"]) {
        await client.command(command, "me");
        seen.push(counts()[0]! - start!);
      }
      expect(seen).toEqual([0, 1, 1, 2, 2, 3]);
    }));

  it.each([["pause", "paused"], ["resume", "running"]] as const)("the owner's /%s stands, and is no decision, where someone else had just written the same: Orchid stays %s", (command, state) =>
    supervised(async ({ l, client, counts, daemon }) => {
      const supervisor = daemon.projects[0]!.supervisor!;
      await client.command(command === "pause" ? "resume" : "pause", "me");
      daemon.checkOwners();
      const [start] = counts();
      // Not through the ledger: a write this process makes counts as the owner's.
      l.db.exec(command === "pause" ? "INSERT INTO kv (key, value) VALUES ('paused', '1')" : "DELETE FROM kv WHERE key = 'paused'");
      await supervisor.noticePause();
      await vi.waitFor(() => expect(supervisor.state).toBe(state));
      await client.command(command, "me");
      daemon.checkOwners();
      await supervisor.noticePause();
      expect(supervisor.state).toBe(state);
      expect(isPaused(l)).toBe(command === "pause");
      expect(counts()[0]).toBe(start);
    }));

  it("a pause or resume the owner never asked for, followed before the watch looks, is still put back", () =>
    supervised(async ({ l, client, daemon }) => {
      const supervisor = daemon.projects[0]!.supervisor!;
      const paused = () => l.db.exec("INSERT INTO kv (key, value) VALUES ('paused', '1')");
      const resumed = () => l.db.exec("DELETE FROM kv WHERE key = 'paused'");
      for (const [asked, forge, state] of [["resume", paused, "running"], ["pause", resumed, "paused"]] as const) {
        await client.command(asked, "me");
        daemon.checkOwners();
        forge();
        await supervisor.noticePause();
        daemon.checkOwners();
        await supervisor.noticePause();
        await vi.waitFor(() => expect(supervisor.state).toBe(state));
        expect(isPaused(l)).toBe(asked === "pause");
      }
    }));

  it("through the real Discord bot: a pause typed in a terminal and confirmed on its card is one decision", () =>
    supervised(async ({ l, client, counts, press, inTerminal }) => {
      await client.command("resume", "me");
      const [before, , , records] = counts();
      await press("run", await inTerminal("pause"));
      expect(l.getSetting("paused")).toBe("1");
      expect(counts()[0]).toBe(before! + 1);
      expect(counts()[3]! - records!).toBeGreaterThan(3);
    }));

  it("an action card whose command failed, then ran, is one decision; an inbox click is its own", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    const q = l.askQuestion({ text: "Open web?", kind: "action", run: "stream open web --force", recommend: "run", why: "x" });
    for (const code of [1, 0]) pressRun(l, q, code, "force");
    l.answerQuestion(q.id, "Done", OWNER);
    l.logEvent("task.promoted", { task: "T2", via: "discord" }, DISCORD_OWNER_LABEL);
    l.logEvent("task.dropped", { task: "T3", via: "discord" }, DISCORD_OWNER_LABEL);
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "3", "Decisions by kind": "question.answered 1, task.dropped 1, task.promoted 1", "Ledger records": "7" });
    // The same command on a later card, whose run failed before it asked for anything.
    pressRun(l, l.askQuestion({ text: "Open web again?", kind: "action", run: "stream open web --force", recommend: "run", why: "x" }), 1);
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "4", "Decisions by kind": "owner.action 1, question.answered 1, task.dropped 1, task.promoted 1", "Ledger records": "8" });
  });

  it("commands that interleave in two terminals are two decisions, and one typed in a terminal is not the later card's whose run failed before it asked", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    const [one, two] = ["one", "two"].map((name) => ["stream", "update", name, "--status", "merged", "--force"]);
    for (const action of ["stream.merged", "force"]) for (const argv of [one!, two!]) permit(l, argv, action);
    for (const stream of ["one", "two"]) l.logEvent("gate.forced", { gate: "pr_links", stream }, "cli");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "2", "Decisions by kind": "stream.merged 2", "Ledger records": "6" });
    pressRun(l, l.askQuestion({ text: "Record one as merged?", kind: "action", run: one!.join(" "), recommend: "run", why: "x" }), 1);
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "3", "Decisions by kind": "owner.action 1, stream.merged 2", "Ledger records": "7" });
  });

  it("settings one Discord press changed are one decision, a poll closed in the same press stays its own, and dashboard numbers reused by a later run are new ones", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    const applied = (interaction: string, what: string) => l.logEvent("authority.owner_applied", { what, interaction, via: "x" }, "supervisor");
    const [card, poll] = [ask(l, "Which name?"), ask(l, "Which day?")];
    for (const id of [card, poll]) {
      if (id === poll) l.logEvent("question.poll_closed", { id, answer: "a", voted: true, why: "deadline", counts: [1, 0] });
      l.answerQuestion(id, "a", OWNER);
      applied("i-1", `question:${id}`);
    }
    applied("i-1", "setting:purpose");
    applied("i-1", "setting:intent:purpose");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "2", "Ledger records": "4" });
    l.startSession("s1", "startup");
    applied("dashboard:1", "setting:idle");
    l.endSession("s1", "stop");
    // Started again while paused, so with no session yet.
    applied("dashboard:1", "setting:paused");
    l.startSession("s2", "startup");
    applied("dashboard:1", "setting:idle");
    applied("dashboard:1", "setting:idle.hours.override");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "5", "Ledger records": "8" });
    // The dashboard turned off and on again while Orchid runs: its numbers start over with no session between.
    applied("dashboard:1", "setting:idle");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "6", "Ledger records": "9" });
  });

  it("a poll that fell due and closed in a press that only changed a setting is a decision beside it", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file);
    const poll = ask(l, "Which day?");
    l.logEvent("question.poll_closed", { id: poll, answer: "a", voted: true, why: "deadline", counts: [1, 0] });
    l.answerQuestion(poll, "a", OWNER);
    l.logEvent("authority.owner_applied", { what: `question:${poll}`, interaction: "i-1", via: "x" }, "supervisor");
    l.logEvent("authority.owner_applied", { what: "setting:paused", interaction: "i-1", via: "x" }, "supervisor");
    expect(owner(reportOf(file))).toMatchObject({ Decisions: "2", "Decisions by kind": "question.answered 1, setting 1", "Ledger records": "2" });
  });
});

describe("a planned stop is told from a crash (#711)", () => {
  const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  /** A supervised project with one worker that is mid-turn. */
  async function working() {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner((_m, s) => (s.options.env.ORCHID_ROLE === "worker" ? new Promise(() => {}) : undefined));
    mkdirSync(worktreesRoot(repo), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "feat/s1", path.join(worktreesRoot(repo), "s1"));
    project.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: realpathSync.native(path.join(worktreesRoot(repo), "s1")), status: "queued" });
    const start = async () => {
      const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 60_000, restartDelayMs: 5, pluginDir: path.resolve("plugin") });
      await supervisor.start();
      await settle();
      return supervisor;
    };
    const supervisor = await start();
    await supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await settle();
    return { ledger: project.ledger, runner, start, supervisor, endings: () => harness(reportOf(project.ledger.file)) };
  }

  it("a worker cut off by Orchid's own stop is a planned stop once the next start settles it", async () => {
    const t = await working();
    await t.supervisor.stop();
    await t.start();
    expect(t.ledger.getAgent("w1")!.status).toBe("abandoned");
    expect(t.endings()).toMatchObject({ Crashes: "0", "Workers failed": "0", "Planned stops": "1", "Unknown endings": "0" });
  });

  it("with no stop on record, the worker and the orchestrator the next start finds are unknown endings, not planned and not crashes", async () => {
    const t = await working();
    await t.start();
    expect(t.ledger.getAgent("w1")!.status).toBe("abandoned");
    expect(t.endings()).toMatchObject({ Crashes: "0", "Workers failed": "0", "Planned stops": "0", "Unknown endings": "2" });
  });

  it("an orchestrator and a worker that die while Orchid runs are genuine failures", async () => {
    const t = await working();
    const [orchestrator, worker] = t.runner.sessions;
    worker!.crash();
    await settle();
    orchestrator!.crash();
    await vi.waitFor(() => expect(t.runner.sessions).toHaveLength(3), 5000);
    expect(t.endings()).toMatchObject({ Crashes: "1", "Workers failed": "1", "Planned stops": "0", "Unknown endings": "0" });
  });

  it("an orchestrator that dies in its first turn is a crash once Orchid set out to restart it, even if you stop Orchid before it does", async () => {
    const project = testProject(tempRepo());
    const runner = new FakeSessionRunner(() => new Promise(() => {}));
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 60_000, restartDelayMs: 60_000, pluginDir: path.resolve("plugin") });
    await supervisor.start();
    await settle();
    runner.sessions[0]!.crash();
    await settle();
    await supervisor.stop();
    expect(harness(reportOf(project.ledger.file))).toMatchObject({ Crashes: "1", "Unknown endings": "0" });
  });

  it("a blocked worker a usage limit cut off is an unknown ending when Orchid is stopped later; one started after the limit is a planned stop", async () => {
    const t = await working();
    t.ledger.updateAgent("w1", { status: "blocked" });
    t.runner.sessions[0]!.emit({ type: "turn_end", ok: false, rateLimited: true });
    await vi.waitFor(() => expect(t.supervisor.status().state).toBe("limited"), 5000);
    await t.supervisor.resume();
    await t.supervisor.stop();
    const next = await t.start();
    expect(t.ledger.getAgent("w1")!.status).toBe("abandoned");
    expect(t.endings()).toMatchObject({ Crashes: "0", "Workers failed": "0", "Planned stops": "0", "Unknown endings": "1" });
    t.ledger.registerAgent({ id: "w2", role: "worker", worktree_path: t.ledger.getAgent("w1")!.worktree_path!, status: "queued" });
    await next.startWorker({ agent: "w2", type: "orchid:implementer", prompt: "Do it." });
    await next.stop();
    await t.start();
    expect(t.endings()).toMatchObject({ Crashes: "0", "Workers failed": "0", "Planned stops": "1", "Unknown endings": "1" });
  });

  it("either sign that Orchid saw an orchestrator die makes it a crash: the size it last recorded, or the restart it caused", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file, { actor: "supervisor" });
    l.startSession("no-size-yet", "startup");
    l.endSession("no-size-yet", "crash");
    // The owner's own Claude Code session, begun before Orchid's restart, explains nothing.
    testLedger(file, { actor: "cli" }).startSession("mine", "startup");
    l.startSession("not-restarted", "crash");
    l.endSession("not-restarted", "crash", 90_000);
    l.startSession("found-open", "startup");
    l.endSession("found-open", "crash");
    l.startSession("after-it", "startup");
    expect(harness(reportOf(file))).toMatchObject({ Crashes: "2", "Unknown endings": "1" });
  });

  it("a stop recorded by another session, or before the orchestrator started again, does not make a lost worker's ending planned", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file, { actor: "supervisor" });
    const lost = (session: string) => {
      l.ensureSession(session);
      l.endSession(session, "crash");
      l.logEvent("worker.ended", { agent: session, session, ok: false, error: "the daemon that ran it stopped", was: "running" }, "supervisor");
    };
    l.startSession("s1", "startup");
    l.endSession("s1", "stop");
    l.startSession("s2", "startup");
    lost("w1");
    l.endSession("s2", "limit");
    lost("w2");
    // The owner's own Claude Code session in the project, recorded by its hooks.
    const hooks = testLedger(file, { actor: "cli" });
    hooks.startSession("mine", "startup");
    hooks.endSession("mine", "stop");
    lost("w3");
    // One of theirs still open when Orchid starts again is marked crashed: not a worker Orchid's stop cut off.
    hooks.startSession("left-open", "startup");
    l.startSession("s3", "startup");
    l.endSession("s3", "stop");
    l.endSession("left-open", "crash");
    expect(harness(reportOf(file))).toMatchObject({ Crashes: "0", "Workers failed": "0", "Planned stops": "0", "Unknown endings": "4" });
  });

  /** What an older Orchid's supervisor recorded of a worker: it started, and how it ended if it did. */
  const older = (l: Ledger) => ({
    started: (session: string) => {
      l.ensureSession(session);
      l.logEvent("worker.started", { agent: session, session }, "supervisor");
    },
    ended: (session: string, ok: boolean) => l.logEvent("worker.ended", { agent: session, session, ok }, "supervisor"),
  });

  it("a worker lost when Orchid was killed is not a planned stop because a later run, which left it unsettled, was stopped (v0.6.2)", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file, { actor: "supervisor" });
    l.startSession("s1", "startup");
    older(l).started("w1");
    // Killed. The next start settles the orchestrator's session only.
    l.endSession("s1", "crash");
    l.startSession("s2", "startup");
    older(l).started("w2");
    l.endSession("s2", "stop");
    // Upgraded: this start settles both workers.
    for (const w of ["w1", "w2"]) l.endSession(w, "crash");
    expect(harness(reportOf(file))).toMatchObject({ Crashes: "0", "Workers failed": "0", "Planned stops": "1", "Unknown endings": "2" });
  });

  it("a worker that had ended before Orchid stopped was not cut off, though its session is closed as a crash later (v0.5)", () => {
    const file = path.join(tempDir(), "orchid.db");
    const l = testLedger(file, { actor: "supervisor" });
    const w = older(l);
    l.startSession("s1", "startup");
    for (const id of ["done", "failed", "again"]) w.started(id);
    w.ended("done", true);
    w.ended("failed", false);
    w.ended("again", true);
    // Given more to do, and at it when Orchid was stopped.
    w.started("again");
    l.endSession("s1", "stop");
    for (const id of ["done", "failed", "again"]) l.endSession(id, "crash");
    expect(harness(reportOf(file))).toMatchObject({ Crashes: "0", "Workers failed": "1", "Planned stops": "1", "Unknown endings": "0" });
  });
});
