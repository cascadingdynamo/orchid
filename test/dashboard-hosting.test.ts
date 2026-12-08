import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/app.js";
import { startDashboard, type DashboardOptions } from "../src/dashboard.js";
import { keyMatches, LOGIN_TRIES_PER_ADDRESS, LoginLimiter, newAccessKey, LOGIN_WINDOW_MS, LOGIN_TRIES_ALL, type StoredKey } from "../src/dashboard-access.js";
import { followDashboardSetting, hostPlan } from "../src/dashboard-host.js";
import { LOGIN_TEXT } from "../src/dashboard-login.js";
import { DEFAULT_SETTINGS, listenAddress, NO_KEY_REFUSAL, readDashboardSettings, whoCanSee, writeDashboardSettings } from "../src/dashboard-settings.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { dashboardCheck } from "../src/setup/doctor.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { tempDir, tempRepo } from "./helpers.js";

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** This machine's first non-loopback IPv4 address, as another device on the network reaches it; undefined on a machine without one. */
const lanIp = Object.values(os.networkInterfaces())
  .flat()
  .find((a) => a && a.family === "IPv4" && !a.internal)?.address;

const made = newAccessKey();
const KEY = made.key;
const STORED: StoredKey = made.stored;

async function daemon(): Promise<Daemon> {
  const d = await startDaemon({ projects: [{ name: "secret-project", root: tempRepo() }], runner: new FakeSessionRunner(), log: () => {}, watchMs: 0 });
  cleanup.push(() => d.stop());
  return d;
}

async function serve(host: string, opts: DashboardOptions = {}): Promise<{ port: number; server: Server; daemon: Daemon }> {
  const d = await daemon();
  const server = await startDashboard(d.projects, 0, host, undefined, { linkFile: path.join(tempDir(), "orchid", "dashboard-link"), ...opts });
  cleanup.push(async () => void server.close());
  return { port: (server.address() as { port: number }).port, server, daemon: d };
}

interface Reply {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

/** A raw request to `to` (an address of this machine), with any Host and headers. */
function call(to: string, port: number, o: { path?: string; method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: to, port, path: o.path ?? "/", method: o.method ?? "GET", headers: o.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

/** Sign in at /login with this key, as the form posts it. */
function signIn(to: string, port: number, key: string, headers: Record<string, string> = {}): Promise<Reply> {
  return call(to, port, { path: "/login", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", host: `${to}:${port}`, ...headers }, body: new URLSearchParams({ key }).toString() });
}

const cookieOf = (r: Reply) => String(r.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;

describe("hosted dashboard: binding", () => {
  it("refuses to listen beyond this machine without an access key, and says why", async () => {
    const d = await daemon();
    await expect(startDashboard(d.projects, 0, "0.0.0.0")).rejects.toThrow(NO_KEY_REFUSAL);
    if (lanIp) await expect(startDashboard(d.projects, 0, lanIp)).rejects.toThrow(NO_KEY_REFUSAL);
    // This machine only needs no key.
    const s = await startDashboard(d.projects, 0, "127.0.0.1");
    s.close();
  });

  it.skipIf(!lanIp)("with a key, another device on the network signs in and reads the page", async () => {
    const { port } = await serve("0.0.0.0", { accessKey: STORED });
    const at = lanIp!;
    const host = { host: `${at}:${port}` };
    // Not signed in: the page sends you to sign in, and the data answers nothing.
    const first = await call(at, port, { headers: host });
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe("/login");
    expect((await call(at, port, { path: "/api/view", headers: host })).status).toBe(401);
    expect((await call(at, port, { path: "/api/status", headers: host })).status).toBe(401);
    // The sign-in page tells nothing about the project.
    const login = await call(at, port, { path: "/login", headers: host });
    expect(login.status).toBe(200);
    expect(login.body).toContain(LOGIN_TEXT.title);
    expect(login.body).not.toContain("secret-project");
    expect(login.body).not.toContain("<script");
    // A wrong key: the page again, saying so.
    const wrong = await signIn(at, port, "abcde-abcde-abcde-abcde-abcde-abcde");
    expect(wrong.status).toBe(401);
    expect(wrong.body).toContain(LOGIN_TEXT.wrong);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    // The right key, typed in capitals with spaces, opens a session.
    const ok = await signIn(at, port, ` ${KEY.toUpperCase().replace(/-/g, " ")} `);
    expect(ok.status).toBe(303);
    expect(ok.headers.location).toBe("/");
    const set = ok.headers["set-cookie"]![0]!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(set).not.toMatch(/Secure/);
    const cookie = cookieOf(ok);
    const page = await call(at, port, { headers: { ...host, cookie } });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<span>secret-project</span>");
    // Read-only for now: the state button is disabled and actions are refused (#167 adds them).
    expect(page.body).toContain("disabled");
    expect(page.body).toContain("Sign out");
    const act = await call(at, port, { path: "/api/action", method: "POST", headers: { ...host, cookie, "content-type": "application/json" }, body: JSON.stringify({ project: "secret-project", action: "idle" }) });
    expect(act.status).toBe(403);
    expect((await call(at, port, { path: "/api/view", headers: { ...host, cookie } })).status).toBe(200);
  });

  it.skipIf(!lanIp)("a device on the network naming 127.0.0.1 as its Host is still not this machine", async () => {
    const { port } = await serve("0.0.0.0", { accessKey: STORED });
    const r = await call(lanIp!, port, { headers: { host: `127.0.0.1:${port}` } });
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe("/login");
  });
});

describe("hosted dashboard: through a proxy", () => {
  /** What Tailscale serve or Caddy sends: its own name as Host, and X-Forwarded-*. */
  const proxied = (port: number, extra: Record<string, string> = {}) => ({ host: "orchid.tail1234.ts.net", "x-forwarded-for": "100.64.0.7", ...extra });

  it("with a key, a proxied request signs in first; the cookie is Secure over HTTPS", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    const first = await call("127.0.0.1", port, { headers: proxied(port) });
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe("/login");
    const ok = await signIn("127.0.0.1", port, KEY, { ...proxied(port), "x-forwarded-proto": "https", origin: "https://orchid.tail1234.ts.net" });
    expect(ok.status).toBe(303);
    expect(ok.headers["set-cookie"]![0]).toMatch(/; Secure/);
    const page = await call("127.0.0.1", port, { headers: { ...proxied(port), cookie: cookieOf(ok) } });
    expect(page.status).toBe(200);
    expect(page.body).toContain("secret-project");
  });

  it("answers only at the names it was given: DNS rebinding gets nothing", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    expect((await call("127.0.0.1", port, { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await call("127.0.0.1", port, { path: "/login", headers: { host: `evil.example:${port}` } })).status).toBe(403);
    // A bare IP address is answered only when the page is served on the network.
    expect((await call("127.0.0.1", port, { headers: { host: "192.168.1.20" } })).status).toBe(403);
  });

  it("refuses a sign-in posted from another site", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    const r = await signIn("127.0.0.1", port, KEY, { ...proxied(port), origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.body).toContain(LOGIN_TEXT["bad-request"]);
  });

  it("limits wrong keys: after five, even the right one waits", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    for (let i = 0; i < LOGIN_TRIES_PER_ADDRESS; i++) expect((await signIn("127.0.0.1", port, "nope", proxied(port))).status).toBe(401);
    const r = await signIn("127.0.0.1", port, KEY, proxied(port));
    expect(r.status).toBe(429);
    expect(r.headers["retry-after"]).toBeDefined();
    expect(r.body).toContain("Too many wrong keys. Try again in 15 min.");
    expect(r.headers["set-cookie"]).toBeUndefined();
  });

  it("signing out ends the session", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    const cookie = cookieOf(await signIn("127.0.0.1", port, KEY, proxied(port)));
    const out = await call("127.0.0.1", port, { path: "/logout", method: "POST", headers: { ...proxied(port), cookie } });
    expect(out.status).toBe(303);
    expect(out.headers.location).toBe("/login?n=signed-out");
    expect(out.headers["set-cookie"]![0]).toMatch(/Max-Age=0/);
    const after = await call("127.0.0.1", port, { headers: { ...proxied(port), cookie } });
    expect(after.headers.location).toBe("/login?n=ended");
    expect((await call("127.0.0.1", port, { path: "/login?n=ended", headers: proxied(port) })).body).toContain(LOGIN_TEXT.ended);
  });

  it("sends a strict policy: nothing from outside, never framed", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    const login = await call("127.0.0.1", port, { path: "/login", headers: proxied(port) });
    expect(login.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(login.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(login.headers["content-security-policy"]).not.toContain("script-src");
    expect(login.headers["x-frame-options"]).toBe("DENY");
    const page = await call("127.0.0.1", port, { headers: { host: `127.0.0.1:${port}` } });
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("without a key, keeps today's behaviour: no sign-in page, given names read-only", async () => {
    const { port } = await serve("127.0.0.1", { allowHosts: ["orchid.tail1234.ts.net"] });
    expect((await call("127.0.0.1", port, { path: "/login", headers: proxied(port) })).status).toBe(404);
    expect((await call("127.0.0.1", port, { headers: proxied(port) })).status).toBe(200);
  });
});

describe("access key", () => {
  it("is kept as a salted hash and compared whatever the case and spacing", () => {
    expect(KEY).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){5}$/);
    expect(JSON.stringify(STORED)).not.toContain(KEY.replace(/-/g, ""));
    expect(keyMatches(KEY, STORED)).toBe(true);
    expect(keyMatches(KEY.toUpperCase().replace(/-/g, ""), STORED)).toBe(true);
    expect(keyMatches(KEY.slice(0, -1) + (KEY.endsWith("a") ? "b" : "a"), STORED)).toBe(false);
    expect(keyMatches(newAccessKey().key, STORED)).toBe(false);
  });

  it("limits wrong keys per address and from everywhere together, for 15 minutes", () => {
    let t = 0;
    const l = new LoginLimiter(() => t);
    for (let i = 0; i < LOGIN_TRIES_PER_ADDRESS; i++) l.fail("a");
    expect(l.wait("a")).toBe(LOGIN_WINDOW_MS);
    expect(l.wait("b")).toBe(0);
    for (let i = 0; i < LOGIN_TRIES_ALL; i++) l.fail(`x${i}`);
    expect(l.wait("b")).toBeGreaterThan(0);
    t = LOGIN_WINDOW_MS;
    expect(l.wait("a")).toBe(0);
    expect(l.wait("b")).toBe(0);
  });
});

describe("dashboard setting", () => {
  const file = () => path.join(tempDir(), "orchid", "dashboard.json");

  it("is off by default, and network sharing without a key stays on this machine", () => {
    const f = file();
    expect(readDashboardSettings(f)).toEqual(DEFAULT_SETTINGS);
    expect(whoCanSee(readDashboardSettings(f))).toMatch(/^Off:/);
    const s = writeDashboardSettings(f, { on: true, network: true });
    expect(listenAddress(s)).toEqual({ host: "127.0.0.1", refused: NO_KEY_REFUSAL });
    expect(whoCanSee(s)).toContain("this computer only");
    expect(dashboardCheck({ XDG_CONFIG_HOME: path.dirname(path.dirname(f)) })).toMatchObject({ name: "Dashboard", level: "warn" });
    const keyed = writeDashboardSettings(f, { key: STORED });
    expect(listenAddress(keyed)).toEqual({ host: "0.0.0.0" });
    expect(whoCanSee(keyed)).toContain("shared on your network");
    expect(dashboardCheck({ XDG_CONFIG_HOME: path.dirname(path.dirname(f)) })).toMatchObject({ level: "ok", detail: whoCanSee(keyed) });
    if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  it("a running Orchid follows it: on starts the page, off closes it", async () => {
    const d = await daemon();
    const f = file();
    const port = await freePort();
    const log: string[] = [];
    const follower = followDashboardSetting({ settingsFile: f, log: (l) => log.push(l), pollMs: 20, start: (p) => startDashboard(d.projects, p.port, p.host, undefined, { allowHosts: p.allowHosts, accessKey: p.accessKey }) });
    cleanup.push(() => follower.stop());
    await follower.check();
    await expect(call("127.0.0.1", port)).rejects.toThrow();
    writeDashboardSettings(f, { on: true, port });
    await waitFor(async () => (await call("127.0.0.1", port, { headers: { host: `127.0.0.1:${port}` } }).catch(() => undefined))?.status === 200);
    expect(log).toContain(`Dashboard on http://127.0.0.1:${port}`);
    writeDashboardSettings(f, { on: false });
    await waitFor(async () => (await call("127.0.0.1", port).catch(() => undefined)) === undefined);
    expect(log).toContain("Dashboard off.");
  });

  it("plans network sharing only with a key", () => {
    expect(hostPlan({ ...DEFAULT_SETTINGS })).toBeUndefined();
    expect(hostPlan({ ...DEFAULT_SETTINGS, on: true, network: true })).toMatchObject({ host: "127.0.0.1", refused: NO_KEY_REFUSAL });
    expect(hostPlan({ ...DEFAULT_SETTINGS, on: true, network: true, key: STORED })).toMatchObject({ host: "0.0.0.0", accessKey: STORED });
  });
});

describe("orchid dashboard on, off, key", () => {
  async function cli(args: string[], env: NodeJS.ProcessEnv) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["dashboard", ...args], { cwd: tempDir(), env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("refuses network sharing until there is a key, then shows the key once and keeps only its hash", async () => {
    const xdg = tempDir();
    const env = { XDG_CONFIG_HOME: xdg };
    const f = path.join(xdg, "orchid", "dashboard.json");
    const refused = await cli(["on", "--network"], env);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("without an access key");
    expect(readDashboardSettings(f).on).toBe(false);

    const key = await cli(["key"], env);
    expect(key.code).toBe(0);
    const shown = /Access key: (\S+)/.exec(key.out)![1]!;
    expect(readFileSync(f, "utf8")).not.toContain(shown);
    expect(keyMatches(shown, readDashboardSettings(f).key!)).toBe(true);

    const on = await cli(["on", "--network", "--port", "7431", "--host", "Orchid.example.ts.net"], env);
    expect(on.code).toBe(0);
    expect(on.out).toContain("shared on your network");
    expect(readDashboardSettings(f)).toMatchObject({ on: true, network: true, port: 7431, hosts: ["orchid.example.ts.net"] });

    const status = await cli([], env);
    expect(status.out).toContain("shared on your network");

    const off = await cli(["off"], env);
    expect(off.out).toMatch(/^Off:/);
    expect(readDashboardSettings(f).on).toBe(false);
  });

  it("is for the owner's own terminal", async () => {
    const xdg = tempDir();
    for (const args of [["key"], ["on"], ["off"]]) {
      const r = await cli(args, { XDG_CONFIG_HOME: xdg, ORCHID_ROLE: "stream" });
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("Access key");
    }
    expect(existsSync(path.join(xdg, "orchid", "dashboard.json"))).toBe(false);
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

async function waitFor(ok: () => Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
}
