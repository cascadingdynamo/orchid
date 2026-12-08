import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { startDashboard } from "../src/dashboard.js";
import { runAsOwner, startDaemon, type Daemon } from "../src/daemon.js";
import type { Supervision } from "../src/authority/index.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { tempRepo } from "./helpers.js";

const RUNNING: Supervision = { running: true, pid: 1, token: null, discord: true, at: "" };
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, sup?: Supervision) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), supervision: sup ? () => sup : () => ({ running: false }) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function dashboard(repo: string): Promise<{ daemon: Daemon; server: Server; log: string[] }> {
  const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), log: () => {}, watchMs: 0 });
  const log: string[] = [];
  const server = await startDashboard(daemon.projects, 0, "127.0.0.1", undefined, { log: (l) => log.push(l) });
  cleanup.push(async () => {
    server.close();
    await daemon.stop();
  });
  return { daemon, server, log };
}

describe("orchid dashboard --link", () => {
  it("is refused to an agent", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["dashboard", "--link"], { ORCHID_ROLE: "worker" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Only the owner gets a dashboard link");
  });

  it("from a terminal while agents run, asks the owner in Discord first", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["dashboard", "--link"], {}, RUNNING);
    expect(r.out).toMatch(/^Confirm in Discord: question #\d+ in #inbox/);
  });

  it("confirmed in Discord, prints a fresh link in the dashboard's terminal and none in the answer", async () => {
    const repo = tempRepo();
    const { log } = await dashboard(repo);
    const before = log.length;
    const r = await runAsOwner(repo, ["dashboard", "--link"]);
    expect(r.code).toBe(0);
    expect(r.output).toBe("A new one-time dashboard link is printed in the terminal where orchid supervise runs.");
    expect(r.output).not.toContain("?t=");
    expect(log.slice(before).join("\n")).toMatch(/http:\/\/127\.0\.0\.1:\d+\/\?t=/);
  });

  it("says how to start one when no dashboard runs here", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["dashboard", "--link"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("orchid supervise --dashboard 7420");
  });
});
