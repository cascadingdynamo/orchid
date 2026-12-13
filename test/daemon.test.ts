import { orchestratorPlace } from "../src/git/admin.js";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { heldBase } from "../src/git/base-branch.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadProjects, prefixedChannels, startDaemon } from "../src/daemon.js";
import { FakeChatClient } from "../src/discord/fake.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { Account, accountFromEnv } from "../src/streams/account.js";
import { usageReadings, type SavedReading } from "../src/streams/usage.js";
import { NO_SUCH_PID, tempDir, tempRepo, testLedger } from "./helpers.js";
import { spawn } from "node:child_process";
import { DAEMON_CLAIM } from "../src/authority/daemon-claim.js";
import { WORKER_STARTING } from "../src/supervisor/workers.js";
import { processStart } from "../src/fs/process-holder.js";
import os from "node:os";
import { recordSession, writeSupervisorLock } from "../src/authority/index.js";
import { sessionOpen } from "../src/authority/session-record.js";
import { osProcessProbe } from "../src/jobs/queue.js";

const OWNER = "owner-1";

/**
 * The refusal beside a daemon (pid `pid`) a test spawned, whole: it is no service's top process on any
 * host, so the pid advice; inside a service (a CI runner's), with where to look. Never a unit to stop.
 */
const refusal = (pid: number) =>
  new RegExp(
    `^Another Orchid daemon already supervises this project; a second one would end the agents it runs\\. To stop it, press Ctrl\\+C in the terminal running it, or run \`kill ${pid}\`(; if a service starts it again, \`systemctl (--user )?status ${pid}\` names that service)?\\.$`,
  );

function channelsFor(...names: string[]) {
  const out: Record<string, string> = {};
  const forums: string[] = [];
  for (const n of names) {
    const c = prefixedChannels(n);
    for (const key of ["inbox", "orchestrator", "alerts", "activity"] as const) out[c[key]] = `c-${c[key]}`;
    forums.push(c.tasks);
  }
  return { channels: out, forums };
}

describe("daemon", () => {
  it("a throw while resolving bases in a multi-project start lets go of every base already held (#497)", async () => {
    const a = tempRepo();
    const b = tempRepo();
    // b's .orchid is a file, so making its state folder throws after a's base is held.
    rmSync(path.join(b, ".orchid"), { recursive: true, force: true });
    writeFileSync(path.join(b, ".orchid"), "");
    await expect(startDaemon({ projects: [{ name: "app", root: a }, { name: "site", root: b }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow();
    expect(existsSync(path.join(a, ".orchid", "base-branch.json"))).toBe(true);
    expect(heldBase(a)).toBeUndefined();
    expect(heldBase(b)).toBeUndefined();
  });

  it("runs two projects on one Discord client, each in its own channels", async () => {
    const a = tempRepo();
    const b = tempRepo();
    const { channels, forums } = channelsFor("app", "site");
    const client = new FakeChatClient(channels, forums);
    const runner = new FakeSessionRunner();
    const daemon = await startDaemon({
      projects: [
        { name: "app", root: a },
        { name: "site", root: b },
      ],
      runner,
      chat: { client, ownerId: OWNER },
      pollMs: 0,
      log: () => {},
    });
    try {
      // Sandboxed, each orchestrator works from its project's own place (src/git/admin.ts).
      expect(runner.sessions.map((s) => s.options.cwd)).toEqual([orchestratorPlace(a), orchestratorPlace(b)]);
      expect(client.inChannel("app-inbox")[0]!.content).toBe("Orchid is online for app. /orchid status for a summary.");
      expect(client.inChannel("site-inbox")[0]!.content).toContain("for site");

      // A question in one project goes only to that project's inbox.
      daemon.projects[1]!.project.ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "Test reason." });
      await daemon.projects[1]!.bot!.sync();
      await daemon.projects[0]!.bot!.sync();
      expect(client.inChannel("site-inbox").at(-1)!.content).toContain("Ship the site?");
      expect(client.inChannel("app-inbox").some((m) => m.content.includes("Ship the site?"))).toBe(false);

      // A command is answered only by the project whose channel it was used in.
      const replies = await client.command("pause", OWNER, {}, "site-inbox");
      expect(replies).toHaveLength(1);
      expect(daemon.projects[1]!.supervisor!.state).toBe("paused");
      expect(daemon.projects[0]!.supervisor!.state).toBe("running");

      // Each project gets its own category.
      expect([...client.info.values()].filter((c) => c.kind === "category").map((c) => c.name).sort()).toEqual(["Orchid · app", "Orchid · site"]);

      // /orchid status shows this project in full, then a line for every project.
      const status = await client.command("status", OWNER, {}, "app-inbox");
      expect(status).toHaveLength(1);
      // The owner's state leads (src/owner/snapshot.ts, #539); the orchestrator's session state follows as a detail.
      expect(status[0]).toMatch(/^\*\*app\*\*\nState: (Idle: no work is in progress and nothing needs you|Working: the orchestrator is mid-turn)\.\nOrchestrator: \*\*running\*\*/);
      expect(status[0]).toMatch(/All projects:\n\*\*app\*\*: (Idle|Working): .* 0 stream\(s\), 0 worker\(s\) working\.\n\*\*site\*\*: Paused: the owner paused Orchid, so nothing new starts\. 1 thing waits on you\. 0 stream\(s\), 0 worker\(s\) working\./);
      // Filtered to one project, from anywhere.
      const site = await client.command("status", OWNER, { project: "Site" }, "app-inbox");
      expect(site[0]).toMatch(/^\*\*site\*\*\nState: Paused: .*\nOrchestrator: \*\*paused\*\*/);
      expect((await client.command("status", OWNER, { project: "nope" }, "app-inbox"))[0]).toBe("No project named nope. Projects: app, site.");
      // In a channel no project owns, one bot answers with every project.
      const general = await client.command("status", OWNER, {}, "general");
      expect(general).toHaveLength(1);
      expect(general[0]).toMatch(/^All projects:/);
    } finally {
      await daemon.stop();
    }
  });

  it("watch-only projects get a bot but no orchestrator", async () => {
    const a = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const runner = new FakeSessionRunner();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, log: (l) => lines.push(l) });
    expect(lines).toContain("[app] Discord bot ready as Orchid#0001.");
    expect(runner.sessions).toHaveLength(0);
    expect(daemon.projects[0]!.bot).toBeDefined();
    await daemon.stop();
  });

  it("a daemon whose projects are all watch-only holds itself open until stopped (#515)", async () => {
    const a = tempRepo();
    const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner: new FakeSessionRunner(), pollMs: 0, watchMs: 0, log: () => {} });
    // No supervisor, no bot, no session: nothing but the daemon's own hold keeps the process up.
    expect(daemon.projects[0]!.supervisor).toBeUndefined();
    expect(daemon.held()).toBe(true);
    let stopped = false;
    void daemon.stopped.then(() => (stopped = true));
    await daemon.stop();
    await daemon.stopped;
    expect(stopped).toBe(true);
    expect(daemon.held()).toBe(false);
  });

  it("creates missing Discord channels at startup, so no separate setup step is needed", async () => {
    const a = tempRepo();
    const client = new FakeChatClient({ inbox: "i" }, []);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner: new FakeSessionRunner(), chat: { client, ownerId: OWNER }, pollMs: 0, log: (l) => lines.push(l) });
    expect(lines).toContain("[app] Discord: created Orchid (category), #orchestrator, #alerts, #activity, tasks (forum).");
    expect(lines).toContain("[app] Discord: moved #inbox into the category.");
    await daemon.stop();
  });

  it("puts one project's usage reading and reached limit in the account database, where another project reads them (#216)", async () => {
    const a = tempRepo();
    const b = tempRepo();
    // As `orchid supervise` starts it: the account database named in the daemon's environment.
    const file = path.join(tempDir(), "account.db");
    const env: NodeJS.ProcessEnv = { ...process.env, ORCHID_ACCOUNT_DB: file };
    const resetsAt = Date.now() + 2 * 3_600_000;
    let first = true;
    const runner = new FakeSessionRunner((_message, session) => {
      if (!first) return;
      first = false;
      session.emit({ type: "rate_limit", limit: { status: "allowed", utilization: 0.42, resetsAt: resetsAt + 86_400_000, window: "seven_day" } });
      session.emit({ type: "rate_limit", limit: { status: "rejected", resetsAt, window: "five_hour" } });
      session.endTurn(false, "usage limit reached");
    });
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }, { name: "site", root: b, supervise: false }], runner, pollMs: 0, watchMs: 0, env, log: () => {} });
    const other = new Account(file);
    try {
      const app = daemon.projects[0]!.supervisor!;
      const start = Date.now();
      // The account's limit, not the state: the supervisor says "limited" before it writes the account (enterLimit awaits stopWork first).
      while (!other.limitedUntil() && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 5));
      expect(app.state).toBe("limited");
      const week = other.readings().find((r) => r.window === "seven_day") as SavedReading | undefined;
      expect(week).toMatchObject({ utilization: 0.42, from: path.basename(a) });
      expect(other.limitedUntil()).toBeDefined();
      // The other project's pacing reads it through the account.
      expect(usageReadings(daemon.projects[1]!.project.ledger, other).find((r) => r.window === "seven_day")).toMatchObject({ from: path.basename(a) });
    } finally {
      await daemon.stop();
      other.close();
      accountFromEnv(env)?.close();
    }
  });

  it("prints a halt's reason and fix on every fresh start without Discord, and never says supervising (#111)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    runner.support = { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    for (const start of [1, 2]) {
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        const out = lines.join("\n");
        expect(out, `start ${start}`).toContain("Not starting agents: Claude Code has no sandbox on native Windows");
        expect(out, `start ${start}`).toContain("restart orchid supervise");
        expect(out, `start ${start}`).not.toContain("/orchid resume");
        expect(out, `start ${start}`).not.toContain("supervising");
        // Without Discord the terminal marks what needs the owner (#495): the halt is one event, so one marked line (#503).
        expect(lines.filter((l) => l.startsWith(">> ")), `start ${start}`).toEqual([expect.stringMatching(/^>> \[app\] Not starting agents: Claude Code has no sandbox on native Windows/)]);
        // The start line, then the owner's state, which a halt blocks (src/owner/snapshot.ts, #539).
        expect(lines.at(-2), `start ${start}`).toMatch(/^\[app\] halted in .+: nothing runs until the above is fixed\.$/);
        expect(lines.at(-1), `start ${start}`).toMatch(/^\[app\] state: Blocked: Not starting agents: /);
        // The halt's alert owns what to do; the start line adds the checkout, not the steps again (#541).
        expect(out.match(/restart orchid supervise/g), `start ${start}`).toHaveLength(1);
      } finally {
        await daemon.stop();
      }
    }
    expect(runner.sessions).toHaveLength(0);
  });

  it("posts a refused sandbox to #alerts once across fresh starts, while the terminal gets it every start (#111)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    runner.support = { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    let posts = 0;
    for (const start of [1, 2]) {
      const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        await new Promise((r) => setTimeout(r, 20));
        posts += client.inChannel("alerts").filter((m) => m.content.includes("Not starting agents")).length;
        expect(lines.join("\n"), `start ${start}`).toContain("Not starting agents: Claude Code has no sandbox on native Windows");
        expect(lines.at(-2), `start ${start}`).toMatch(/^\[app\] halted in .+: nothing runs until the above is fixed\.$/);
        expect(lines.at(-1), `start ${start}`).toMatch(/^\[app\] state: Blocked: /);
      } finally {
        await daemon.stop();
      }
    }
    expect(posts).toBe(1);
  });

  it("refuses to start beside another live daemon and leaves the rows it runs; once that daemon is gone, settles them (#274)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    await (await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).stop();
    const db = path.join(a, ".orchid", "orchid.db");
    const seed = testLedger(db);
    seed.registerAgent({ id: "old", role: "worker", session_id: "s-old", status: "running" });
    // As the pool marks the row it starts (src/supervisor/workers.ts).
    seed.logEvent(WORKER_STARTING, { agent: "old", session: "s-old" }, "supervisor");
    seed.close();
    // Another daemon's lock, naming a live process with its start time.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const exited = new Promise((r) => other.once("exit", r));
    try {
      const claim = testLedger(db);
      claim.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: other.pid!, host: os.hostname(), start: processStart(other.pid!) ?? "", token: "ab12" }));
      claim.close();
      await expect(startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow(
        // The child shares its parent's cgroup on every host, so it is no service's top process: pid advice, never a unit.
        refusal(other.pid!),
      );
      const look = testLedger(db);
      expect(look.getAgent("old")!.status).toBe("running");
      // The refused start leaves the other daemon's claim as it was.
      expect(JSON.parse(look.getSetting(DAEMON_CLAIM)!).pid).toBe(other.pid);
      look.close();
    } finally {
      other.kill();
      await exited;
    }
    // Its lock now names a dead process: this start is the project's daemon, and ends the row it left.
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
    try {
      expect(daemon.projects[0]!.project.ledger.getAgent("old")).toMatchObject({ status: "abandoned", last_summary: expect.stringContaining("the daemon that ran it stopped") });
      expect(lines).toContain("[app] Gave back 1 task whose worker the earlier daemon left running.");
    } finally {
      await daemon.stop();
    }
    // Stopped, it drops its claim.
    const after = testLedger(db);
    expect(after.getSetting(DAEMON_CLAIM)).toBeUndefined();
    after.close();
  });

  it("refuses beside a live daemon from before the claim row, named only in supervisor.json; a stale supervisor.json does not block (#274)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    await (await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).stop();
    const orchidDir = path.join(a, ".orchid");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const exited = new Promise((r) => other.once("exit", r));
    try {
      writeSupervisorLock(orchidDir, { pid: other.pid!, token: osProcessProbe.startToken(other.pid!) ?? null, discord: false, at: new Date().toISOString() });
      await expect(startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow(
        // The child shares its parent's cgroup on every host, so it is no service's top process: pid advice, never a unit.
        refusal(other.pid!),
      );
      const look = testLedger(path.join(orchidDir, "orchid.db"));
      expect(look.getSetting(DAEMON_CLAIM)).toBeUndefined();
      look.close();
    } finally {
      other.kill();
      await exited;
    }
    // The counterpart: the same lock, its process gone, is stale and this start goes ahead.
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} });
    await daemon.stop();
  });

  it("does not let a claim left under another host name lock the project: supervisor.json decides, as before the claim row (#274)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    await (await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).stop();
    const orchidDir = path.join(a, ".orchid");
    const db = path.join(orchidDir, "orchid.db");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const exited = new Promise((r) => other.once("exit", r));
    // A daemon this machine ran under its old name (a Mac whose name follows its network, a rebuilt container).
    const seed = testLedger(db);
    seed.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: other.pid!, host: `${os.hostname()}-old`, start: "", token: "ab12" }));
    seed.close();
    try {
      // While supervisor.json names that daemon live, the start is refused.
      writeSupervisorLock(orchidDir, { pid: other.pid!, token: osProcessProbe.startToken(other.pid!) ?? null, discord: false, at: new Date().toISOString() });
      await expect(startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow(
        refusal(other.pid!),
      );
    } finally {
      other.kill();
      await exited;
    }
    // The counterpart: that daemon gone (killed, never released), its claim under the old name does not keep this start out.
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} });
    try {
      expect(JSON.parse(daemon.projects[0]!.project.ledger.getSetting(DAEMON_CLAIM)!)).toMatchObject({ pid: process.pid, host: os.hostname() });
    } finally {
      await daemon.stop();
    }
  });

  it.skipIf(process.platform === "win32")("starts beside a supervisor.json whose pid now names another process, when the claim proves its daemon gone (#274)", async () => {
    // On macOS supervisor.json carries no start time, so a crashed daemon's pid reused by any process passed as it.
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    await (await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).stop();
    const orchidDir = path.join(a, ".orchid");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const exited = new Promise((r) => other.once("exit", r));
    try {
      // The dead daemon's claim: this host, the same pid, a start the live process does not have.
      const seed = testLedger(path.join(orchidDir, "orchid.db"));
      seed.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: other.pid!, host: os.hostname(), start: process.platform === "darwin" ? "darwin:Thu Jan  1 00:00:00 1970" : "linux:x:1", token: "ab12" }));
      seed.close();
      writeSupervisorLock(orchidDir, { pid: other.pid!, token: null, discord: false, at: new Date().toISOString() });
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} });
      try {
        expect(JSON.parse(daemon.projects[0]!.project.ledger.getSetting(DAEMON_CLAIM)!)).toMatchObject({ pid: process.pid });
      } finally {
        await daemon.stop();
      }
    } finally {
      other.kill();
      await exited;
    }
  });

  it("guard: claimProvesGone never waves a live daemon past supervisor.json (#274)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    await (await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).stop();
    const orchidDir = path.join(a, ".orchid");
    const db = path.join(orchidDir, "orchid.db");
    const live = () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
      return { child, exited: new Promise((r) => child.once("exit", r)) };
    };
    const claimFor = (pid: number, start: string) => {
      const l = testLedger(db);
      l.setSetting(DAEMON_CLAIM, JSON.stringify({ pid, host: os.hostname(), start, token: "ab12" }));
      l.close();
    };
    const other = live();
    const holder = live();
    try {
      // supervisor.json names a live daemon, by pid alone, as macOS and Windows record it.
      writeSupervisorLock(orchidDir, { pid: other.child.pid!, token: null, discord: false, at: new Date().toISOString() });
      // The claim names that same daemon, with its real start: it is not gone.
      claimFor(other.child.pid!, processStart(other.child.pid!) ?? "");
      await expect(startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow(refusal(other.child.pid!));
      // The claim names a different, dead pid: it proves nothing about supervisor.json's daemon (one from before the claim row).
      claimFor(NO_SUCH_PID, "");
      await expect(startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow(refusal(other.child.pid!));
      // A live claim holder whose supervisor.json is not written yet: the advice names the holder, not supervisor.json's pid.
      claimFor(holder.child.pid!, processStart(holder.child.pid!) ?? "");
      await expect(startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).rejects.toThrow(refusal(holder.child.pid!));
    } finally {
      other.child.kill();
      holder.child.kill();
      await Promise.all([other.exited, holder.exited]);
    }
  });

  it("a watch-only start beside a live daemon whose claim is under an old host name forgets none of its sessions (#274)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    await (await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} })).stop();
    const orchidDir = path.join(a, ".orchid");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const exited = new Promise((r) => other.once("exit", r));
    try {
      const seed = testLedger(path.join(orchidDir, "orchid.db"));
      seed.setSetting(DAEMON_CLAIM, JSON.stringify({ pid: other.pid!, host: `${os.hostname()}-old`, start: "", token: "ab12" }));
      recordSession(seed, { session: "s-live", role: "orchestrator" });
      seed.close();
      writeSupervisorLock(orchidDir, { pid: other.pid!, token: osProcessProbe.startToken(other.pid!) ?? null, discord: false, at: new Date().toISOString() });
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        expect(sessionOpen(daemon.projects[0]!.project.ledger, "s-live")).toBe(true);
        expect(lines.join("\n")).not.toContain("Forgot");
      } finally {
        await daemon.stop();
      }
    } finally {
      other.kill();
      await exited;
    }
  });

  // Guard for the class "one event announced by two writers" (#541): a paused start says the resume steps once.
  for (const discord of [false, true]) {
    it(`says a paused start's resume steps exactly once, and never supervising, ${discord ? "with" : "without"} Discord (#111, #541)`, async () => {
      const a = tempRepo();
      const runner = new FakeSessionRunner();
      const first = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} });
      first.projects[0]!.project.ledger.setSetting("paused", "1");
      await first.stop();
      const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, ...(discord ? { chat: { client, ownerId: OWNER } } : {}), pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        await new Promise((r) => setTimeout(r, 20));
        const out = lines.join("\n");
        expect(out).not.toContain("supervising");
        const steps = discord ? /\/orchid resume/g : /`orchid resume`/g;
        expect(out.match(steps), out).toHaveLength(1);
        expect(lines.at(-2)).toBe(`[app] paused in ${daemon.projects[0]!.project.paths.root}.`);
        // The owner's state follows the start line, never before it (#539), and names no steps of its own.
        expect(lines.at(-1)).toBe("[app] state: Paused: the owner paused Orchid, so nothing new starts.");
        expect(lines.filter((l) => l.includes("state:"))).toHaveLength(1);
        if (discord) expect(client.inChannel("alerts").filter((m) => m.content.includes("/orchid resume"))).toHaveLength(1);
      } finally {
        await daemon.stop();
      }
    });
  }

  it("answers /orchid resume with the reason and fix while the halt's cause still holds, not \"Resumed.\" (#111)", async () => {
    const a = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const runner = new FakeSessionRunner();
    runner.support = { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, watchMs: 0, log: () => {} });
    try {
      const told = () => client.inChannel("alerts").filter((m) => m.content.includes("Not starting agents")).length;
      const before = told();
      const replies = await client.command("resume", OWNER);
      expect(replies.join("\n")).not.toContain("Resumed");
      expect(replies.join("\n")).toContain("Not starting agents: Claude Code has no sandbox on native Windows");
      expect(replies.join("\n")).toContain("agentSandbox.required");
      // The reply is the answer: no second notice in #alerts.
      expect(told()).toBe(before);
      expect(daemon.projects[0]!.supervisor!.state).toBe("halted");
    } finally {
      await daemon.stop();
    }
  });
});

describe("loadProjects", () => {
  it("resolves roots against the file and rejects bad entries", () => {
    const repo = tempRepo();
    const dir = path.dirname(repo);
    const file = path.join(dir, "projects.json");
    writeFileSync(file, JSON.stringify([{ name: "app", root: "./repo" }]));
    expect(loadProjects(file)).toEqual([{ name: "app", root: repo }]);

    writeFileSync(file, JSON.stringify([{ name: "app", root: "./repo" }, { name: "app", root: "./repo" }]));
    expect(() => loadProjects(file)).toThrow(/twice/);
    writeFileSync(file, "[]");
    expect(() => loadProjects(file)).toThrow(/non-empty/);
    expect(() => loadProjects(path.join(tempDir(), "missing.json"))).toThrow(/No projects file/);
  });
});
