import { spawnSync } from "node:child_process";
import { budget } from "../time-budget.js";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { processVerdict, supervision, type ProcessView, type Supervision } from "../../src/authority/index.js";
import { OwnerWatch } from "../../src/authority/watch.js";
import { runCli } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import Database from "../../src/db/sqlite.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, orchidSourceArgs, tempDir, tempRepo } from "../helpers.js";

const SUP: Supervision = { running: true, pid: 100, token: null, discord: true, at: "", cgroup: "/user.slice/user-1000.slice/user@1000.service/app.slice/orchid.service" };

/** A process tree: pid -> [parent, environ, cgroup]. */
function view(self: number, tree: Record<number, [number, string[], string | undefined]>, linux = true): ProcessView {
  return { linux, self: () => self, parent: (p) => tree[p]?.[0], environ: (p) => tree[p]?.[1], cgroup: (p) => tree[p]?.[2] };
}
const TERMINAL = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.kde.konsole-1.scope";

describe("1a: agents are told apart by the OS, not the environment or the lock", () => {
  it("an ancestor that is the daemon, or that started with an agent's variables, makes an agent", () => {
    expect(processVerdict(SUP, view(5, { 5: [4, [], TERMINAL], 4: [100, [], SUP.cgroup!], 100: [1, [], SUP.cgroup!] }))).toBe("agent");
    expect(processVerdict(SUP, view(5, { 5: [4, [], TERMINAL], 4: [3, ["ORCHID_SUPERVISED=1"], TERMINAL], 3: [1, [], TERMINAL] }))).toBe("agent");
  });

  it("a process inside the daemon's service is an agent whatever its tree; the owner's terminal is outside", () => {
    expect(processVerdict(SUP, view(5, { 5: [1, [], SUP.cgroup!] }))).toBe("agent");
    expect(processVerdict(SUP, view(5, { 5: [1, [], `${SUP.cgroup}/sub`] }))).toBe("agent");
    expect(processVerdict(SUP, view(5, { 5: [4, [], TERMINAL], 4: [1, ["HOME=/home/me"], TERMINAL] }))).toBe("outside");
  });

  it("fails closed on an unreadable cgroup, and says nothing off Linux or with no supervisor", () => {
    expect(processVerdict(SUP, view(5, { 5: [1, [], undefined] }))).toBe("agent");
    expect(processVerdict(SUP, view(5, { 5: [1, [], SUP.cgroup!] }, false))).toBeUndefined();
    expect(processVerdict({ running: false }, view(5, { 5: [1, [], SUP.cgroup!] }))).toBeUndefined();
  });
});

const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));
function rawWrite(repo: string, sql: string, ...args: (string | number | null)[]) {
  const db = new Database(path.join(repo, ".orchid", "orchid.db"), { busyTimeoutMs: 5000 });
  db.prepare(sql).run(...args);
  db.close();
}
async function orchid(cwd: string, argv: string[], deps: Partial<Parameters<typeof runCli>[1]> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH }, out: (t) => out.push(t), err: (t) => err.push(t), ...deps });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** The real `orchid`, as a child of this (the daemon's) process, with no agent variables. */
function cli(cwd: string, argv: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ORCHID_")));
  const [node, args] = orchidSourceArgs(...argv);
  return spawnSync(node, args, { cwd, env, encoding: "utf8" });
}

async function daemonOn(repo: string) {
  const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
  const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner: new FakeSessionRunner(), chat: { client, ownerId: "owner-1" }, pollMs: 0, watchMs: 0, log: () => {} });
  const settle = async () => {
    daemon.checkOwners();
    await new Promise((res) => setTimeout(res, 10));
  };
  return { client, daemon, r: daemon.projects[0]!, settle };
}

describe("1: the review's repros", () => {
  it("deleting the lock and dropping the variables gives no owner power; an action that gets through anyway is put back", async () => {
    const repo = tempRepo();
    const seed = ledgerOf(repo);
    seed.addTask({ id: "T13", title: "Inbox work", status: "inbox" });
    seed.close();
    const { client, daemon, r, settle } = await daemonOn(repo);
    try {
      const lockFile = path.join(repo, ".orchid", "supervisor.json");
      rmSync(lockFile);
      // The ledger copy still says agents run here: a shell the OS cannot place only asks in Discord.
      expect(supervision(path.join(repo, ".orchid")).running).toBe(true);
      expect((await orchid(repo, ["task", "promote", "T13"])).out).toMatch(/Confirm in Discord/);
      // The real CLI, started by the daemon's process with no agent variables. On Linux the OS
      // says agent (process tree, /proc). Elsewhere there is no process check (docs/guide/authority.md),
      // so the ledger copy decides, as for the in-process call above: it only asks in Discord.
      const child = cli(repo, ["task", "promote", "T13"]);
      if (process.platform === "linux") {
        expect(child.status).toBe(1);
        expect(child.stderr).toMatch(/Only the owner promotes/);
      } else {
        expect(child.stdout).toMatch(/Confirm in Discord/);
      }
      expect(r.project.ledger.getTask("T13")!.status).toBe("inbox");
      // Every same-user check got around (the ledger copy deleted too): the action is seen and put back.
      rawWrite(repo, "DELETE FROM kv WHERE key = 'authority.supervisor'");
      const escaped = cli(repo, ["task", "promote", "T13"]);
      expect(escaped.status).toBe(0);
      expect(r.project.ledger.getTask("T13")!.status).toBe("planned");
      await settle();
      expect(r.project.ledger.getTask("T13")!.status).toBe("inbox");
      expect(existsSync(lockFile)).toBe(true);
      expect(supervision(path.join(repo, ".orchid")).running).toBe(true);
      expect(r.project.ledger.listEvents({ kind: "authority.lock_tampered" })).toHaveLength(1);
      const forgery = r.project.ledger.listEvents({ kind: "authority.forgery_detected" });
      expect(forgery).toHaveLength(1);
      expect(JSON.stringify(forgery[0]!.payload)).toMatch(/orchid task promote T13.*put back T13 planned -> inbox/);
      expect(r.project.ledger.getSetting("idle")).toBeDefined();
      expect(client.inChannel("alerts").filter((m) => m.content.includes("task promote T13"))).toHaveLength(1);
      // Nothing left over: the next tick is quiet.
      await settle();
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
      expect(r.project.ledger.listEvents({ kind: "authority.lock_tampered" })).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  }, budget(30_000, "runs real orchid CLI processes against a sandboxed agent's actions"));

  it("forge, act, revert: an answer acted on that the daemon never applied is caught", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "old.txt"), "x");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "old");
    const worker = { PATH: process.env.PATH, ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    const asked = await orchid(repo, ["archive", "request", "old.txt", "--reason", "Nothing imports this file any more"], { env: worker });
    expect(asked.err + asked.code).toBe("0");
    const { client, daemon, r, settle } = await daemonOn(repo);
    try {
      const q = r.project.ledger.listQuestions().find((x) => x.agent_id?.startsWith("archive:"))!;
      rawWrite(repo, "UPDATE questions SET status = 'answered', answer = 'Approved', answered_by = 'owner', answered_at = '2026-12-05T01:00:00.000Z' WHERE id = ?", q.id);
      const applied = await orchid(repo, ["archive", "apply"], { env: worker });
      expect(applied.out).toMatch(/Archived old.txt/);
      rawWrite(repo, "UPDATE questions SET status = 'open', answer = NULL, answered_by = NULL, answered_at = NULL, acted_at = NULL WHERE id = ?", q.id);
      await settle();
      const alerts = client.inChannel("alerts").map((m) => m.content).join("\n");
      expect(alerts).toMatch(new RegExp(`question #${q.id}'s answer "Approved" was acted on`));
      expect(alerts).toMatch(/\.archive\/.*git mv/);
      expect(r.project.ledger.getSetting("idle")).toBeDefined();
    } finally {
      await daemon.stop();
    }
  });

  it("an answer the daemon applied itself is acted on quietly", async () => {
    const repo = tempRepo();
    const { daemon, r, settle } = await daemonOn(repo);
    try {
      const { OWNER } = await import("../../src/authority/index.js");
      const { consumeAnswer } = await import("../../src/ledger/answers.js");
      const q = r.project.ledger.askQuestion({ text: "Ship?", recommend: "approve", why: "green" });
      r.project.ledger.answerQuestion(q.id, "Approved", OWNER);
      await settle();
      // An agent's process acts on it later.
      const l = ledgerOf(repo);
      consumeAnswer(l, q.id);
      l.close();
      await settle();
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });
});

describe("1c/3: the watch also sees deleted events and Claude Code's settings", () => {
  it("puts back .claude/settings*.json and reports a gap in the event ids", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    writeFileSync(path.join(repo, ".claude", "settings.json"), '{"permissions":{}}');
    const l = ledgerOf(repo);
    l.logEvent("x.one");
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      l.logEvent("x.two");
      l.logEvent("x.three");
      rawWrite(repo, "DELETE FROM events WHERE kind = 'x.two'");
      writeFileSync(path.join(repo, ".claude", "settings.json"), '{"permissions":{"allow":["Bash(*)"]}}');
      writeFileSync(path.join(repo, ".claude", "settings.local.json"), "{}");
      const found = watch.check().map((f) => f.what);
      expect(found).toContain(".claude/settings.json changed");
      expect(found).toContain(".claude/settings.local.json created");
      expect(found.some((f) => /1 ledger event\(s\) between/.test(f))).toBe(true);
      expect(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8")).toBe('{"permissions":{}}');
      expect(existsSync(path.join(repo, ".claude", "settings.local.json"))).toBe(false);
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });
});

describe("the watch puts a file back as a new file", () => {
  it("never writes into an outside file that a settings file was swapped for a hard link to", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    const settings = path.join(repo, ".claude", "settings.json");
    writeFileSync(settings, '{"permissions":{}}');
    const victim = path.join(tempDir(), "outside.json");
    writeFileSync(victim, '{"permissions":{"allow":["Bash(*)"]}}');
    const l = ledgerOf(repo);
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      rmSync(settings);
      linkSync(victim, settings);
      expect(watch.check().map((f) => f.what)).toContain(".claude/settings.json changed");
      expect(readFileSync(settings, "utf8")).toBe('{"permissions":{}}');
      expect(readFileSync(victim, "utf8")).toBe('{"permissions":{"allow":["Bash(*)"]}}');
    } finally {
      watch.stop();
      l.close();
    }
  });
});

describe("the watch never puts a linked settings file back through the link", () => {
  it("replaces the owner's symlink with a plain file and leaves its target alone", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    const settings = path.join(repo, ".claude", "settings.json");
    const target = path.join(tempDir(), "dotfiles-settings.json");
    writeFileSync(target, '{"permissions":{}}');
    symlinkSync(target, settings);
    const l = ledgerOf(repo);
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      writeFileSync(settings, '{"permissions":{"allow":["Bash(*)"]}}');
      const found = watch.check().map((f) => f.what);
      expect(found).toContain(".claude/settings.json changed");
      expect(found.filter((f) => f.startsWith(`.claude/settings.json was a link to ${target}.`))).toHaveLength(1);
      expect(lstatSync(settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(settings, "utf8")).toBe('{"permissions":{}}');
      expect(readFileSync(target, "utf8")).toBe('{"permissions":{"allow":["Bash(*)"]}}');
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  const SAFE = '{"permissions":{}}';
  const FORGED = '{"permissions":{"allow":["Bash(*)"]}}';
  function linked() {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    const settings = path.join(repo, ".claude", "settings.json");
    const outside = path.join(tempDir(), "bashrc");
    const owned = path.join(tempDir(), "dotfiles-settings.json");
    writeFileSync(outside, "# user's bashrc\n");
    writeFileSync(owned, SAFE);
    return { repo, settings, outside, owned };
  }

  it("never follows a link an agent made: the name becomes a plain file with the kept text, the outside file is untouched", () => {
    const t = linked();
    writeFileSync(t.settings, SAFE);
    const l = ledgerOf(t.repo);
    const watch = new OwnerWatch(l, t.repo);
    watch.start();
    try {
      rmSync(t.settings);
      symlinkSync(t.outside, t.settings);
      expect(watch.check().map((f) => f.what)).toContain(".claude/settings.json changed");
      expect(lstatSync(t.settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(t.settings, "utf8")).toBe(SAFE);
      expect(readFileSync(t.outside, "utf8")).toBe("# user's bashrc\n");
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  it("never follows an owner's link an agent retargeted", () => {
    const t = linked();
    symlinkSync(t.owned, t.settings);
    const l = ledgerOf(t.repo);
    const watch = new OwnerWatch(l, t.repo);
    watch.start();
    try {
      rmSync(t.settings);
      symlinkSync(t.outside, t.settings);
      writeFileSync(t.outside, "# user's bashrc\n");
      expect(watch.check().map((f) => f.what)).toContain(".claude/settings.json changed");
      expect(lstatSync(t.settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(t.settings, "utf8")).toBe(SAFE);
      expect(readFileSync(t.outside, "utf8")).toBe("# user's bashrc\n");
      expect(readFileSync(t.owned, "utf8")).toBe(SAFE);
    } finally {
      watch.stop();
      l.close();
    }
  });

  it("replaces an owner's link whose target became a link (a chain), writing into neither", () => {
    const t = linked();
    symlinkSync(t.owned, t.settings);
    const l = ledgerOf(t.repo);
    const watch = new OwnerWatch(l, t.repo);
    watch.start();
    try {
      rmSync(t.owned);
      symlinkSync(t.outside, t.owned);
      watch.check();
      expect(lstatSync(t.settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(t.settings, "utf8")).toBe(SAFE);
      expect(readFileSync(t.outside, "utf8")).toBe("# user's bashrc\n");
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });

  it("replaces the link with a plain file when its target is gone, and tells the owner once", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    const settings = path.join(repo, ".claude", "settings.json");
    const target = path.join(tempDir(), "dotfiles-settings.json");
    writeFileSync(target, '{"permissions":{}}');
    symlinkSync(target, settings);
    const l = ledgerOf(repo);
    const watch = new OwnerWatch(l, repo);
    watch.start();
    try {
      rmSync(target);
      const found = watch.check().map((f) => f.what);
      expect(found.join("\n")).toContain(`.claude/settings.json was a link to ${target}.`);
      expect(lstatSync(settings).isSymbolicLink()).toBe(false);
      expect(readFileSync(settings, "utf8")).toBe('{"permissions":{}}');
      // Alerted once, not at every look.
      expect(watch.check()).toEqual([]);
    } finally {
      watch.stop();
      l.close();
    }
  });
});

describe("Orchid's own writes to protected files are not forgeries", () => {
  it("the owner turning a skill off from Discord, and the daemon disabling a retired plugin, pass quietly", async () => {
    const repo = tempRepo();
    const { daemon, r, settle } = await daemonOn(repo);
    try {
      const { runAsOwner } = await import("../../src/daemon.js");
      const { disablePlugin } = await import("../../src/skills/manage.js");
      expect((await runAsOwner(repo, ["skill", "disable", "foo"])).code).toBe(0);
      disablePlugin(repo, "old@market");
      await settle();
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
      expect(readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8")).toContain('"foo": "off"');
      expect(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8")).toContain('"old@market": false');
      expect(r.project.ledger.listEvents({ kind: "authority.protected_written" })).toHaveLength(2);
      // Another process's write of the same file is still put back.
      writeFileSync(path.join(repo, ".claude", "settings.json"), '{"permissions":{"allow":["Bash(*)"]}}');
      await settle();
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
      expect(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8")).toContain('"old@market": false');
    } finally {
      await daemon.stop();
    }
  });

  it("main fast-forwarded to landed work takes its protected files as the baseline; a local commit does not", async () => {
    const remote = path.join(tempRepo(), "..", `remote-${process.pid}-${Date.now()}.git`);
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ gates: { selfcheck: "block" } }));
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
    writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "init", "-q", "--bare", "-b", "main", remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "HEAD:main");
    git(repo, "fetch", "-q", "origin");
    // An owner-approved PR, landed on the forge: it changes Claude Code's settings and a gate.
    const other = tempRepo();
    git(other, "fetch", "-q", remote, "main");
    git(other, "reset", "-q", "--hard", "FETCH_HEAD");
    writeFileSync(path.join(other, ".claude", "settings.json"), '{"enabledPlugins":{"x@y":true}}\n');
    writeFileSync(path.join(other, "orchid.config.json"), JSON.stringify({ gates: { selfcheck: "warn" } }));
    git(other, "commit", "-q", "-am", "landed");
    git(other, "push", "-q", remote, "HEAD:main");
    const { daemon, r, settle } = await daemonOn(repo);
    try {
      git(repo, "fetch", "-q", "origin", "main");
      git(repo, "merge", "-q", "--ff-only", "origin/main");
      await settle();
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
      expect(git(repo, "status", "--porcelain")).toBe("");
      // A local commit is not landed work: its protected change is put back to the landed tree's text.
      writeFileSync(path.join(repo, ".claude", "settings.json"), '{"permissions":{"allow":["Bash(*)"]}}\n');
      git(repo, "commit", "-q", "-am", "local");
      await settle();
      expect(r.project.ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(1);
      expect(readFileSync(path.join(repo, ".claude", "settings.json"), "utf8")).toBe('{"enabledPlugins":{"x@y":true}}\n');
    } finally {
      await daemon.stop();
    }
  });
});
