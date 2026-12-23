import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { actorRuns } from "../../src/actors/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Account } from "../../src/streams/account.js";
import { tempDir, tempRepo, testEnv } from "../helpers.js";

const OWNER = "owner-1";

/** The CLI as a terminal runs it: who is supervising comes from the daemon's lock, as for real. */
async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const pausedIn = (repo: string) => {
  const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
  try {
    return l.getSetting("paused") === "1";
  } finally {
    l.close();
  }
};
const discord = () => new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);

describe("orchid pause and orchid resume (#120)", () => {
  it("lifts a pause set in Discord for an owner who now runs without Discord", async () => {
    const repo = tempRepo();
    const client = discord();
    const runner = new FakeSessionRunner();
    let daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, log: () => {} });
    await client.command("pause", OWNER);
    expect(daemon.projects[0]!.supervisor!.state).toBe("paused");
    expect(runner.sessions[0]!.closed).toBe(true);
    await daemon.stop();

    // Restarted with --no-discord: the stored pause holds and nothing starts.
    const started = runner.sessions.length;
    daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, log: () => {} });
    expect(daemon.projects[0]!.supervisor!.state).toBe("paused");
    expect(runner.sessions.length).toBe(started);
    // While it runs agents without Discord, a terminal cannot prove it is the owner (docs/guide/authority.md).
    const refused = await orchid(repo, ["resume"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/Stop Orchid \(Ctrl-C.*run `orchid resume` again, then start it again: orchid supervise --no-discord/);
    expect(pausedIn(repo)).toBe(true);
    await daemon.stop();

    // Stopped, the owner's terminal acts on the ledger, and the next start runs the orchestrator.
    const lifted = await orchid(repo, ["resume"]);
    expect(lifted).toMatchObject({ code: 0, out: "Pause lifted: the orchestrator starts when `orchid supervise` runs." });
    expect(pausedIn(repo)).toBe(false);
    expect((await orchid(repo, ["resume"])).out).toBe("Not paused.");
    daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, log: () => {} });
    try {
      expect(daemon.projects[0]!.supervisor!.state).toBe("running");
      expect(runner.sessions.length).toBe(started + 1);
    } finally {
      await daemon.stop();
    }

    // orchid pause stores the same pause /orchid pause does.
    expect((await orchid(repo, ["pause"])).out).toBe("Paused: the orchestrator does not start until `orchid resume`.");
    expect((await orchid(repo, ["pause"])).out).toBe("Already paused.");
    expect(pausedIn(repo)).toBe(true);
  });

  it("refuses an agent", async () => {
    const repo = tempRepo();
    for (const env of [{ ORCHID_ROLE: "orchestrator" }, { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "w" }, { ORCHID_SUPERVISED: "1" }]) {
      for (const verb of ["pause", "resume"]) {
        const r = await orchid(repo, [verb], env);
        expect(r.code, `${verb} ${JSON.stringify(env)}`).toBe(1);
        expect(r.err).toMatch(/Only the owner pauses or resumes Orchid/);
      }
    }
    expect(pausedIn(repo)).toBe(false);
  });

  it("with a running daemon, takes effect without a restart once confirmed in Discord", async () => {
    const repo = tempRepo();
    const client = discord();
    const runner = new FakeSessionRunner();
    const daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, log: () => {} });
    try {
      const r = daemon.projects[0]!;
      const sup = r.supervisor!;
      expect(sup.state).toBe("running");
      const press = async (argv: string[]) => {
        const asked = await orchid(repo, argv);
        expect(asked.out).toMatch(/^Confirm in Discord: question #(\d+)/);
        const id = Number(/#(\d+)/.exec(asked.out)![1]);
        await r.bot!.sync();
        await client.press(r.project.ledger.getQuestion(id)!.discord_message_id!, `q:${id}:run`, OWNER);
        return r.project.ledger.getQuestion(id)!;
      };

      expect(await press(["pause"])).toMatchObject({ status: "answered", answer: "Done: Paused." });
      expect(sup.state).toBe("paused");
      // All Claude use stopped: the session is closed.
      expect(runner.sessions[0]!.closed).toBe(true);
      expect(await press(["resume"])).toMatchObject({ status: "answered", answer: "Done: Resumed." });
      // A fresh orchestrator starts, as after /orchid resume.
      expect(sup.state).toBe("running");
      expect(runner.sessions).toHaveLength(2);
    } finally {
      await daemon.stop();
    }
  });

  it("holds every Orchid actor but the safety hooks and the Discord mirror while paused", async () => {
    const repo = tempRepo();
    await orchid(repo, ["pause"]);
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    try {
      for (const name of ["autoLand", "schedules", "healthSweep", "supervisorTimer", "githubSync", "releases", "approvals"] as const) expect(actorRuns(l, DEFAULT_CONFIG, name), name).toBe(false);
      for (const name of ["hooks", "discordSync"] as const) expect(actorRuns(l, DEFAULT_CONFIG, name), name).toBe(true);
    } finally {
      l.close();
    }
    expect((await orchid(repo, ["actors"])).out.split("\n").find((x) => x.startsWith("autoLand"))).toMatch(/held \(paused\)/);
    await orchid(repo, ["resume"]);
    expect((await orchid(repo, ["actors"])).out.split("\n").find((x) => x.startsWith("autoLand"))).toMatch(/^autoLand\s+on /);
  });

  it("--all pauses and resumes every project recorded on this machine; an agent is refused", async () => {
    const a = tempRepo();
    const b = tempRepo();
    const db = path.join(tempDir(), "account.db");
    const env = { ORCHID_ACCOUNT_DB: db };
    expect((await orchid(a, ["pause", "--all"], env)).err).toMatch(/No Orchid projects are recorded/);
    await orchid(a, ["status"]);
    await orchid(b, ["status"]);
    const account = new Account(db);
    for (const root of [a, b, path.join(tempDir(), "gone")]) account.claim({ root, name: path.basename(root), open: 0, wanting: false, share: 1, priority: 0, maxStreams: 3 }, 0);
    account.close();

    const agent = await orchid(a, ["pause", "--all"], { ...env, ORCHID_ROLE: "orchestrator" });
    expect(agent.code).toBe(1);
    expect(agent.err).toMatch(/Only the owner pauses or resumes Orchid/);
    expect(pausedIn(a) || pausedIn(b)).toBe(false);

    const paused = await orchid(a, ["pause", "--all"], env);
    expect(paused.code).toBe(0);
    const said = "Paused: the orchestrator does not start until `orchid resume`.";
    expect(paused.out.split("\n").sort()).toEqual([`[${path.basename(a)}] ${said}`, `[${path.basename(b)}] ${said}`].sort());
    expect(pausedIn(a) && pausedIn(b)).toBe(true);
    expect((await orchid(b, ["resume", "--all"], env)).code).toBe(0);
    expect(pausedIn(a) || pausedIn(b)).toBe(false);
  });
});

// Guard for the class "an owner command that answers only for its own state" (#538): `orchid resume`
// speaks for every state that holds work, and names `orchid idle off` for Idle, which it leaves on.
describe("orchid resume speaks for Idle too (#538)", () => {
  const idleIn = async (repo: string) => (await orchid(repo, ["idle", "status"])).out;

  it("neither paused nor idle: says so, changes nothing", async () => {
    const repo = tempRepo();
    expect(await orchid(repo, ["resume"])).toMatchObject({ code: 0, out: "Not paused." });
    expect(await idleIn(repo)).toBe("Not idle.");
  });

  it("paused only: lifts the pause and says nothing of Idle", async () => {
    const repo = tempRepo();
    await orchid(repo, ["pause"]);
    expect((await orchid(repo, ["resume"])).out).toBe("Pause lifted: the orchestrator starts when `orchid supervise` runs.");
    expect(pausedIn(repo)).toBe(false);
  });

  it("idle only: names Idle, who turned it on, and `orchid idle off`, and leaves Idle on", async () => {
    const repo = tempRepo();
    await orchid(repo, ["idle"]);
    const r = await orchid(repo, ["resume"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^Not paused\. Idle since \S+, turned on by you: no new development starts\. `orchid idle off` turns it off\.$/);
    expect(await idleIn(repo)).toMatch(/^Idle since /);
    // The command it names does lift Idle.
    expect((await orchid(repo, ["idle", "off"])).out).toBe("Idle is off; development continues.");
  });

  it("paused and idle: lifts the pause, and says Idle stays on with `orchid idle off`", async () => {
    const repo = tempRepo();
    await orchid(repo, ["pause"]);
    await orchid(repo, ["idle"]);
    const r = await orchid(repo, ["resume"]);
    expect(r.out).toMatch(/^Pause lifted: the orchestrator starts when `orchid supervise` runs\. Idle since \S+, turned on by you: no new development starts\. `orchid idle off` turns it off\.$/);
    expect(pausedIn(repo)).toBe(false);
    expect(await idleIn(repo)).toMatch(/^Idle since /);
  });

  it("a config that does not load never blocks a resume or the Idle commands, and is named beside the answer (#432)", async () => {
    const repo = tempRepo();
    for (const verb of ["pause", "idle"]) expect((await orchid(repo, [verb])).code).toBe(0);
    writeFileSync(path.join(repo, "orchid.config.json"), "{ broken");
    const said = /^orchid\.config\.json is not valid JSON: .+ This command can't read your working hours from it, and a running Orchid may not follow them until it loads\.$/;
    const status = await orchid(repo, ["idle", "status"]);
    expect(status).toMatchObject({ code: 0, out: expect.stringMatching(/^Idle since .+ turned on by /) });
    expect(status.err).toMatch(said);
    const resumed = await orchid(repo, ["resume"]);
    expect(resumed).toMatchObject({ code: 0, out: expect.stringMatching(/^Pause lifted: .+ Idle since /) });
    expect(resumed.err).toMatch(said);
    expect(pausedIn(repo)).toBe(false);
    expect(await orchid(repo, ["idle", "off"])).toMatchObject({ code: 0, out: "Idle is off; development continues.", err: expect.stringMatching(said) });
    // Mended: nothing more to say.
    writeFileSync(path.join(repo, "orchid.config.json"), "{}");
    expect(await orchid(repo, ["idle", "status"])).toEqual({ code: 0, out: "Not idle.", err: "" });
  });

  it("`orchid status` shows the state with a config that does not load, and names it (#432)", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, ["task", "add", "T1", "Page"])).code).toBe(0);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ contextThreshold: 5 }));
    for (const extra of [[], ["--no-reconcile"], ["--json"]]) {
      const status = await orchid(repo, ["status", ...extra]);
      expect(status, extra.join()).toMatchObject({ code: 0, out: expect.stringContaining("T1") });
      expect(status.err).toContain("orchid.config.json: contextThreshold must be between 0 and 1, got 5.");
    }
    writeFileSync(path.join(repo, "orchid.config.json"), "{}");
    expect((await orchid(repo, ["status"])).err).toBe("");
  });
});
