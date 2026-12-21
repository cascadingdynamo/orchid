import { existsSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { startDashboard } from "../src/dashboard.js";
import { runAsOwner, startDaemon, type Daemon } from "../src/daemon.js";
import type { Supervision } from "../src/authority/index.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { expectMode, NO_SUCH_PID, tempDir, tempRepo, testEnv } from "./helpers.js";
import { browserCommand, installLauncher, launcherEntry, linkRequestFile, openInBrowser, writeLinkFile } from "../src/dashboard-link.js";
import { dashboardRecordFile } from "../src/dashboard-status.js";
import { dashboardCheck } from "../src/setup/doctor.js";
import { readdirSync, statSync } from "node:fs";
import { OWNER_TERMINAL_COMMANDS } from "../src/daemon/agent-call.js";
import { recordRunningUserDir, writePrivateFile } from "../src/setup/env.js";
import { windowsProgram } from "../src/shell/system-program.js";

const RUNNING: Supervision = { running: true, pid: 1, token: null, discord: true, at: "" };
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, sup?: Supervision) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), supervision: sup ? () => sup : () => ({ running: false }) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function dashboard(repo: string, file = path.join(tempDir(), "orchid", "dashboard-link")): Promise<{ daemon: Daemon; server: Server; log: string[]; file: string }> {
  const daemon = await startDaemon({ projects: [{ name: "app", root: repo, supervise: false }], runner: new FakeSessionRunner(), log: () => {}, watchMs: 0 });
  const log: string[] = [];
  const server = await startDashboard(daemon.projects, 0, "127.0.0.1", undefined, { log: (l) => log.push(l), linkFile: file, oneRun: true, requestPollMs: 20 });
  cleanup.push(async () => {
    server.close();
    await daemon.stop();
  });
  return { daemon, server, log, file };
}

it("explains how to show the dashboard alone without Discord or agents (#571)", async () => {
  const help = await orchid(tempDir(), ["supervise", "--help"]);
  expect(help.code).toBe(0);
  expect(help.out.replace(/\s+/g, " ")).toContain("--watch-only show project status in Discord without starting agents. Use --no-discord --dashboard 7420");
});

describe("orchid dashboard --link", () => {
  it("reports the live port independently of the saved setting and the private link (#558)", async () => {
    const repo = tempRepo();
    const env = { XDG_CONFIG_HOME: tempDir() };
    const { server, file, log } = await dashboard(repo, path.join(env.XDG_CONFIG_HOME, "orchid", "dashboard-link"));
    const { port } = server.address() as { port: number };
    const url = `http://127.0.0.1:${port}`;
    const record = dashboardRecordFile(path.dirname(file));
    expectMode(record, 0o600);
    const before = readFileSync(file, "utf8").trim();
    const status = await orchid(repo, ["dashboard"], env);
    expect(status.code).toBe(0);
    expect(status.out).toContain(`Dashboard running at ${url}. This computer only.`);
    expect(status.out).toContain("This run uses --dashboard");
    expect(status.out).toContain("Saved setting — Off.");
    expect(dashboardCheck(env).detail).toBe(status.out);
    expect(readFileSync(file, "utf8").trim()).toBe(before);
    const r = await orchid(repo, ["dashboard", "--link"], env);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(url);
    expect(r.out).toContain("orchid dashboard --open");
    expect(status.out + log.join("\n") + r.out + r.err + readFileSync(record, "utf8")).not.toMatch(/\?t=|app menu/);
    const after = readFileSync(file, "utf8").trim();
    expect(after).not.toBe(before);
    expect((await fetch(before, { redirect: "manual" })).headers.get("set-cookie")).toBeNull();
    expect((await fetch(after, { redirect: "manual" })).headers.get("set-cookie")).toContain("HttpOnly");
    expect(existsSync(file)).toBe(false);
    expect((await orchid(repo, ["dashboard"], env)).out).toBe(status.out);
    expect((await orchid(repo, ["dashboard", "--link"], env)).code).toBe(0);
    expect(readFileSync(file, "utf8").trim()).not.toBe(after);
    server.close();
    expect(existsSync(record)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect((await orchid(repo, ["dashboard"], env)).out).toContain("Orchid is not running.");
  });

  it("an agent or unconfirmed shell never requests or rotates the live link", async () => {
    const repo = tempRepo();
    const env = { XDG_CONFIG_HOME: tempDir() };
    const { file } = await dashboard(repo, path.join(env.XDG_CONFIG_HOME, "orchid", "dashboard-link"));
    const before = readFileSync(file, "utf8");
    const r = await orchid(repo, ["dashboard", "--link"], { ...env, ORCHID_ROLE: "worker" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Only the owner gets a dashboard link");
    const ask = await orchid(repo, ["dashboard", "--link"], env, RUNNING);
    expect(ask.out).toMatch(/^Confirm in Discord: question #\d+ in #inbox/);
    const refused = await orchid(repo, ["dashboard", "--link"], env, { ...RUNNING, discord: false });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("orchid dashboard --open");
    expect(refused.err).not.toMatch(/Ctrl\+C|Discord/);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(linkRequestFile(file))).toBe(false);
  });

  it("confirmed in Discord, rewrites the link file and prints no link anywhere", async () => {
    const repo = tempRepo();
    const { log, file } = await dashboard(repo);
    const before = readFileSync(file, "utf8");
    const r = await runAsOwner(repo, ["dashboard", "--link"]);
    expect(r.code).toBe(0);
    expect(r.output).toBe("A new one-time dashboard link is ready. Run `orchid dashboard --open`.");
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

  async function open(env: NodeJS.ProcessEnv, opened: string[], extra: { dashboardWaitMs?: number; home?: string } = {}, cwd = tempDir()) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["dashboard", "--open"], { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), openUrl: (u) => opened.push(u), ...extra });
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

  it("asks for the live port's link if the file names a different port", async () => {
    const xdg = config();
    const { file, server } = await dashboard(tempRepo(), linkIn(xdg));
    const { port } = server.address() as { port: number };
    writeLinkFile(file, "http://127.0.0.1:1/?t=old");
    const opened: string[] = [];
    const r = await open({ XDG_CONFIG_HOME: xdg }, opened);
    expect(r.code, r.err).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain(`http://127.0.0.1:${port}/`);
    expect((await fetch(opened[0]!, { redirect: "manual" })).headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("says how to start one when no dashboard answers", async () => {
    const opened: string[] = [];
    const r = await open({ XDG_CONFIG_HOME: config() }, opened, { dashboardWaitMs: 100 });
    expect(r.code).toBe(1);
    expect(r.err).toContain("orchid supervise --dashboard 7420");
    expect(opened).toEqual([]);
  });

  it("a recent link left by a crashed server or an invalid record never opens (#558)", async () => {
    const xdg = config();
    const env = { XDG_CONFIG_HOME: xdg };
    const { server, file } = await dashboard(tempRepo(), linkIn(xdg));
    const record = dashboardRecordFile(path.dirname(file));
    const old = JSON.parse(readFileSync(record, "utf8"));
    const before = readFileSync(file, "utf8").trim();
    server.close();
    writeLinkFile(file, before);
    const opened: string[] = [];
    writePrivateFile(record, JSON.stringify({ ...old, pid: NO_SUCH_PID }));
    expect((await open(env, opened)).err).toContain("Orchid is not running.");
    writePrivateFile(record, JSON.stringify({ ...old, dashboard: { ...old.dashboard, port: 70000 } }));
    expect((await open(env, opened)).err).toContain("could not verify");
    expect(dashboardCheck(env).level).toBe("warn");
    expect(opened).toEqual([]);
    expect(existsSync(linkRequestFile(file))).toBe(false);
  });

  it("saving on while stopped points to a normal start across commands and doctor (#558)", async () => {
    const repo = tempRepo();
    const env = { XDG_CONFIG_HOME: config() };
    expect((await orchid(repo, ["dashboard", "on"], env)).code).toBe(0);
    const status = await orchid(repo, ["dashboard"], env);
    expect(status.out).toContain("Orchid is not running.");
    expect(status.out).toContain("Saved setting — On, port 7420");
    expect(status.out).toContain("`orchid supervise`");
    expect(status.out).not.toMatch(/--dashboard|--open|app menu/);
    expect(dashboardCheck(env).detail).toBe(status.out);
    const opened: string[] = [];
    expect((await open(env, opened)).err).toContain(status.out);
    expect(opened).toEqual([]);
    expect((await orchid(repo, ["dashboard", "--link"], env)).err).toContain(status.out);
    recordRunningUserDir(env);
    expect((await orchid(repo, ["dashboard"], env)).out).toContain("Orchid is running without a dashboard.");
    expect((await orchid(repo, ["dashboard", "off"], env)).code).toBe(0);
    expect((await orchid(repo, ["dashboard"], env)).out).toContain("Run `orchid dashboard on` to start");
  });

  // #188: the shell may set XDG_CONFIG_HOME where the service does not; the link is in the running Orchid's folder.
  it("uses the folder the running Orchid recorded when this shell sets XDG_CONFIG_HOME and the service does not", async () => {
    const home = tempDir();
    const service = path.join(home, ".config");
    recordRunningUserDir({}, "linux", home);
    const { file } = await dashboard(tempRepo(), linkIn(service));
    const link = readFileSync(file, "utf8").trim();
    const opened: string[] = [];
    const r = await open({ XDG_CONFIG_HOME: config() }, opened, { home });
    expect(r.code).toBe(0);
    expect(opened).toEqual([link]);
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

describe("opening the browser without the link on a command line", () => {
  const link = "http://127.0.0.1:7420/?t=abc_DEF-1";

  it("opens a private page that forwards to the link, then deletes it once the link is used", async () => {
    const dir = tempDir();
    const launched: string[] = [];
    let seen = "";
    let used = false;
    const done = openInBrowser(link, dir, {
      launch: (target) => {
        launched.push(target);
        seen = readFileSync(target, "utf8");
        expectMode(target, 0o600);
        setTimeout(() => (used = true), 30);
      },
      until: () => used,
      pollMs: 10,
    });
    await done;
    expect(launched).toHaveLength(1);
    expect(launched[0]).not.toContain("?t=");
    expect(path.dirname(launched[0]!)).toBe(dir);
    expect(launched[0]).toMatch(/\.html$/);
    // Forwards by meta refresh and by script, with a plain link if a browser blocks both.
    expect(seen).toContain(`<meta http-equiv="refresh" content="0;url=${link}">`);
    expect(seen).toContain(`location.replace(${JSON.stringify(link)})`);
    expect(seen).toContain(`href="${link}"`);
    expect(seen).toContain('<meta name="referrer" content="no-referrer">');
    expect(readdirSync(dir)).toEqual([]);
  });

  it("deletes the page after a while even when the link is never used, and sweeps pages a killed run left", async () => {
    const dir = tempDir();
    const old = path.join(dir, "open-stale.html");
    await import("node:fs").then((fs) => {
      fs.writeFileSync(old, "x");
      const t = new Date(Date.now() - 10 * 60_000);
      fs.utimesSync(old, t, t);
    });
    await openInBrowser(link, dir, { launch: () => {}, until: () => false, maxMs: 50, pollMs: 10 });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("hands the page's path to xdg-open, open or start, never the link", () => {
    expect(browserCommand("/c/o.html", "linux")).toEqual(["xdg-open", ["/c/o.html"]]);
    expect(browserCommand("/c/o.html", "darwin")).toEqual(["open", ["/c/o.html"]]);
    // #188: never through cmd.exe, which reads a `&` in the path (a profile folder named A&B) as a second command.
    expect(browserCommand("C:\\Users\\A&B\\o.html", "win32")).toEqual([windowsProgram("explorer.exe", "win32"), ["C:\\Users\\A&B\\o.html"]]);
    // By its absolute path in the Windows folder, never a bare name looked up in the working folder (#237).
    expect(path.win32.isAbsolute(browserCommand("C:\\o.html", "win32")[0])).toBe(true);
  });
});

describe("the launcher's Exec line", () => {
  it("escapes % as %% so the app menu does not read it as a field code", () => {
    expect(launcherEntry(["/opt/node", "/home/me/100%/dist/cli/main.js"], "/i.png")).toContain('Exec=/opt/node "/home/me/100%%/dist/cli/main.js" dashboard --open\n');
  });
});
