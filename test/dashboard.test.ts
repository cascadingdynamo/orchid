import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isIdle } from "../src/actors/index.js";
import { startDashboard, type DashboardOptions } from "../src/dashboard.js";
import { ORCHID_ICON_SVG } from "../src/dashboard-icon.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { tempRepo } from "./helpers.js";

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function serve(opts: DashboardOptions = {}, supervise = true): Promise<{ daemon: Daemon; base: string; port: number; server: Server }> {
  const daemon = await startDaemon({ projects: [{ name: "app", root: tempRepo(), supervise }], runner: new FakeSessionRunner(), log: () => {}, watchMs: 0 });
  const server = await startDashboard(daemon.projects, 0, "127.0.0.1", undefined, opts);
  cleanup.push(async () => {
    server.close();
    await daemon.stop();
  });
  const port = (server.address() as { port: number }).port;
  return { daemon, server, port, base: `http://127.0.0.1:${port}` };
}

const tokenOf = (html: string) => /<meta name="orchid-token" content="([^"]*)">/.exec(html)![1]!;

async function action(base: string, body: unknown, headers: Record<string, string>) {
  return fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

describe("dashboard server", () => {
  it("serves the page, the raw status and the view the page updates from", async () => {
    const { daemon, base } = await serve();
    daemon.projects[0]!.project.ledger.addTask({ id: "T1", title: "Dashboard <check>" });
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain("<span>app</span></h1>");
    expect(html).toContain("Slots 0 of 4");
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

  it("turns Idle on and off from the state button, as the owner, through the shared layer", async () => {
    const { daemon, base } = await serve({ cacheMs: 60_000 });
    const token = tokenOf(await (await fetch(`${base}/`)).text());
    const ledger = daemon.projects[0]!.project.ledger;
    const res = await action(base, { project: "app", action: "idle" }, { "x-orchid-token": token, origin: base });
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
    expect((await action(base, { project: "app", action: "active" }, { "x-orchid-token": token })).status).toBe(200);
    expect(isIdle(ledger)).toBe(false);
  });

  it("refuses an action without the session secret, from another origin or another host name", async () => {
    const { daemon, base, port } = await serve();
    const token = tokenOf(await (await fetch(`${base}/`)).text());
    const ledger = daemon.projects[0]!.project.ledger;
    expect((await action(base, { project: "app", action: "idle" }, {})).status).toBe(403);
    expect((await action(base, { project: "app", action: "idle" }, { "x-orchid-token": "wrong" })).status).toBe(403);
    expect((await action(base, { project: "app", action: "idle" }, { "x-orchid-token": token, origin: "https://evil.example" })).status).toBe(403);
    expect((await action(base, { project: "app", action: "idle" }, { "x-orchid-token": token, "sec-fetch-site": "cross-site" })).status).toBe(403);
    // A cross-site form can only send text/plain: refused.
    const form = await fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "text/plain", "x-orchid-token": token }, body: JSON.stringify({ project: "app", action: "idle" }) });
    expect(form.status).toBe(403);
    // A name that only points here (DNS rebinding) gets a read-only page with no secret.
    const { request } = await import("node:http");
    const rebound = await new Promise<string>((resolve) => {
      request({ host: "127.0.0.1", port, path: "/", headers: { host: `evil.example:${port}` } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(body));
      }).end();
    });
    expect(tokenOf(rebound)).toBe("");
    expect(rebound).toContain("disabled");
    expect(isIdle(ledger)).toBe(false);
  });

  it("stops Orchid through the handler it was given, and refuses Stop without one", async () => {
    let stops = 0;
    const withStop = await serve({ onStop: () => stops++ });
    const token = tokenOf(await (await fetch(`${withStop.base}/`)).text());
    expect((await action(withStop.base, { project: "app", action: "stop" }, { "x-orchid-token": token })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 10));
    expect(stops).toBe(1);

    const without = await serve();
    const html = await (await fetch(`${without.base}/`)).text();
    expect(html).not.toContain("Stop Orchid…");
    expect((await action(without.base, { project: "app", action: "stop" }, { "x-orchid-token": tokenOf(html) })).status).toBe(409);
  });

  it("refuses unknown projects and actions, and Idle where no orchestrator runs", async () => {
    const { base } = await serve({}, false);
    const token = tokenOf(await (await fetch(`${base}/`)).text());
    expect((await action(base, { project: "nope", action: "idle" }, { "x-orchid-token": token })).status).toBe(404);
    expect((await action(base, { project: "app", action: "explode" }, { "x-orchid-token": token })).status).toBe(400);
    expect((await action(base, { project: "app", action: "idle" }, { "x-orchid-token": token })).status).toBe(409);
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
