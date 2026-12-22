import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/app.js";
import { startDashboard, type DashboardOptions } from "../src/dashboard.js";
import { dashboardStatus } from "../src/dashboard-status.js";
import { keyMatches, MAX_SESSIONS, newAccessKey, Sessions, WRONG_KEY_ADDRESSES, WRONG_KEY_HELD, WRONG_KEY_STEPS, WRONG_KEY_WINDOW_MS, WrongKeys, type StoredKey } from "../src/dashboard-access.js";
import { closeNow, followDashboardSetting, hostPlan } from "../src/dashboard-host.js";
import { LOGIN_TEXT } from "../src/dashboard-login.js";
import { DEFAULT_SETTINGS, HOSTS_NEED_KEY, listenAddress, NO_KEY_REFUSAL, readDashboardSettings, servedHosts, whoCanSee, writeDashboardSettings } from "../src/dashboard-settings.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { dashboardCheck } from "../src/setup/doctor.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { expectMode, tempDir, tempRepo, testEnv } from "./helpers.js";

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
  const server = await startDashboard(d.projects, 0, host, undefined, { linkFile: path.join(tempDir(), "orchid", "dashboard-link"), wrongKeyDelayMs: 0, ...opts });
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
    // Post/redirect/get: reloading the page after a wrong key never posts it again.
    expect(wrong.status).toBe(303);
    expect(wrong.headers.location).toBe("/login?n=wrong");
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    expect((await call(at, port, { path: "/login?n=wrong", headers: host })).body).toContain(LOGIN_TEXT.wrong);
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
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe("/login?n=bad-request");
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect((await call("127.0.0.1", port, { path: "/login?n=bad-request", headers: proxied(port) })).body).toContain(LOGIN_TEXT["bad-request"]);
  });

  it("never locks the owner out: after a flood of wrong keys from the same address, the right key still signs in", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    // Behind a proxy every request comes from 127.0.0.1: these are "someone else", and the owner shares their address.
    for (let i = 0; i < 40; i++) expect((await signIn("127.0.0.1", port, "nope", proxied(port))).headers.location).toBe("/login?n=wrong");
    const r = await signIn("127.0.0.1", port, KEY, proxied(port));
    expect(r.status).toBe(303);
    expect(r.headers.location).toBe("/");
    expect(r.headers["set-cookie"]![0]).toMatch(/HttpOnly/);
  });

  // Counted, not timed (#218): at a load of about 40 the flood took longer to send than any fixed
  // time allowed, and "answered within 400 ms" failed with 7 of 18. The held answers are held for
  // a minute, so anything answered before they are let go was answered unheld.
  it("during a flood of parallel wrong keys, holds at most 32 answers and lets the right key in at once", async () => {
    const wrongKeys = new WrongKeys(Date.now, 60_000);
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"], wrongKeys });
    let answered = 0;
    const flood = Array.from({ length: WRONG_KEY_HELD + 18 }, () =>
      signIn("127.0.0.1", port, "nope", proxied(port)).then((r) => {
        answered++;
        return r;
      }),
    );
    // Every request past the cap comes back unheld while the 32 stay held (the test's timeout is the deadline).
    while (answered < 18 || wrongKeys.holding < WRONG_KEY_HELD) await new Promise((r) => setTimeout(r, 10));
    expect(answered).toBe(18);
    expect(wrongKeys.holding).toBe(WRONG_KEY_HELD);
    // The right key is answered while all 32 are still held: it waits behind none of them.
    const right = await signIn("127.0.0.1", port, KEY, proxied(port));
    expect(right.headers.location).toBe("/");
    expect(wrongKeys.holding).toBe(WRONG_KEY_HELD);
    expect(answered).toBe(18);
    // Ending the holds (as closing the page does) lets them go: every one was a wrong key's answer.
    wrongKeys.stop();
    const done = await Promise.all(flood);
    expect(done.every((r) => r.headers.location === "/login?n=wrong")).toBe(true);
  });

  it("holds a wrong key's answer, longer each time; a right key's is not held", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"], wrongKeyDelayMs: 200 });
    const timed = async (key: string) => {
      const t = Date.now();
      const r = await signIn("127.0.0.1", port, key, proxied(port));
      return { r, ms: Date.now() - t };
    };
    expect((await timed("nope")).ms).toBeGreaterThanOrEqual(190);
    expect((await timed("nope")).ms).toBeGreaterThanOrEqual(390);
    const right = await timed(KEY);
    expect(right.r.headers.location).toBe("/");
    expect(right.ms).toBeLessThan(390);
  });

  // #261: a held wrong key must not hold up stopping Orchid: closing the page ends the hold at once.
  it("closing the page ends every held wrong-key answer at once", async () => {
    const wrongKeys = new WrongKeys(Date.now, 5000);
    const { port, server } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"], wrongKeys });
    const held = signIn("127.0.0.1", port, "nope", proxied(port)).then(
      () => Date.now(),
      () => Date.now(),
    );
    for (let i = 0; i < 200 && wrongKeys.holding === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(wrongKeys.holding).toBe(1);
    const t = Date.now();
    await closeNow(server);
    expect(Date.now() - t).toBeLessThan(1000);
    expect((await held) - t).toBeLessThan(1000);
    for (let i = 0; i < 100 && wrongKeys.holding > 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(wrongKeys.holding).toBe(0);
    expect(Date.now() - t).toBeLessThan(1000);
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

  it("sends the base headers on every answer: errors and redirects too", async () => {
    const { port } = await serve("127.0.0.1", { accessKey: STORED, allowHosts: ["orchid.tail1234.ts.net"] });
    const answers = [
      await call("127.0.0.1", port, { headers: proxied(port) }), // 303 to sign in
      await call("127.0.0.1", port, { path: "/api/view", headers: proxied(port) }), // 401
      await call("127.0.0.1", port, { headers: { host: "evil.example" } }), // 403
      await call("127.0.0.1", port, { path: "/nope", headers: { host: `127.0.0.1:${port}` } }), // 404
      await call("127.0.0.1", port, { path: "/api/view", method: "DELETE", headers: { host: `127.0.0.1:${port}` } }), // 405
      await signIn("127.0.0.1", port, "nope", proxied(port)), // 303 after a wrong key
    ];
    expect(answers.map((a) => a.status)).toEqual([303, 401, 403, 404, 405, 303]);
    for (const a of answers) {
      expect(a.headers["x-content-type-options"]).toBe("nosniff");
      expect(a.headers["x-frame-options"]).toBe("DENY");
      expect(a.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    }
  });

  it("an error answers 500 without its reason, which goes to Orchid's output", async () => {
    const log: string[] = [];
    const { port } = await serve("127.0.0.1", {
      log: (l) => log.push(l),
      login: () => {
        throw new Error("details for the owner only");
      },
    });
    const r = await call("127.0.0.1", port, { path: "/api/view", headers: { host: `127.0.0.1:${port}` } });
    expect(r.status).toBe(500);
    expect(r.body).not.toContain("details for the owner only");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(log.join("\n")).toContain("details for the owner only");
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

  it("holds wrong keys longer each time from one address, up to a cap, and forgets them after 15 minutes", () => {
    let t = 0;
    const w = new WrongKeys(() => t, 500);
    const hold = (from: string) => {
      const ms = w.fail(from);
      if (ms) w.release();
      return ms;
    };
    expect([1, 2, 3, 4, 5, 6, 7].map(() => hold("a"))).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
    expect(hold("b")).toBe(500);
    t = WRONG_KEY_WINDOW_MS + 1;
    expect(hold("a")).toBe(500);
    // Past the window, "b" was dropped as well, without being asked about.
    expect(w.addresses).toBe(1);
  });

  it("stays bounded under a flood: times per address, addresses, and answers held at once", () => {
    let t = 0;
    const w = new WrongKeys(() => t++, 500);
    const batch = (n: number, from: (i: number) => string) => {
      const start = performance.now();
      for (let i = 0; i < n; i++) if (w.fail(from(i))) w.release();
      return performance.now() - start;
    };
    // 10k from one address: five times kept, and the last thousand cost what the first did.
    const first = batch(1000, () => "one");
    batch(8000, () => "one");
    const last = batch(1000, () => "one");
    expect(w.timesFor("one")).toBe(WRONG_KEY_STEPS);
    expect(last).toBeLessThan(first * 5 + 20);
    // 10k from as many addresses: at most WRONG_KEY_ADDRESSES remembered, the quietest forgotten.
    const many = (i: number) => `2001:db8::${i.toString(16)}`;
    const firstMany = batch(1000, many);
    batch(8000, (i) => many(i + 1000));
    const lastMany = batch(1000, (i) => many(i + 9000));
    expect(w.addresses).toBe(WRONG_KEY_ADDRESSES);
    expect(w.timesFor("one")).toBe(0);
    expect(w.timesFor(many(9999))).toBe(1);
    expect(lastMany).toBeLessThan(firstMany * 5 + 20);
    // Held answers: at most WRONG_KEY_HELD at once; past that a wrong key is answered unheld.
    const held = Array.from({ length: WRONG_KEY_HELD + 10 }, () => w.fail("flood"));
    expect(held.filter((ms) => ms > 0)).toHaveLength(WRONG_KEY_HELD);
    expect(held.slice(WRONG_KEY_HELD).every((ms) => ms === 0)).toBe(true);
    expect(w.holding).toBe(WRONG_KEY_HELD);
    w.release();
    expect(w.fail("flood")).toBeGreaterThan(0);
  });

  it("holds for the time fail() gave on a timer that never keeps Orchid running, gives the slot back, and stop() ends every hold at once", async () => {
    const w = new WrongKeys(Date.now, 60_000);
    const made: NodeJS.Timeout[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const timer = real(fn, ms);
      made.push(timer);
      return timer;
    }) as typeof setTimeout);
    const holds = [w.hold(w.fail("a")), w.hold(w.fail("b"))];
    spy.mockRestore();
    expect(made).toHaveLength(2);
    expect(made.every((timer) => !timer.hasRef())).toBe(true);
    expect(w.holding).toBe(2);
    const t = Date.now();
    w.stop();
    await Promise.all(holds);
    expect(Date.now() - t).toBeLessThan(500);
    expect(w.holding).toBe(0);
    // Once stopped, nothing more is held.
    const t2 = Date.now();
    await w.hold(w.fail("c"));
    expect(Date.now() - t2).toBeLessThan(500);
    expect(w.holding).toBe(0);
    const short = new WrongKeys(Date.now, 50);
    const t3 = Date.now();
    await short.hold(short.fail("a"));
    expect(Date.now() - t3).toBeGreaterThanOrEqual(45);
    expect(short.holding).toBe(0);
  });

  it("caps sessions per kind: many key sign-ins never end the owner's link session", () => {
    const s = new Sessions();
    const link = s.open("link").value;
    const keys = Array.from({ length: MAX_SESSIONS + 3 }, () => s.open("key").value);
    expect(s.find(link)).toMatchObject({ kind: "link" });
    expect(s.find(keys[0]!)).toBe("ended");
    expect(s.find(keys.at(-1)!)).toMatchObject({ kind: "key" });
  });
});

describe("dashboard setting", () => {
  const file = () => path.join(tempDir(), "orchid", "dashboard.json");

  it("is off by default, and network sharing without a key stays on this machine", () => {
    const f = file();
    expect(readDashboardSettings(f)).toEqual(DEFAULT_SETTINGS);
    expect(whoCanSee(readDashboardSettings(f))).toBe("Off.");
    const s = writeDashboardSettings(f, { on: true, network: true });
    expect(listenAddress(s)).toEqual({ host: "127.0.0.1", refused: NO_KEY_REFUSAL });
    expect(whoCanSee(s)).toContain("this computer only");
    expect(dashboardCheck({ XDG_CONFIG_HOME: path.dirname(path.dirname(f)) })).toMatchObject({ name: "Dashboard", level: "warn" });
    const keyed = writeDashboardSettings(f, { key: STORED });
    expect(listenAddress(keyed)).toEqual({ host: "0.0.0.0" });
    expect(whoCanSee(keyed)).toContain("shared on your network");
    expect(dashboardCheck({ XDG_CONFIG_HOME: path.dirname(path.dirname(f)) })).toMatchObject({ level: "ok", detail: expect.stringContaining(whoCanSee(keyed)) });
    expectMode(f, 0o600);
  });

  it("reports who can see the live page separately from the saved preference (#558)", async () => {
    const env = { XDG_CONFIG_HOME: tempDir() };
    const dir = path.join(env.XDG_CONFIG_HOME, "orchid");
    const linkFile = path.join(dir, "dashboard-link");
    const allowHosts = ["orchid.example.ts.net"];
    const shared = await serve("0.0.0.0", { linkFile, accessKey: STORED });
    const status = dashboardStatus(env);
    expect(status.now).toContain("Shared on your network. Other devices need the access key.");
    expect(status.detail).toContain("Saved setting — Off.");
    expect(status.detail).not.toContain(STORED.hash);
    shared.server.close();
    const proxy = await serve("127.0.0.1", { linkFile, allowHosts, accessKey: STORED });
    expect(dashboardStatus(env).now).toContain("need the access key at your proxy");
    proxy.server.close();
    await serve("127.0.0.1", { linkFile, allowHosts, oneRun: true });
    expect(dashboardStatus(env).now).toContain("read-only access without signing in");
    writeFileSync(path.join(dir, "dashboard.json"), "{");
    const check = dashboardCheck(env);
    expect(check.level).toBe("warn");
    expect(check.detail).toContain("Dashboard running at");
    expect(check.detail).toContain("cannot read the saved dashboard setting");
  });

  it("a running Orchid follows it: on starts the page, off closes it", async () => {
    const d = await daemon();
    const f = file();
    const port = await freePort();
    const log: string[] = [];
    const env = { XDG_CONFIG_HOME: path.dirname(path.dirname(f)) };
    const linkFile = path.join(path.dirname(f), "dashboard-link");
    const follower = followDashboardSetting({ settingsFile: f, log: (l) => log.push(l), pollMs: 20, start: (p) => startDashboard(d.projects, p.port, p.host, undefined, { linkFile, allowHosts: p.allowHosts, accessKey: p.accessKey }) });
    cleanup.push(() => follower.stop());
    await follower.check();
    await expect(call("127.0.0.1", port)).rejects.toThrow();
    writeDashboardSettings(f, { on: true, port });
    await waitFor(async () => (await call("127.0.0.1", port, { headers: { host: `127.0.0.1:${port}` } }).catch(() => undefined))?.status === 200);
    expect(log).toContain(`Dashboard on http://127.0.0.1:${port}`);
    expect(dashboardStatus(env).live).toMatchObject({ port, oneRun: false });
    writeDashboardSettings(f, { on: false });
    await waitFor(async () => (await call("127.0.0.1", port).catch(() => undefined)) === undefined);
    expect(log).toContain("Dashboard off.");
    expect(dashboardStatus(env).live).toBeUndefined();
  });

  // #303 review (round 3): the setting is rewritten in place, so a read during a write can see it cut
  // off. A file that is there but does not parse keeps the page as it was, and is read again.
  it("keeps the page running when the setting is there but does not parse", async () => {
    const f = file();
    const log: string[] = [];
    let starts = 0;
    writeDashboardSettings(f, { on: true, port: 7421 });
    const follower = followDashboardSetting({
      settingsFile: f,
      log: (l) => log.push(l),
      pollMs: 60_000,
      start: async () => {
        starts++;
        const s = createServer();
        await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
        return s;
      },
    });
    cleanup.push(() => follower.stop());
    await follower.check();
    expect(starts).toBe(1);
    const whole = readFileSync(f, "utf8");
    writeFileSync(f, whole.slice(0, whole.length >> 1));
    await follower.check();
    expect(log).not.toContain("Dashboard off.");
    expect(starts).toBe(1);
    // The same setting again, whole: nothing restarts.
    writeFileSync(f, whole);
    await follower.check();
    expect(starts).toBe(1);
    writeDashboardSettings(f, { on: false });
    await follower.check();
    expect(log).toContain("Dashboard off.");
  });

  // #303 review, round 4 (N4): a setting that stays unreadable is said once, with why.
  it("says once that it ignores a setting that stays unreadable, and why", async () => {
    const f = file();
    const log: string[] = [];
    writeDashboardSettings(f, { on: false });
    const follower = followDashboardSetting({ settingsFile: f, log: (l) => log.push(l), pollMs: 60_000, start: async () => createServer() });
    cleanup.push(() => follower.stop());
    await follower.check();
    const ignored = () => log.filter((l) => l.startsWith("Orchid is ignoring the dashboard setting"));
    const whole = readFileSync(f, "utf8");
    writeFileSync(f, whole.slice(0, whole.length >> 1));
    // One look that does not parse is most often a read during a write: nothing is said.
    await follower.check();
    expect(ignored()).toEqual([]);
    for (let i = 0; i < 5; i++) await follower.check();
    expect(ignored()).toHaveLength(1);
    expect(ignored()[0]).toContain(`${f} is not a setting Orchid wrote`);
    // Readable again, then unreadable again: said again, once.
    writeFileSync(f, whole);
    await follower.check();
    writeFileSync(f, "{");
    for (let i = 0; i < 5; i++) await follower.check();
    expect(ignored()).toHaveLength(2);
  });

  it("answers at proxy names only with a key, and warns about Tailscale Funnel", () => {
    const f = file();
    const noKey = { ...DEFAULT_SETTINGS, on: true, hosts: ["orchid.example.ts.net"] };
    expect(servedHosts(noKey)).toEqual([]);
    expect(whoCanSee(noKey)).toContain("not answered until there is an access key");
    writeDashboardSettings(f, noKey);
    expect(dashboardCheck({ XDG_CONFIG_HOME: path.dirname(path.dirname(f)) }).level).toBe("warn");
    const keyed = { ...noKey, key: STORED };
    expect(servedHosts(keyed)).toEqual(["orchid.example.ts.net"]);
    expect(whoCanSee(keyed)).toContain("Tailscale Funnel");
  });

  it("retries a start that failed (the port was taken), saying so once", async () => {
    const d = await daemon();
    const f = file();
    const port = await freePort();
    const blocker = createServer().listen(port, "127.0.0.1");
    await new Promise((r) => blocker.once("listening", r));
    const log: string[] = [];
    const env = { XDG_CONFIG_HOME: path.dirname(path.dirname(f)) };
    const linkFile = path.join(path.dirname(f), "dashboard-link");
    const follower = followDashboardSetting({ settingsFile: f, log: (l) => log.push(l), pollMs: 20, start: (p) => startDashboard(d.projects, p.port, p.host, undefined, { linkFile }) });
    cleanup.push(() => follower.stop());
    writeDashboardSettings(f, { on: true, port });
    await waitFor(async () => log.some((l) => l.startsWith("The dashboard could not start")));
    await new Promise((r) => setTimeout(r, 150));
    expect(log.filter((l) => l.startsWith("The dashboard could not start"))).toHaveLength(1);
    expect(dashboardStatus(env).live).toBeUndefined();
    await new Promise<void>((r) => blocker.close(() => r()));
    await waitFor(async () => (await call("127.0.0.1", port, { headers: { host: `127.0.0.1:${port}` } }).catch(() => undefined))?.status === 200);
    expect(log).toContain(`Dashboard on http://127.0.0.1:${port}`);
    expect(dashboardStatus(env).live).toMatchObject({ port });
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
    const code = await runCli(["dashboard", ...args], { cwd: tempDir(), env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  it("refuses network sharing until there is a key, then shows the key once and keeps only its hash", async () => {
    const xdg = tempDir();
    const env = { XDG_CONFIG_HOME: xdg };
    const f = path.join(xdg, "orchid", "dashboard.json");
    const refused = await cli(["on", "--network"], env);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("without an access key");
    const named = await cli(["on", "--host", "orchid.example.ts.net"], env);
    expect(named.code).toBe(1);
    expect(named.err).toContain(HOSTS_NEED_KEY);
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
    expect(JSON.stringify(dashboardStatus(env))).not.toContain(readDashboardSettings(f).key!.hash);

    const removed = await cli(["key", "--remove"], env);
    expect(removed.code).toBe(0);
    expect(readDashboardSettings(f)).toMatchObject({ network: false, hosts: [] });
    expect(readDashboardSettings(f).key).toBeUndefined();

    const off = await cli(["off"], env);
    expect(off.out).toMatch(/^Saved setting — Off\./);
    expect(readDashboardSettings(f).on).toBe(false);
  });

  it("is for the owner's own terminal", async () => {
    const xdg = tempDir();
    for (const role of ["stream", "worker", "orchestrator"])
      for (const args of [["key"], ["on"], ["off"]]) {
        const r = await cli(args, { XDG_CONFIG_HOME: xdg, ORCHID_ROLE: role });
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
