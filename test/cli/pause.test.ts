import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { tempRepo } from "../helpers.js";

const OWNER = "owner-1";

/** The CLI as a terminal runs it: who is supervising comes from the daemon's lock, as for real. */
async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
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
    await daemon.stop();

    // Restarted with --no-discord: the stored pause holds and nothing starts.
    const started = runner.sessions.length;
    daemon = await startDaemon({ projects: [{ name: "app", root: repo }], runner, log: () => {} });
    expect(daemon.projects[0]!.supervisor!.state).toBe("paused");
    expect(runner.sessions.length).toBe(started);
    // While it runs agents without Discord, a terminal cannot prove it is the owner (docs/guide/authority.md).
    const refused = await orchid(repo, ["resume"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/Stop Orchid and run it again/);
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
      expect(await press(["resume"])).toMatchObject({ status: "answered", answer: "Done: Resumed." });
      // The same session carries on, as after /orchid resume.
      expect(sup.state).toBe("running");
      expect(runner.sessions).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });
});
