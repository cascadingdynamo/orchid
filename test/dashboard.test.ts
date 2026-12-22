import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isIdle } from "../src/actors/index.js";
import { LINK_READY, MAX_SESSIONS, printDashboardLink, startDashboard, type DashboardOptions } from "../src/dashboard.js";
import { linkRequestFile } from "../src/dashboard-link.js";
import { ORCHID_ICON_SVG } from "../src/dashboard-icon.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { expectMode, tempDir, tempRepo } from "./helpers.js";

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function serve(opts: DashboardOptions = {}, supervise = true, config?: Record<string, unknown>): Promise<{ daemon: Daemon; base: string; port: number; server: Server; log: string[]; file: string }> {
  const root = tempRepo();
  // The owner's config, as it stands when Orchid starts: while it runs, its owner keys are the watch's baseline.
  if (config) writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify(config));
  const daemon = await startDaemon({ projects: [{ name: "app", root, supervise }], runner: new FakeSessionRunner(), log: () => {}, watchMs: 0 });
  const log: string[] = [];
  const file = path.join(tempDir(), "orchid", "dashboard-link");
  const server = await startDashboard(daemon.projects, 0, "127.0.0.1", undefined, { log: (l) => log.push(l), linkFile: file, requestPollMs: 20, ...opts });
  cleanup.push(async () => {
    server.close();
    await daemon.stop();
  });
  const port = (server.address() as { port: number }).port;
  return { daemon, server, port, base: `http://127.0.0.1:${port}`, log, file };
}

/** The one-time link in the dashboard's link file, as `orchid dashboard --open` reads it; undefined when the file is gone. */
const lastLink = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : undefined);

/** Open a one-time link as the browser does: the cookie it sets ("name=value"), or undefined. */
async function exchange(link: string): Promise<{ status: number; location: string | null; setCookie: string | null; cookie?: string }> {
  const res = await fetch(link, { redirect: "manual" });
  const setCookie = res.headers.get("set-cookie");
  return { status: res.status, location: res.headers.get("location"), setCookie, cookie: setCookie?.split(";")[0] };
}

async function signIn(file: string): Promise<string> {
  const { cookie } = await exchange(lastLink(file)!);
  return cookie!;
}

async function action(base: string, body: unknown, headers: Record<string, string>) {
  return fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

/** A raw request, for headers fetch will not let us set (Host). */
async function raw(port: number, opts: { path?: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; headers: import("node:http").IncomingHttpHeaders }> {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: opts.path ?? "/", method: opts.method ?? "GET", headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("dashboard server", () => {
  it.each([
    // The config approved when Orchid started stands in for a file that is not JSON.
    ["not JSON", "{ broken", false],
    ["one wrong value", '{"contextThreshold": 5}', true],
  ])("a config that stops loading (%s) blocks neither the page nor its Resume (#432)", async (_, broken, named) => {
    const { daemon, base, file } = await serve({ cacheMs: 0 });
    const cookie = await signIn(file);
    const { ledger, paths } = daemon.projects[0]!.project;
    expect((await action(base, { project: "app", action: "idle" }, { cookie })).status).toBe(200);
    writeFileSync(path.join(paths.root, "orchid.config.json"), broken);
    for (const url of ["/", "/api/status", "/api/view"]) expect((await fetch(`${base}${url}`, { headers: { cookie } })).status, url).toBe(200);
    expect((await (await fetch(`${base}/`, { headers: { cookie } })).text()).includes("Config does not load")).toBe(named);
    const [raw] = (await (await fetch(`${base}/api/status`, { headers: { cookie } })).json()) as { configProblem?: string }[];
    expect(raw!.configProblem).toBe(named ? "orchid.config.json: contextThreshold must be between 0 and 1, got 5." : undefined);
    const res = await action(base, { project: "app", action: "active" }, { cookie });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ projects: [{ control: "active" }] });
    expect(ledger.getSetting("idle")).toBeUndefined();
  });

  it("serves the page, the raw status and the view the page updates from", async () => {
    const { daemon, base } = await serve();
    daemon.projects[0]!.project.ledger.addTask({ id: "T1", title: "Dashboard <check>" });
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain("<span>app</span></h1>");
    expect(html).toContain("Open streams 0 of 4");
    expect(html).not.toContain('http-equiv="refresh"');
    const json = await (await fetch(`${base}/api/status`)).json();
    expect(json[0]).toMatchObject({ name: "app", supervisor: { state: "running" } });
    expect(json[0].board).toMatchObject({ slots: 0, maxStreams: 4, waiting: { ready: [{ id: "T1" }] } });
    const view = await (await fetch(`${base}/api/view`)).json();
    expect(view).toMatchObject({ title: "app", projects: [{ key: "app", control: "active" }] });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it("builds the view once per interval and shares it between viewers", async () => {
    const { daemon, base } = await serve({ cacheMs: 60_000 });
    await fetch(`${base}/api/view`);
    daemon.projects[0]!.project.ledger.askQuestion({ text: "Ship it?", recommend: "approve", why: "Green." });
    expect((await (await fetch(`${base}/api/view`)).json()).title).toBe("app");
  });

  it("writes a one-time link at start, to a file only you can read, and prints none", async () => {
    const { base, file, log } = await serve();
    const link = lastLink(file)!;
    expect(link).toMatch(new RegExp(`^${base}/\\?t=[\\w-]+$`));
    expect(readFileSync(file, "utf8")).toBe(`${link}\n`);
    expectMode(file, 0o600);
    expectMode(path.dirname(file), 0o700);
    // supervise's output may land in a journal agents can read: it only says the link is ready.
    expect(log).toEqual([LINK_READY]);
    expect(log.join("\n")).not.toContain("?t=");
  });

  it("opening the link sets a session cookie, drops the code from the address and deletes the file", async () => {
    const { base, file } = await serve();
    const link = lastLink(file)!;
    const first = await exchange(link);
    expect(first.status).toBe(303);
    expect(first.location).toBe("/");
    expect(first.setCookie).toMatch(/HttpOnly/);
    expect(first.setCookie).toMatch(/SameSite=Strict/);
    expect(first.setCookie).toMatch(/Path=\//);
    expect(first.setCookie).toMatch(/Max-Age=43200/);
    expect(existsSync(file)).toBe(false);
    // With the cookie the state button works; the page itself carries no secret.
    const html = await (await fetch(`${base}/`, { headers: { cookie: first.cookie! } })).text();
    expect(html).not.toContain('class="state" type="button" data-state="active" disabled');
    expect(html).not.toContain("orchid-token");
    expect(html).not.toContain(first.cookie!.split("=")[1]!);
    // The code works once.
    const again = await exchange(link);
    expect(again.status).toBe(303);
    expect(again.setCookie).toBeNull();
  });

  it("lets a one-time link expire", async () => {
    let now = Date.parse("2026-12-07T12:00:00Z");
    const { file } = await serve({ now: () => now });
    now += 11 * 60_000;
    expect((await exchange(lastLink(file)!)).setCookie).toBeNull();
  });

  it("deletes the link file when the link expires", async () => {
    const { file } = await serve({ linkMs: 60 });
    expect(existsSync(file)).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a wrong code and keeps the right one working", async () => {
    const { base, file } = await serve();
    const wrong = await exchange(`${base}/?t=${"A".repeat(32)}`);
    expect(wrong.status).toBe(303);
    expect(wrong.setCookie).toBeNull();
    expect(existsSync(file)).toBe(true);
    expect((await exchange(lastLink(file)!)).cookie).toBeDefined();
  });

  it("never redeems a link through a proxy or at another host name", async () => {
    const { port, file } = await serve({ allowHosts: ["box.tail1234.ts.net"] });
    const pathOf = new URL(lastLink(file)!).pathname + new URL(lastLink(file)!).search;
    const proxied = await raw(port, { path: pathOf, headers: { host: `127.0.0.1:${port}`, "x-forwarded-for": "100.64.0.2" } });
    expect(proxied.headers["set-cookie"]).toBeUndefined();
    const named = await raw(port, { path: pathOf, headers: { host: "box.tail1234.ts.net", "x-forwarded-for": "100.64.0.2" } });
    expect(named.headers["set-cookie"]).toBeUndefined();
    expect((await raw(port, { path: pathOf, headers: { host: `evil.example:${port}` } })).status).toBe(403);
    // Still unused, so this machine's own browser can open it.
    expect((await exchange(lastLink(file)!)).cookie).toBeDefined();
  });

  it("mints a fresh link on request, replacing the file, never returned", async () => {
    const { file } = await serve();
    const before = lastLink(file)!;
    expect(printDashboardLink()).toBe(true);
    const fresh = lastLink(file)!;
    expect(fresh).not.toBe(before);
    // One link at a time: the replaced one no longer works.
    expect((await exchange(before)).setCookie).toBeNull();
    expect((await exchange(fresh)).cookie).toBeDefined();
  });

  it("answers `orchid dashboard --open`'s request file with a new link", async () => {
    const { file } = await serve();
    await exchange(lastLink(file)!);
    expect(existsSync(file)).toBe(false);
    writeFileSync(linkRequestFile(file), "1\n");
    for (let i = 0; i < 50 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 20));
    expect(lastLink(file)).toMatch(/\?t=/);
    expect(existsSync(linkRequestFile(file))).toBe(false);
  });

  it("closed, deletes the link file and mints no more", async () => {
    const { server, file } = await serve();
    server.close();
    expect(existsSync(file)).toBe(false);
    expect(printDashboardLink()).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("ends a session after 2 hours unused or 12 hours in all, and says so", async () => {
    let now = Date.parse("2026-12-07T08:00:00Z");
    const { base, file, daemon } = await serve({ now: () => now, linkMs: 60_000 });
    const ledger = daemon.projects[0]!.project.ledger;
    const cookie = await signIn(file);
    const post = (a: string) => action(base, { project: "app", action: a }, { cookie, origin: base });
    // Used every 90 minutes it lasts, up to 12 hours.
    for (let i = 0; i < 7; i++) {
      now += 90 * 60_000;
      expect((await post(i % 2 ? "active" : "idle")).status, `step ${i}`).toBe(200);
    }
    now += 90 * 60_000;
    const ended = await post("active");
    expect(ended.status).toBe(403);
    expect(await ended.text()).toBe("Your session ended. Run orchid dashboard --open again.");
    // Idle: 2 hours without use ends it.
    printDashboardLink();
    const second = await signIn(file);
    now += 2 * 60 * 60_000 + 1;
    expect((await action(base, { project: "app", action: "idle" }, { cookie: second, origin: base })).status).toBe(403);
    expect(ledger).toBeTruthy();
  });

  it("keeps a bounded number of sessions, dropping the oldest", async () => {
    const { base, file } = await serve();
    const cookies: string[] = [];
    for (let i = 0; i < MAX_SESSIONS + 1; i++) {
      printDashboardLink();
      cookies.push(await signIn(file));
    }
    const status = async (cookie: string) => (await action(base, { project: "app", action: "active" }, { cookie, origin: base })).status;
    expect(await status(cookies[0]!)).toBe(403);
    expect(await status(cookies.at(-1)!)).toBe(200);
  });

  it("follows a login change on each view it builds", async () => {
    let kind: "api" | "subscription" = "subscription";
    // Only a project that allows API billing bills an API login (#142).
    const { base } = await serve({ cacheMs: 0, login: () => kind }, true, { allowApiBilling: true });
    const before = JSON.stringify(await (await fetch(`${base}/api/view`)).json());
    kind = "api";
    const after = JSON.stringify(await (await fetch(`${base}/api/view`)).json());
    expect(before).not.toContain("API budget");
    expect(after).toContain("API budget");
  });

  it("without the cookie the page is read-only and says how to sign in from any terminal", async () => {
    const { base } = await serve({ onStop: () => {} });
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('data-state="active" disabled');
    expect(html).toContain("Read-only. Sign in with <code>orchid dashboard --open</code> on this computer.");
    expect(html).not.toContain("app menu");
    expect(html).not.toContain("Stop Orchid…");
    expect(html).not.toContain("orchid-token");
  });

  it("turns Idle on and off from the state button, as the owner, through the shared layer", async () => {
    const { daemon, base, file } = await serve({ cacheMs: 60_000 });
    const cookie = await signIn(file);
    const ledger = daemon.projects[0]!.project.ledger;
    const res = await action(base, { project: "app", action: "idle" }, { cookie, origin: base });
    expect(res.status).toBe(200);
    expect(isIdle(ledger)).toBe(true);
    // The answer is the fresh view, so the page shows the change at once.
    expect((await res.json()).projects[0].control).toBe("idle");
    expect((await (await fetch(`${base}/api/view`)).json()).projects[0].control).toBe("idle");
    const events = ledger.listEvents({ kind: "idle.entered" });
    expect(events.at(-1)!.actor).toBe("owner (dashboard)");
    // The daemon's watch knows the page's write as the owner's, not a forged one.
    daemon.checkOwners();
    expect(ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
    expect(ledger.listEvents({ kind: "authority.owner_applied" }).at(-1)!.payload).toMatchObject({ via: "dashboard" });
    // A browser's same-origin fetch, as the page sends it.
    expect((await action(base, { project: "app", action: "active" }, { cookie, origin: base, "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect(isIdle(ledger)).toBe(false);
  });

  it("refuses a post without a session cookie, whatever it read from the page", async () => {
    const { daemon, base } = await serve({ onStop: () => {} });
    const ledger = daemon.projects[0]!.project.ledger;
    // The page has no secret to take; the only way in is the link in a file only the owner can read.
    const html = await (await fetch(`${base}/`)).text();
    const meta = /<meta name="orchid-token" content="([^"]*)">/.exec(html)?.[1] ?? "";
    expect(meta).toBe("");
    for (const act of ["idle", "stop"]) {
      const res = await action(base, { project: "app", action: act }, { "x-orchid-token": meta });
      expect(res.status, act).toBe(403);
      expect(await res.text(), act).toBe("Run orchid dashboard --open first, then try again.");
    }
    expect(isIdle(ledger)).toBe(false);
    daemon.checkOwners();
    expect(ledger.listEvents({ kind: "authority.owner_applied" })).toEqual([]);
  });

  it("refuses an action without the cookie, from another origin, another host name or through a proxy", async () => {
    const { daemon, base, port, file } = await serve();
    const cookie = await signIn(file);
    const ledger = daemon.projects[0]!.project.ledger;
    expect((await action(base, { project: "app", action: "idle" }, {})).status).toBe(403);
    expect((await action(base, { project: "app", action: "idle" }, { cookie: `${cookie.split("=")[0]}=wrong` })).status).toBe(403);
    expect((await action(base, { project: "app", action: "idle" }, { cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await action(base, { project: "app", action: "idle" }, { cookie, "sec-fetch-site": "cross-site" })).status).toBe(403);
    // A cross-site form can only send text/plain: refused.
    const form = await fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "text/plain", cookie }, body: JSON.stringify({ project: "app", action: "idle" }) });
    expect(form.status).toBe(403);
    const body = JSON.stringify({ project: "app", action: "idle" });
    // A name that only points here (DNS rebinding) is refused outright.
    expect((await raw(port, { path: "/api/action", method: "POST", headers: { host: `evil.example:${port}`, "content-type": "application/json", cookie }, body })).status).toBe(403);
    // A proxy in front (Tailscale serve, or one rewriting Host) is never this machine's own browser.
    for (const h of ["x-forwarded-for", "x-forwarded-host"]) {
      const res = await raw(port, { path: "/api/action", method: "POST", headers: { host: `127.0.0.1:${port}`, [h]: "100.64.0.2", "content-type": "application/json", cookie }, body });
      expect(res.status, h).toBe(403);
      const page = await raw(port, { headers: { host: `127.0.0.1:${port}`, [h]: "100.64.0.2", cookie } });
      expect(page.body, h).toContain('data-state="active" disabled');
    }
    expect(isIdle(ledger)).toBe(false);
  });

  it("answers only loopback names and the allowed ones, so a rebinding site cannot read the page", async () => {
    const { port } = await serve({ allowHosts: ["box.tail1234.ts.net"] });
    for (const path of ["/", "/api/view", "/api/status"]) {
      expect((await raw(port, { path, headers: { host: `evil.example:${port}` } })).status, path).toBe(403);
      expect((await raw(port, { path, headers: { host: "box.tail1234.ts.net", "x-forwarded-for": "100.64.0.2" } })).status, path).toBe(200);
      expect((await raw(port, { path, headers: { host: `localhost:${port}` } })).status, path).toBe(200);
    }
    // Reached by its allowed name the page is read-only.
    const page = await raw(port, { headers: { host: "box.tail1234.ts.net" } });
    expect(page.body).toContain('data-state="active" disabled');
  });

  it("never puts the cookie or a code in the view or the raw status", async () => {
    const { base, file } = await serve();
    const link = lastLink(file)!;
    const code = new URL(link).searchParams.get("t")!;
    const cookie = await signIn(file);
    const value = cookie.split("=")[1]!;
    for (const path of ["/api/view", "/api/status", "/"]) {
      const text = await (await fetch(`${base}${path}`, { headers: { cookie } })).text();
      expect(text, path).not.toContain(value);
      expect(text, path).not.toContain(code);
    }
  });

  it("sends the page with a strict CSP and no framing", async () => {
    const { base } = await serve();
    const res = await fetch(`${base}/`);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("refuses OPTIONS and an oversized body", async () => {
    const { base, file } = await serve();
    const cookie = await signIn(file);
    expect((await fetch(`${base}/api/action`, { method: "OPTIONS" })).status).toBe(405);
    expect((await fetch(`${base}/`, { method: "OPTIONS" })).status).toBe(405);
    const big = await fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ project: "app", action: "idle", pad: "x".repeat(10_000) }) });
    expect(big.status).toBe(413);
  });

  it("records its port for the agents' hook guard", async () => {
    const { daemon, port } = await serve();
    expect(daemon.projects[0]!.project.ledger.getSetting("dashboard.port")).toBe(String(port));
  });

  it("stops Orchid through the handler it was given, and refuses Stop without one", async () => {
    let stops = 0;
    const withStop = await serve({ onStop: () => stops++ });
    const cookie = await signIn(withStop.file);
    expect((await action(withStop.base, { project: "app", action: "stop" }, { cookie })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 10));
    expect(stops).toBe(1);

    const without = await serve();
    const other = await signIn(without.file);
    const html = await (await fetch(`${without.base}/`, { headers: { cookie: other } })).text();
    expect(html).not.toContain("Stop Orchid…");
    expect((await action(without.base, { project: "app", action: "stop" }, { cookie: other })).status).toBe(409);
  });

  it("refuses unknown projects and actions, and Idle where no orchestrator runs", async () => {
    const { base, file } = await serve({}, false);
    const cookie = await signIn(file);
    expect((await action(base, { project: "nope", action: "idle" }, { cookie })).status).toBe(404);
    expect((await action(base, { project: "app", action: "explode" }, { cookie })).status).toBe(400);
    expect((await action(base, { project: "app", action: "idle" }, { cookie })).status).toBe(409);
  });

  it("serves the brand icon as its favicon and shows it in the header at a fixed size (#23)", async () => {
    const { base } = await serve({}, false);
    const brand = readFileSync(path.join(import.meta.dirname, "..", "assets", "brand", "orchid-icon-transparent.svg"), "utf8").replace(/\r\n/g, "\n"); // CRLF on a Windows checkout
    expect(ORCHID_ICON_SVG).toBe(brand);
    // The served copies add only a class on the petal outline (a knockout in the light background
    // colour) and, in the favicon, a dark-scheme rule recolouring it. Stripping those additions gives
    // back the brand file byte for byte, so the shapes and the light rendering are the brand's.
    const strip = (svg: string) => svg.replace(/<style>[^<]*<\/style>/, "").replaceAll('class="knockout" ', "");
    for (const route of ["/favicon.svg", "/favicon.ico"]) {
      const icon = await fetch(`${base}${route}`);
      expect(icon.status, route).toBe(200);
      expect(icon.headers.get("content-type"), route).toBe("image/svg+xml");
      const svg = await icon.text();
      expect(svg, route).toContain("<style>@media (prefers-color-scheme:dark){.knockout{stroke:#292039}}</style>");
      expect(svg.match(/class="knockout" stroke="#faf9fc"/g), route).toHaveLength(3);
      expect(strip(svg), route).toBe(brand);
    }
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
    const header = html.match(/<h1 class="name">(<svg[\s\S]*?<\/svg>)<span>app<\/span><\/h1>/)?.[1];
    expect(header).toBeDefined();
    expect(header).toMatch(/^<svg class="logo" width="32" height="32" aria-hidden="true" focusable="false" viewBox="0 0 360 360">/);
    expect(strip(header!).replace(/^<svg[^>]*>/, "")).toBe(brand.replace(/^<svg[^>]*>/, ""));
    expect(html).toContain(".logo{flex:none;width:32px;height:32px}.logo .knockout{stroke:var(--bg)}");
    expect(html).not.toMatch(/(src|href)="https?:/);
  });
});
