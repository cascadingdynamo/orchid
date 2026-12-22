import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { CONFIG_FILE, DEFAULT_CONFIG, loadConfig } from "../../src/config.js";
import { startDaemon, type Daemon } from "../../src/daemon.js";
import { projectView } from "../../src/dashboard-view.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Links } from "../../src/discord/links.js";
import { waitingItems, waitingText } from "../../src/discord/waiting.js";
import { gitsStarted } from "../../src/git/process.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { OWNER_STATE_SETTING, holdShort, keepOwnerState, ownerState, ownerWaiting, ownerStateOf, type StateInput } from "../../src/owner/snapshot.js";
import { unbuiltText, type WaitingEntry } from "../../src/owner/waiting.js";
import { workSummary } from "../../src/schedule/summary.js";
import { noteBuilt } from "../../src/streams/local-land.js";
import type { Budget } from "../../src/streams/usage.js";
import { noteToolCall } from "../../src/streams/worker-status.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempRepo, testEnv } from "../helpers.js";
import { budget } from "../time-budget.js";
import { FIXTURES, NOW } from "./fixtures.js";

/**
 * The owner's state (#539): the supervise window, `orchid status`, the dashboard and Discord print
 * one builder's line (src/owner/snapshot.ts), never the supervisor's process state.
 */

const q = (id: number, title: string) => ({ key: `q:${id}`, kind: "question", title, question: { id } }) as unknown as WaitingEntry;
const base: StateInput = { paused: false, idle: null, supervisor: { state: "running" }, running: true, turnActive: false, agentsRunning: 0, waiting: [] };
const DISCORD_OWNER = "owner-1";
const IDLE = "Idle: no work is in progress and nothing needs you.";

async function waitFor(cond: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** `orchid status`'s first line in `root`, as the owner runs it. */
async function statusLine(root: string, supervision?: { running: boolean }): Promise<string> {
  const out: string[] = [];
  const deps = { cwd: root, env: testEnv(), out: (t: string) => out.push(t), err: () => {}, ...(supervision ? { supervision: () => ({ ...supervision, pid: process.pid }) as never } : {}) };
  expect(await runCli(["status", "--no-reconcile"], deps)).toBe(0);
  return out[0]!.trimEnd();
}

/** A daemon on a fresh project, its first turn over; `chat` adds the Discord bot. */
async function daemonOn(o: { chat?: FakeChatClient; before?: (root: string) => void } = {}): Promise<{ daemon: Daemon; root: string; lines: string[]; ledger: Ledger; window: () => string | undefined }> {
  const root = tempRepo();
  o.before?.(root);
  const lines: string[] = [];
  const daemon = await startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, questionMs: 0, log: (t) => lines.push(t), ...(o.chat ? { chat: { client: o.chat, ownerId: DISCORD_OWNER } } : {}) });
  const sup = daemon.projects[0]!.supervisor!;
  await waitFor(() => !sup.status().turnActive, "the first turn to end");
  return { daemon, root, lines, ledger: daemon.projects[0]!.project.ledger, window: () => lines.filter((l) => l.startsWith("[app] state: ")).at(-1)?.replace("[app] state: ", "") };
}

const CHANS = { inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" };

/** A stream Web whose one task is done; with `built`, the commit its checks passed on. */
function finishWeb(ledger: Ledger, built?: string, branch?: string): void {
  ledger.addStream({ id: "web", display_name: "Web", lane: "feature", ...(branch ? { branch } : {}) });
  ledger.addTask({ id: "W1", title: "Page", stream_id: "web", status: "done" });
  if (built) noteBuilt(ledger, "web", built, "W1");
}

/** What every surface says after a sync and a look: the window, `orchid status`, the dashboard, the presence, the pin, and the last merge post. */
async function surfaces(o: { daemon: Daemon; root: string; ledger: Ledger; window: () => string | undefined }, client: FakeChatClient) {
  const r = o.daemon.projects[0]!;
  await r.bot!.sync();
  o.daemon.tellState();
  const owner = ownerState({ ledger: o.ledger, root: o.root, config: loadConfig(o.root), supervisor: r.supervisor });
  return {
    owner,
    window: o.window(),
    status: await statusLine(o.root),
    dashboard: projectView({ name: "app", root: o.root, ledger: o.ledger, config: loadConfig(o.root), supervisor: r.supervisor }, Date.now()).waiting.map((w) => w.key),
    presence: client.statuses.at(-1),
    pin: o.ledger.getSetting("discord.waitingText")!,
    post: client.sent.filter((m) => m.channelId === "o" && m.content.includes("waits to be merged")).at(-1),
  };
}

describe("ownerStateOf: five states, each beside its counterpart", () => {
  it("says Waiting on you with the count and the question's number while nothing runs, and Working while a turn runs", () => {
    const waiting = [q(7, "Ship the site?")];
    expect(ownerStateOf({ ...base, waiting })).toMatchObject({ state: "waiting", line: 'Waiting on you (1): question #7 "Ship the site?".', short: "Waiting on you (1)", waitingCount: 1 });
    expect(ownerStateOf({ ...base, waiting, turnActive: true })).toMatchObject({ state: "working", line: "Working: the orchestrator is mid-turn. 1 thing waits on you." });
    expect(ownerStateOf({ ...base, waiting: [...waiting, q(8, "Name?")], agentsRunning: 2 }).line).toBe("Working: 2 workers work. 2 things wait on you.");
    expect(ownerStateOf({ ...base, waiting: [...waiting, q(8, "Name?")] }).line).toBe('Waiting on you (2): question #7 "Ship the site?", and 1 more.');
    // A checkpoint and fresh session is work, not Idle.
    expect(ownerStateOf({ ...base, supervisor: { state: "clearing" } }).line).toBe("Working: the orchestrator is starting a fresh session.");
  });

  it("says Idle when nothing runs and nothing waits, and Paused or Blocked before anything else, with the cause", () => {
    expect(ownerStateOf(base)).toMatchObject({ state: "idle", line: IDLE });
    expect(ownerStateOf({ ...base, running: false, supervisor: undefined }).line).toBe("Idle: Orchid is not running here; `orchid supervise` starts it.");
    expect(ownerStateOf({ ...base, idle: { maintenance: false, reason: "Idle outside working hours; work starts again Mon 09:00." } }).line).toBe("Idle: outside working hours; work starts again Mon 09:00.");
    const waiting = [q(7, "Ship?")];
    expect(ownerStateOf({ ...base, paused: true, turnActive: true, waiting }).line).toBe("Paused: the owner paused Orchid, so nothing new starts. 1 thing waits on you.");
    expect(ownerStateOf({ ...base, supervisor: { state: "halted", haltReason: "Claude Code has no sandbox here.\nFix it." }, turnActive: true, waiting })).toMatchObject({ state: "blocked", line: "Blocked: Claude Code has no sandbox here. 1 thing waits on you.", short: "Blocked: halted" });
    expect(ownerStateOf({ ...base, supervisor: { state: "limited", limit: { resumeAt: "2026-12-10T14:00:00.000Z" } } })).toMatchObject({ line: "Blocked: usage limit reached; work resumes at 14:00 UTC.", short: "Usage limit until 14:00 UTC" });
    expect(ownerStateOf({ ...base, setupProblem: "The `claude` CLI is not on PATH." })).toMatchObject({ state: "blocked", short: "Blocked: setup" });
    // Ready work held back by usage pacing is Blocked with the hold's words; with nothing held it is Idle.
    expect(ownerStateOf({ ...base, usageHold: () => ({ reason: "92% of the weekly limit is used: no new streams until Mon 09:00.", short: "Blocked: usage pacing" }) })).toMatchObject({ state: "blocked", line: "Blocked: 92% of the weekly limit is used: no new streams until Mon 09:00.", short: "Blocked: usage pacing" });
    expect(ownerStateOf({ ...base, usageHold: () => undefined }).line).toBe(IDLE);
  });
});

describe("a usage hold names its limit, and counts the work the orchestrator picks up next", () => {
  it("says which limit in plain words", () => {
    const short = (hold: object) => holdShort({ hold } as unknown as Budget);
    expect([{ kind: "pace" }, { kind: "hard" }, { kind: "limited" }, { kind: "limited", apiBudget: true }].map(short)).toEqual(["Blocked: usage pacing", "Blocked: usage hard limit", "Blocked: usage limit", "Blocked: API budget"]);
  });

  it("is Blocked by a usage limit with a paused task no worker holds (a crashed worker's, given back), and not when its paused worker still holds it", () => {
    const f = FIXTURES.empty!();
    const sup = { state: "running", status: () => ({ context: null, limit: null }) };
    f.ledger.setSetting("usage.limit", JSON.stringify({ resumeAt: NOW + 3_600_000 }));
    f.ledger.addTask({ id: "T1", title: "Parser", status: "paused" });
    expect(ownerState({ ledger: f.ledger, root: f.root, config: f.config, supervisor: sup }, NOW)).toMatchObject({ state: "blocked", short: "Blocked: usage limit" });
    // A limit pause leaves the task with its worker, paused too: no worker works, and nothing is picked up.
    f.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", status: "paused" });
    f.ledger.updateTask("T1", { owner_agent: "w1" });
    expect(ownerState({ ledger: f.ledger, root: f.root, config: f.config, supervisor: sup }, NOW)).toMatchObject({ state: "idle", workersWorking: 0 });
  });
});

describe("every surface prints the one owner state (#539)", () => {
  it("guard: with one open question and no ready task, the window, `orchid status`, the dashboard and Discord's pin all say waiting on you (1) and name question #1; after the answer, none does", async () => {
    const { daemon, root, lines, ledger, window } = await daemonOn();
    try {
      const sup = daemon.projects[0]!.supervisor!;
      // The supervisor's own state stays "running" throughout: the window never prints it.
      expect(sup.state).toBe("running");
      const ask = ledger.askQuestion({ text: "Ship the site?\nDetails.", recommend: "approve", why: "The checks pass." });
      daemon.tellState();
      const line = `Waiting on you (1): question #${ask.id} "Ship the site?".`;
      expect(window()).toBe(line);
      expect(lines.some((l) => /state: running/.test(l))).toBe(false);
      expect(await statusLine(root)).toBe(`State: ${line}`);
      const view = projectView({ name: "app", root, ledger, config: loadConfig(root), supervisor: sup }, Date.now());
      expect(view.owner).toBe(line);
      expect(view.waiting.map((w) => w.key)).toEqual([`q:${ask.id}`]);
      const links = new Links({ messageUrl: (c, m) => `https://discord.test/${c}/${m}` });
      expect(waitingText(waitingItems(ownerWaiting({ ledger, root, config: loadConfig(root) }), ledger, links, "inbox", "orch"), "")).toBe(`**Waiting on you** · 1\n1. Approve or reject: Ship the site? (#${ask.id}, <t:${Math.floor(Date.parse(ask.created_at) / 1000)}:R>)`);

      // Its counterpart: answered, nothing waits, and every surface says so.
      ledger.answerQuestion(ask.id, "Approved", OWNER);
      await waitFor(() => !sup.status().turnActive, "the answer's turn to end");
      daemon.tellState();
      expect(window()).toBe(IDLE);
      expect(await statusLine(root)).toBe(`State: ${IDLE}`);
      expect(projectView({ name: "app", root, ledger, config: loadConfig(root), supervisor: sup }, Date.now()).owner).toBe(IDLE);
      expect(waitingText(waitingItems(ownerWaiting({ ledger, root, config: loadConfig(root) }), ledger, links, "inbox", "orch"), "")).toMatch(/· 0\nNothing needs you/);
      // A look with nothing changed prints nothing again.
      const before = lines.length;
      daemon.tellState();
      expect(lines.length).toBe(before);
    } finally {
      await daemon.stop();
    }
    // Orchid stopped: `orchid status` reads the ledger itself, and says Orchid is not running.
    expect(await statusLine(root)).toBe("State: Idle: Orchid is not running here; `orchid supervise` starts it.");
  });

  it("guard: a worker that asked and did nothing since waits on the owner; the same worker after a tool call works", async () => {
    const { daemon, root, ledger, window } = await daemonOn();
    try {
      ledger.addTask({ id: "T1", title: "Add sum.js" });
      ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", status: "running" });
      const ask = ledger.askQuestion({ agent_id: "w1", text: "Which file?", options: ["a.js", "b.js"], recommend: "a.js", why: "It exists." });
      daemon.tellState();
      expect(window()).toBe(`Waiting on you (1): question #${ask.id} "Which file?".`);
      expect(await statusLine(root)).toBe(`State: ${window()}`);
      await new Promise((r) => setTimeout(r, 5));
      // It went on without the answer: a tool call newer than its question (a heartbeat, no event).
      noteToolCall(ledger, "w1", "Read", { file_path: "a.js" });
      daemon.tellState();
      expect(window()).toBe("Working: 1 worker works. 1 thing waits on you.");
      expect(await statusLine(root)).toBe("State: Working: 1 worker works. 1 thing waits on you.");
    } finally {
      await daemon.stop();
    }
  });

  it("guard: each surface's words for a fixture are ownerState's line and count (the window, orchid status, the dashboard, Discord's /orchid status, summary and presence)", async () => {
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const { daemon, root, ledger, window } = await daemonOn({ chat: client });
    try {
      const r = daemon.projects[0]!;
      const fixtures: [string, () => void | Promise<void>][] = [
        ["nothing waits", () => {}],
        ["one question", () => void ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." })],
        ["a question and a blocked task", () => void (ledger.addTask({ id: "T9", title: "Parser" }), ledger.updateTask("T9", { status: "blocked" }))],
        // A worker whose agent row says running, which asked and has done nothing since: it does not work.
        ["a worker that asked and did nothing since", () => {
          ledger.addTask({ id: "T1", title: "Add sum.js" });
          ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", status: "running" });
          ledger.askQuestion({ agent_id: "w1", text: "Which file?", options: ["a.js", "b.js"], recommend: "a.js", why: "It exists." });
        }],
        // The owner's /orchid pause, the way a pause is made (a "paused" setting written by anyone else is put back).
        ["paused, with both still waiting", async () => void (await client.command("pause", DISCORD_OWNER))],
      ];
      for (const [name, make] of fixtures) {
        await make();
        const owner = ownerState({ ledger, root, config: loadConfig(root), supervisor: r.supervisor });
        daemon.tellState();
        expect(window(), name).toBe(owner.line);
        expect(await statusLine(root), name).toBe(`State: ${owner.line}`);
        expect(projectView({ name: "app", root, ledger, config: loadConfig(root), supervisor: r.supervisor }, Date.now()).owner, name).toBe(owner.line);
        expect((await client.command("status", DISCORD_OWNER))[0]!.split("\n")[0], name).toBe(`State: ${owner.line}`);
        expect(r.bot!.summaryLine(), name).toContain(`${owner.line} 0 stream(s), ${owner.workersWorking} worker(s) working.`);
        if (name.startsWith("a worker")) expect([owner.workersWorking, ledger.getAgent("w1")?.status], name).toEqual([0, "running"]);
        await r.bot!.sync();
        const presence = client.statuses.at(-1)!;
        const lead = owner.state === "paused" ? "Paused · " : "";
        expect(presence, name).toBe(owner.waitingCount ? `${lead}${owner.waitingCount} waiting on you` : "Nothing to do");
        // The pinned "Waiting on you" counts and lists the same things (its header, one line per item).
        const pin = ledger.getSetting("discord.waitingText")!;
        expect(pin.split("\n")[0], name).toBe(`**Waiting on you** · ${owner.waitingCount}`);
        expect(pin.split("\n").filter((l) => /^\d+\. /.test(l)), name).toHaveLength(owner.waitingCount);
        if (owner.waitingCount > 1) expect(pin, name).toContain("**Parser** (T9) is blocked");
      }
    } finally {
      await daemon.stop();
    }
  });

  it("guard: a finished stream the owner does not land waits on no one; one the owner lands names the post that went up, on every surface", async () => {
    // Hand mode: a remote and a forge, no CI. The orchestrator merges its PR, so it waits on no one.
    const hand = new FakeChatClient(CHANS, ["tasks"]);
    const h = await daemonOn({ chat: hand, before: (root) => {
      execFileSync("git", ["remote", "add", "origin", "https://example.invalid/demo.git"], { cwd: root });
      writeFileSync(path.join(root, CONFIG_FILE), JSON.stringify({ github: { repo: "me/demo" } }));
    } });
    try {
      finishWeb(h.ledger, "1111111111111111111111111111111111111111");
      const s = await surfaces(h, hand);
      expect(s.post?.content).toContain("the orchestrator merges its PR");
      expect(s.owner.waiting.map((e) => e.key)).toEqual([]);
      expect([s.window, s.status, s.dashboard, s.presence, s.pin.split("\n")[0]]).toEqual([IDLE, `State: ${IDLE}`, [], "Nothing to do", "**Waiting on you** · 0"]);
    } finally {
      await h.daemon.stop();
    }

    // Local landing with no commit whose checks passed (finished before v0.6.3 kept one): it can't merge yet, and the owner is told why and the moves that make one, as `orchid stream merge` says.
    const unbuilt = new FakeChatClient(CHANS, ["tasks"]);
    const u = await daemonOn({ chat: unbuilt });
    try {
      finishWeb(u.ledger);
      const s = await surfaces(u, unbuilt);
      expect(s.post?.content).toContain("Orchid can't merge it yet");
      const why = unbuiltText(u.ledger, "web");
      expect(why).toContain("`orchid task update W1 --status ready`");
      expect(s.post?.content).toContain(why);
      const line = `Waiting on you (1): stream Web is not merged yet (${why.replace(/\.$/, "")}).`;
      expect([s.window, s.status, s.dashboard, s.presence]).toEqual([line, `State: ${line}`, ["merge:web"], "1 waiting on you"]);
      expect(s.pin).toContain(`1. **Web** is not merged yet: ${why} ([its post](<${unbuilt.messageUrl("o", s.post!.id)}>)`);
    } finally {
      await u.daemon.stop();
    }

    // Its counterpart, local landing with a built commit: the owner's to merge, and the pin links the ✅ post that went up.
    const local = new FakeChatClient(CHANS, ["tasks"]);
    const l = await daemonOn({ chat: local });
    try {
      // A post Discord does not take is not marked offered, and is tried again only after a wait (2 s, doubling).
      local.failSends = true;
      finishWeb(l.ledger, "1111111111111111111111111111111111111111");
      const bot = l.daemon.projects[0]!.bot!;
      await bot.sync();
      expect(l.ledger.getSetting("merge.offered:web")).toBeUndefined();
      local.failSends = false;
      await bot.sync();
      expect(local.sent.some((m) => m.content.includes("waits to be merged")), "tried again before the wait").toBe(false);
      await new Promise((r) => setTimeout(r, 2100));
      const s = await surfaces(l, local);
      expect(s.post?.content).toContain("React ✅ and Orchid merges commit 1111111");
      const line = "Waiting on you (1): stream Web waits for your merge.";
      expect([s.window, s.status, s.dashboard, s.presence]).toEqual([line, `State: ${line}`, ["merge:web"], "1 waiting on you"]);
      expect(s.pin).toContain(`1. React ✅ to merge **Web** ([post](<${local.messageUrl("o", s.post!.id)}>)`);
    } finally {
      await l.daemon.stop();
    }
  });

  it("guard: a merge the owner ✅'d that is held on the owner waits on the owner, naming why, on every surface; one held on the stream waits on no one", async () => {
    for (const who of ["owner", "stream"] as const) {
      const client = new FakeChatClient(CHANS, ["tasks"]);
      const d = await daemonOn({ chat: client });
      try {
        const { root, ledger } = d;
        git(root, "checkout", "-q", "-b", "orchid/web");
        writeFileSync(path.join(root, "web.txt"), "web\n");
        git(root, "add", ".");
        git(root, "commit", "-q", "-m", "web");
        let sha = git(root, "rev-parse", "HEAD").trim();
        git(root, "checkout", "-q", "main");
        if (who === "stream") {
          // The commit its checks passed on is no longer on its branch: the stream's to fix.
          git(root, "checkout", "-q", "-b", "other");
          writeFileSync(path.join(root, "other.txt"), "other\n");
          git(root, "add", ".");
          git(root, "commit", "-q", "-m", "other");
          sha = git(root, "rev-parse", "HEAD").trim();
          git(root, "checkout", "-q", "main");
        } else mkdirSync(path.join(root, ".git", "rebase-merge"));
        finishWeb(ledger, sha, "orchid/web");
        const bot = d.daemon.projects[0]!.bot!;
        await bot.sync();
        const offer = client.sent.filter((m) => m.content.includes("React ✅")).at(-1)!;
        await client.react(offer.id, "✅", DISCORD_OWNER);
        const s = await surfaces(d, client);
        expect(ledger.getStream("web")!.status, who).not.toBe("merged");
        if (who === "stream") {
          expect([s.window, s.status, s.dashboard, s.presence, s.pin.split("\n")[0]]).toEqual([IDLE, `State: ${IDLE}`, [], "Nothing to do", "**Waiting on you** · 0"]);
          continue;
        }
        const alert = client.sent.filter((m) => m.channelId === "a" && m.content.includes("is not merged yet")).at(-1)!;
        expect(alert.content).toContain("You are in the middle of a Git rebase");
        const line = "Waiting on you (1): stream Web is not merged yet (You are in the middle of a Git rebase. Finish or abort it; Orchid retries the merge on its next landing check while it runs).";
        expect([s.owner.line, s.window, s.status, s.dashboard, s.presence]).toEqual([line, line, `State: ${line}`, ["merge:web"], "1 waiting on you"]);
        expect(s.pin).toContain(`1. **Web** is not merged yet: You are in the middle of a Git rebase. Finish or abort it; Orchid retries the merge on its next landing check while it runs. ([its alert](<${client.messageUrl("a", alert.id)}>)`);
      } finally {
        await d.daemon.stop();
      }
      // The owner finishes the rebase while Orchid is stopped: the next start lands it at once, not on the first timed pass.
      rmSync(path.join(d.root, ".git", "rebase-merge"), { recursive: true });
      const again = await startDaemon({ projects: [{ name: "app", root: d.root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, questionMs: 0, log: () => {} });
      try {
        expect(again.projects[0]!.project.ledger.getStream("web")!.status).toBe("merged");
      } finally {
        await again.stop();
      }
    }
  });

  it("guard: a stale owner.state never reaches orchid status: cleared at start and stop, and rebuilt when the config stops loading", async () => {
    const root = tempRepo();
    const db = path.join(root, ".orchid", "orchid.db");
    const first = await startDaemon({ projects: [{ name: "app", root }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, questionMs: 0, log: () => {} });
    await first.stop();
    // A previous run killed mid-turn left its line behind.
    const old = new Ledger(db);
    keepOwnerState(old, { state: "working", line: "Working: STALE." });
    old.close();
    const lines: string[] = [];
    let atStart: string | undefined = "unread";
    const daemon = await startDaemon({
      projects: [{ name: "app", root }],
      runner: new FakeSessionRunner(),
      pollMs: 0,
      watchMs: 0,
      questionMs: 0,
      log: (t) => {
        lines.push(t);
        // The start line: the lock is held, and this run has not said its state yet.
        if (t.startsWith("[app] supervising ")) {
          const l = new Ledger(db);
          atStart = l.getSetting(OWNER_STATE_SETTING);
          l.close();
        }
      },
    });
    try {
      expect(atStart).toBeUndefined();
      expect(await statusLine(root)).not.toContain("STALE");
      // Its counterpart while running: the line this run printed.
      const ledger = daemon.projects[0]!.project.ledger;
      await waitFor(() => !daemon.projects[0]!.supervisor!.status().turnActive, "the first turn to end");
      // The config file breaks while Orchid runs (the owner-approved baseline stands in here; the
      // watch-only guard below covers a config that fails outright): the line still follows the ledger.
      writeFileSync(path.join(root, CONFIG_FILE), "{ not json");
      const ask = ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
      daemon.tellState(Date.now() + 61_000);
      const line = `Waiting on you (1): question #${ask.id} "Ship the site?".`;
      expect(lines.filter((l) => l.startsWith("[app] state: ")).at(-1)).toBe(`[app] state: ${line}`);
      expect(JSON.parse(ledger.getSetting(OWNER_STATE_SETTING)!)).toEqual({ state: "waiting", line });
      // (`orchid status` itself needs a config that loads, as before this change.)
      writeFileSync(path.join(root, CONFIG_FILE), "{}\n");
      expect(await statusLine(root)).toBe(`State: ${line}`);
    } finally {
      await daemon.stop();
    }
    // Stopped: the line is gone, so even a lock that still reads as running gets a line built now, not the last one.
    const after = new Ledger(db);
    expect(after.getSetting(OWNER_STATE_SETTING)).toBeUndefined();
    after.close();
    expect(await statusLine(root, { running: true })).toBe("State: Working: the orchestrator is starting a fresh session. 1 thing waits on you.");
  });

  it("guard: a config that stops loading still gets a fresh state line, never a frozen one", async () => {
    // Watch-only: no owner-approved baseline stands in for the file, so the config truly fails to load.
    const root = tempRepo();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root, supervise: false }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, questionMs: 0, log: (t) => lines.push(t) });
    try {
      const ledger = daemon.projects[0]!.project.ledger;
      expect(lines.filter((l) => l.startsWith("[app] state: ")).at(-1)).toBe("[app] state: Idle: watching only; no orchestrator runs here.");
      writeFileSync(path.join(root, CONFIG_FILE), "{ not json");
      const ask = ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
      // A minute on, so the window reads the config again and finds it broken.
      daemon.tellState(Date.now() + 61_000);
      const line = `Waiting on you (1): question #${ask.id} "Ship the site?".`;
      expect(lines.filter((l) => l.startsWith("[app] state: ")).at(-1)).toBe(`[app] state: ${line}`);
      expect(JSON.parse(ledger.getSetting(OWNER_STATE_SETTING)!)).toEqual({ state: "waiting", line });
    } finally {
      await daemon.stop();
    }
  });

  it("guard: reading the owner state starts no git per read while a stream waits to merge, only when git's answer can have changed", async () => {
    const f = FIXTURES.full!();
    // Where Orchid lands streams itself is git's answer (the remote): kept while git config and CI files are unchanged.
    const config = { ...DEFAULT_CONFIG };
    // A stamp younger than two seconds is not trusted (src/fs/stamp-cache.ts): this fixture repository was just made.
    await new Promise((r) => setTimeout(r, 2100));
    const first = gitsStarted();
    ownerState({ ledger: f.ledger, root: f.root, config }, NOW);
    expect(gitsStarted() - first, "the first read asks git").toBeGreaterThan(0);
    const before = gitsStarted();
    for (let i = 1; i < 10; i++) ownerState({ ledger: f.ledger, root: f.root, config }, NOW + i * 1000);
    expect(gitsStarted() - before, "the next nine ask nothing").toBe(0);
    // Its counterpart: a remote added changes git's config, so the next read asks again.
    execFileSync("git", ["remote", "add", "origin", "https://example.invalid/demo.git"], { cwd: f.root });
    const changed = gitsStarted();
    ownerState({ ledger: f.ledger, root: f.root, config }, NOW + 11_000);
    expect(gitsStarted() - changed).toBeGreaterThan(0);

    // The daemon's window over many looks, each after a ledger change, with a stream waiting to merge.
    const { daemon, ledger } = await daemonOn();
    try {
      ledger.addStream({ id: "web", display_name: "Web", lane: "feature" });
      ledger.addTask({ id: "W1", title: "Page", stream_id: "web", status: "done" });
      await new Promise((r) => setTimeout(r, 2100));
      ledger.addTask({ id: "X", title: "Note", status: "planned" });
      daemon.tellState();
      let looks = 0;
      for (let i = 0; i < 20; i++) {
        ledger.addTask({ id: `X${i}`, title: `Note ${i}`, status: "planned" });
        const start = gitsStarted();
        daemon.tellState();
        looks += gitsStarted() - start;
      }
      expect(looks).toBe(0);
    } finally {
      await daemon.stop();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps no answer from a git read that failed: the next read asks git again, and no merge is listed while git can't tell", async () => {
    const f = FIXTURES.full!();
    const config = { ...DEFAULT_CONFIG };
    const gitConfig = path.join(f.root, ".git", "config");
    // git cannot read its config: prRequired's safe guess ("streams land through PRs") is not git's answer.
    chmodSync(gitConfig, 0o000);
    try {
      await new Promise((r) => setTimeout(r, 2100));
      const reads = [0, 1].map((i) => {
        const g = gitsStarted();
        ownerState({ ledger: f.ledger, root: f.root, config }, NOW + i);
        return gitsStarted() - g;
      });
      expect(reads[1], "the failed read was kept").toBeGreaterThan(0);
      expect(ownerState({ ledger: f.ledger, root: f.root, config }, NOW + 2).waiting.map((e) => e.key)).not.toContain("merge:web");
    } finally {
      chmodSync(gitConfig, 0o644);
    }
    // Its counterpart: readable again, git's answer (no remote: Orchid does not land itself) lists the merges.
    expect(ownerState({ ledger: f.ledger, root: f.root, config }, NOW + 3).waiting.map((e) => e.key)).toContain("merge:web");
  }, budget(20_000, "waits for git's stamps to age past two seconds"));

  it("counts what waits in the weekly summary as every surface does, leaving out streams Orchid lands itself", () => {
    for (const name of ["full", "landsItself"]) {
      const f = FIXTURES[name]!();
      const n = ownerState({ ledger: f.ledger, root: f.root, config: f.config }, NOW).waitingCount;
      expect(workSummary(f.ledger, NOW - 86_400_000, NOW, { root: f.root, config: f.config }), name).toContain(`Waiting on you: ${n}.`);
    }
  });

  it("guard: no file outside src/owner/ words the supervisor's state as the owner's or counts what waits on the owner itself (#317 class 5)", () => {
    const SRC = path.join(__dirname, "..", "..", "src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    const RULES: { what: string; re: RegExp }[] = [
      { what: "the supervisor's state in owner-facing text", re: /\$\{[^}]*\b(?:sup|supervisor|status\(\))\??\.state\}/ },
      { what: "a waiting count from open questions", re: /listQuestions\(\s*["']open["']\s*\)\.length/ },
      { what: "a state line built from the supervisor's state", re: /state: \$\{s\}|state: \(s\) =>/ },
    ];
    /** Each allowed line, with why it is not the owner's state. */
    const ALLOWED: { file: string; holds: string; why: string }[] = [
      { file: "discord/control.ts", holds: "Orchestrator: **${sup.state}**", why: "/orchid status's detail line about the orchestrator's session, below the owner's State line" },
    ];
    const found: string[] = [];
    for (const file of files(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      if (rel.startsWith("owner/")) continue;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        for (const r of RULES) if (r.re.test(line) && !ALLOWED.some((a) => a.file === rel && line.includes(a.holds))) found.push(`${rel} (${r.what}): ${line.trim()}`);
      }
    }
    expect(found, "read the owner's state from ownerState / ownerWaiting (src/owner/snapshot.ts)").toEqual([]);
    for (const a of ALLOWED) expect(readFileSync(path.join(SRC, a.file), "utf8")).toContain(a.holds);
    // The pattern catches the class's spellings.
    for (const bad of ["log(`[x] state: ${s}`)", "`${sup.state}`", "`${this.options.supervisor?.state}`", 'n = ledger.listQuestions("open").length']) expect(RULES.some((r) => r.re.test(bad)), bad).toBe(true);
  });
});
