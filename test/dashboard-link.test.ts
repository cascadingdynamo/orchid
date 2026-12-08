import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { startDashboard } from "../src/dashboard.js";
import { runAsOwner, startDaemon, type Daemon } from "../src/daemon.js";
import type { Supervision } from "../src/authority/index.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { tempDir, tempRepo } from "./helpers.js";
import { installLauncher } from "../src/dashboard-link.js";
import { OWNER_TERMINAL_COMMANDS } from "../src/daemon/agent-call.js";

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

async function dashboard(repo: string, file = path.join(tempDir(), "orchid", "dashboard-link")): Promise<{ daemon: Daemon; server: Server; log: string[]; file: string }> {
  const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), log: () => {}, watchMs: 0 });
  const log: string[] = [];
  const server = await startDashboard(daemon.projects, 0, "127.0.0.1", undefined, { log: (l) => log.push(l), linkFile: file, requestPollMs: 20 });
  cleanup.push(async () => {
    server.close();
    await daemon.stop();
  });
  return { daemon, server, log, file };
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

  it("confirmed in Discord, rewrites the link file and prints no link anywhere", async () => {
    const repo = tempRepo();
    const { log, file } = await dashboard(repo);
    const before = readFileSync(file, "utf8");
    const r = await runAsOwner(repo, ["dashboard", "--link"]);
    expect(r.code).toBe(0);
    expect(r.output).toBe("A new one-time dashboard link is ready: run `orchid dashboard --open`, or use Orchid dashboard in your app menu.");
    expect(r.output).not.toContain("?t=");
    expect(readFileSync(file, "utf8")).not.toBe(before);
    expect(readFileSync(file, "utf8")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+\n$/);
    expect(log.join("\n")).not.toContain("?t=");
  });

  it("says how to start one when no dashboard runs here", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["dashboard", "--link"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("orchid supervise --dashboard 7420");
  });
});

describe("orchid dashboard --open", () => {
  const config = () => path.join(tempDir(), "config");
  const linkIn = (xdg: string) => path.join(xdg, "orchid", "dashboard-link");

  async function open(env: NodeJS.ProcessEnv, opened: string[], extra: { dashboardWaitMs?: number } = {}, cwd = tempDir()) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["dashboard", "--open"], { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), openUrl: (u) => opened.push(u), ...extra });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("opens the live link in the browser and prints nothing secret", async () => {
    const xdg = config();
    const { file } = await dashboard(tempRepo(), linkIn(xdg));
    const link = readFileSync(file, "utf8").trim();
    const opened: string[] = [];
    const r = await open({ XDG_CONFIG_HOME: xdg }, opened);
    expect(r.code).toBe(0);
    expect(opened).toEqual([link]);
    expect(r.out + r.err).not.toContain("?t=");
  });

  it("with no live link, asks the running dashboard for one", async () => {
    const xdg = config();
    const { file } = await dashboard(tempRepo(), linkIn(xdg));
    // Used: the file is gone.
    await fetch(readFileSync(file, "utf8").trim(), { redirect: "manual" });
    expect(existsSync(file)).toBe(false);
    const opened: string[] = [];
    const r = await open({ XDG_CONFIG_HOME: xdg }, opened);
    expect(r.code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+$/);
    expect((await fetch(opened[0]!, { redirect: "manual" })).headers.get("set-cookie")).toMatch(/HttpOnly/);
  });

  it("says how to start one when no dashboard answers", async () => {
    const opened: string[] = [];
    const r = await open({ XDG_CONFIG_HOME: config() }, opened, { dashboardWaitMs: 100 });
    expect(r.code).toBe(1);
    expect(r.err).toContain("orchid supervise --dashboard 7420");
    expect(opened).toEqual([]);
  });

  it("is refused in an agent's environment, and the daemon never runs it for an agent", async () => {
    const xdg = config();
    const repo = tempRepo();
    await dashboard(repo, linkIn(xdg));
    for (const marker of ["ORCHID_ROLE", "ORCHID_SESSION_ID", "ORCHID_SUPERVISED"]) {
      const opened: string[] = [];
      const r = await open({ XDG_CONFIG_HOME: xdg, [marker]: "worker" }, opened, {}, repo);
      expect(r.code, marker).toBe(1);
      expect(r.err, marker).toContain("Only the owner opens the dashboard");
      expect(opened, marker).toEqual([]);
    }
    expect(OWNER_TERMINAL_COMMANDS).toContain("dashboard");
  });
});

describe("the app-menu launcher", () => {
  it("writes a desktop entry named Orchid dashboard that runs `orchid dashboard --open`", () => {
    const data = tempDir();
    const file = installLauncher({ command: ["/opt/node/bin/node", "/home/me/My Orchid/dist/cli/main.js"], orchidRoot: path.resolve(__dirname, ".."), env: { XDG_DATA_HOME: data } });
    expect(file).toBe(path.join(data, "applications", "orchid-dashboard.desktop"));
    const text = readFileSync(file, "utf8");
    expect(text.split("\n").slice(0, 8)).toEqual([
      "[Desktop Entry]",
      "Type=Application",
      "Name=Orchid dashboard",
      "Comment=Open Orchid's status page, signed in, in your browser",
      'Exec=/opt/node/bin/node "/home/me/My Orchid/dist/cli/main.js" dashboard --open',
      `Icon=${path.resolve(__dirname, "..", "assets", "brand", "orchid-icon-transparent.png")}`,
      "Terminal=false",
      "Categories=Development;",
    ]);
  });

  it("without the brand kit, writes the icon Orchid carries beside the entry", () => {
    const data = tempDir();
    const file = installLauncher({ command: ["/n", "/m.js"], orchidRoot: tempDir(), env: { XDG_DATA_HOME: data } });
    const icon = path.join(data, "icons", "orchid-dashboard.svg");
    expect(readFileSync(file, "utf8")).toContain(`Icon=${icon}\n`);
    expect(readFileSync(icon, "utf8")).toContain("<svg");
  });
});
