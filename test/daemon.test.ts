import { orchestratorPlace } from "../src/git/admin.js";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { startDashboard } from "../src/dashboard.js";
import { ORCHID_ICON_SVG } from "../src/dashboard-icon.js";
import { loadProjects, prefixedChannels, startDaemon } from "../src/daemon.js";
import { FakeChatClient } from "../src/discord/fake.js";
import { FakeSessionRunner } from "../src/supervisor/fake.js";
import { tempDir, tempRepo } from "./helpers.js";

const OWNER = "owner-1";

function channelsFor(...names: string[]) {
  const out: Record<string, string> = {};
  const forums: string[] = [];
  for (const n of names) {
    const c = prefixedChannels(n);
    for (const key of ["inbox", "orchestrator", "alerts", "activity"] as const) out[c[key]] = `c-${c[key]}`;
    forums.push(c.tasks);
  }
  return { channels: out, forums };
}

describe("daemon", () => {
  it("runs two projects on one Discord client, each in its own channels", async () => {
    const a = tempRepo();
    const b = tempRepo();
    const { channels, forums } = channelsFor("app", "site");
    const client = new FakeChatClient(channels, forums);
    const runner = new FakeSessionRunner();
    const daemon = await startDaemon({
      projects: [
        { name: "app", root: a },
        { name: "site", root: b },
      ],
      runner,
      chat: { client, ownerId: OWNER },
      pollMs: 0,
      log: () => {},
    });
    try {
      // Sandboxed, each orchestrator works from its project's own place (src/git/admin.ts).
      expect(runner.sessions.map((s) => s.options.cwd)).toEqual([orchestratorPlace(a), orchestratorPlace(b)]);
      expect(client.inChannel("app-inbox")[0]!.content).toBe("Orchid is online for app. /orchid status for a summary.");
      expect(client.inChannel("site-inbox")[0]!.content).toContain("for site");

      // A question in one project goes only to that project's inbox.
      daemon.projects[1]!.project.ledger.askQuestion({ text: "Ship the site?", recommend: "approve", why: "Test reason." });
      await daemon.projects[1]!.bot!.sync();
      await daemon.projects[0]!.bot!.sync();
      expect(client.inChannel("site-inbox").at(-1)!.content).toContain("Ship the site?");
      expect(client.inChannel("app-inbox").some((m) => m.content.includes("Ship the site?"))).toBe(false);

      // A command is answered only by the project whose channel it was used in.
      const replies = await client.command("pause", OWNER, {}, "site-inbox");
      expect(replies).toHaveLength(1);
      expect(daemon.projects[1]!.supervisor!.state).toBe("paused");
      expect(daemon.projects[0]!.supervisor!.state).toBe("running");

      // Each project gets its own category.
      expect([...client.info.values()].filter((c) => c.kind === "category").map((c) => c.name).sort()).toEqual(["Orchid · app", "Orchid · site"]);

      // /orchid status shows this project in full, then a line for every project.
      const status = await client.command("status", OWNER, {}, "app-inbox");
      expect(status).toHaveLength(1);
      expect(status[0]).toMatch(/^\*\*app\*\*\nOrchestrator: \*\*running\*\*/);
      expect(status[0]).toContain("All projects:\n**app**: running; 0 stream(s), 0 agent(s) running, no open questions.\n**site**: paused; 0 stream(s), 0 agent(s) running, 1 open question(s).");
      // Filtered to one project, from anywhere.
      const site = await client.command("status", OWNER, { project: "Site" }, "app-inbox");
      expect(site[0]).toMatch(/^\*\*site\*\*\nOrchestrator: \*\*paused\*\*/);
      expect((await client.command("status", OWNER, { project: "nope" }, "app-inbox"))[0]).toBe("No project named nope. Projects: app, site.");
      // In a channel no project owns, one bot answers with every project.
      const general = await client.command("status", OWNER, {}, "general");
      expect(general).toHaveLength(1);
      expect(general[0]).toMatch(/^All projects:/);
    } finally {
      await daemon.stop();
    }
  });

  it("watch-only projects get a bot but no orchestrator", async () => {
    const a = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const runner = new FakeSessionRunner();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, log: (l) => lines.push(l) });
    expect(lines).toContain("[app] Discord bot ready as Orchid#0001.");
    expect(runner.sessions).toHaveLength(0);
    expect(daemon.projects[0]!.bot).toBeDefined();
    await daemon.stop();
  });

  it("creates missing Discord channels at startup, so no separate setup step is needed", async () => {
    const a = tempRepo();
    const client = new FakeChatClient({ inbox: "i" }, []);
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner: new FakeSessionRunner(), chat: { client, ownerId: OWNER }, pollMs: 0, log: (l) => lines.push(l) });
    expect(lines).toContain("[app] Discord: created Orchid (category), #orchestrator, #alerts, #activity, tasks (forum).");
    expect(lines).toContain("[app] Discord: moved #inbox into the category.");
    await daemon.stop();
  });

  it("serves a read-only dashboard", async () => {
    const a = tempRepo();
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner: new FakeSessionRunner(), log: () => {} });
    daemon.projects[0]!.project.ledger.addTask({ id: "T1", title: "Dashboard <check>" });
    const server = await startDashboard(daemon.projects, 0);
    try {
      const port = (server.address() as { port: number }).port;
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(html).toContain("Dashboard &lt;check&gt;");
      expect(html).toContain("Stream slots: 0 of 4");
      const json = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      expect(json[0]).toMatchObject({ name: "app", supervisor: { state: "running" } });
      expect(json[0].board).toMatchObject({ slots: 0, maxStreams: 4, waiting: { ready: [{ id: "T1" }] } });
      expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    } finally {
      server.close();
      await daemon.stop();
    }
  });

  it("serves the brand icon as its favicon and shows it in the header at a fixed size (#23)", async () => {
    const a = tempRepo();
    const daemon = await startDaemon({ projects: [{ name: "app", root: a, supervise: false }], runner: new FakeSessionRunner(), log: () => {} });
    const server = await startDashboard(daemon.projects, 0);
    try {
      const port = (server.address() as { port: number }).port;
      const brand = readFileSync(path.join(import.meta.dirname, "..", "assets", "brand", "orchid-icon-transparent.svg"), "utf8").replace(/\r\n/g, "\n"); // CRLF on a Windows checkout
      expect(ORCHID_ICON_SVG).toBe(brand);
      // The served copies add only a class on the petal outline (a knockout in the light background
      // colour) and, in the favicon, a dark-scheme rule recolouring it. Stripping those additions gives
      // back the brand file byte for byte, so the shapes and the light rendering are the brand's.
      const strip = (svg: string) => svg.replace(/<style>[^<]*<\/style>/, "").replaceAll('class="knockout" ', "");
      for (const route of ["/favicon.svg", "/favicon.ico"]) {
        const icon = await fetch(`http://127.0.0.1:${port}${route}`);
        expect(icon.status, route).toBe(200);
        expect(icon.headers.get("content-type"), route).toBe("image/svg+xml");
        const svg = await icon.text();
        expect(svg, route).toContain("<style>@media (prefers-color-scheme:dark){.knockout{stroke:#292039}}</style>");
        expect(svg.match(/class="knockout" stroke="#faf9fc"/g), route).toHaveLength(3);
        expect(strip(svg), route).toBe(brand);
      }
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
      const header = html.match(/<h1>(<svg[\s\S]*?<\/svg>)Orchid<\/h1>/)?.[1];
      expect(header).toBeDefined();
      expect(header).toMatch(/^<svg class="logo" width="32" height="32" aria-hidden="true" focusable="false" viewBox="0 0 360 360">/);
      expect(strip(header!).replace(/^<svg[^>]*>/, "")).toBe(brand.replace(/^<svg[^>]*>/, ""));
      expect(html).toContain(".logo{flex:none;width:32px;height:32px}.logo .knockout{stroke:var(--bg)}");
      expect(html).not.toMatch(/(src|href)="https?:/);
    } finally {
      server.close();
      await daemon.stop();
    }
  });

  it("prints a halt's reason and fix on every fresh start without Discord, and never says supervising (#111)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    runner.support = { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    for (const start of [1, 2]) {
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        const out = lines.join("\n");
        expect(out, `start ${start}`).toContain("Not starting agents: Claude Code has no sandbox on native Windows");
        expect(out, `start ${start}`).toContain("restart orchid supervise");
        expect(out, `start ${start}`).not.toContain("/orchid resume");
        expect(out, `start ${start}`).not.toContain("supervising");
        expect(lines.at(-1), `start ${start}`).toMatch(/^\[app\] halted: nothing runs until you fix the above and restart orchid supervise/);
      } finally {
        await daemon.stop();
      }
    }
    expect(runner.sessions).toHaveLength(0);
  });

  it("posts a refused sandbox to #alerts once across fresh starts, while the terminal gets it every start (#111)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    runner.support = { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    let posts = 0;
    for (const start of [1, 2]) {
      const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
      const lines: string[] = [];
      const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
      try {
        await new Promise((r) => setTimeout(r, 20));
        posts += client.inChannel("alerts").filter((m) => m.content.includes("Not starting agents")).length;
        expect(lines.join("\n"), `start ${start}`).toContain("Not starting agents: Claude Code has no sandbox on native Windows");
        expect(lines.at(-1), `start ${start}`).toMatch(/^\[app\] halted: nothing runs until you fix the above and send \/orchid resume/);
      } finally {
        await daemon.stop();
      }
    }
    expect(posts).toBe(1);
  });

  it("never says supervising when a pause from a previous run holds (#111)", async () => {
    const a = tempRepo();
    const runner = new FakeSessionRunner();
    const first = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: () => {} });
    first.projects[0]!.project.ledger.setSetting("paused", "1");
    await first.stop();
    const lines: string[] = [];
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, pollMs: 0, watchMs: 0, log: (l) => lines.push(l) });
    try {
      expect(lines.join("\n")).not.toContain("supervising");
      expect(lines.at(-1)).toBe("[app] paused: nothing runs until you stop Orchid, run `orchid resume`, and start it again.");
    } finally {
      await daemon.stop();
    }
  });

  it("answers /orchid resume with the reason and fix while the halt's cause still holds, not \"Resumed.\" (#111)", async () => {
    const a = tempRepo();
    const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
    const runner = new FakeSessionRunner();
    runner.support = { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    const daemon = await startDaemon({ projects: [{ name: "app", root: a }], runner, chat: { client, ownerId: OWNER }, pollMs: 0, watchMs: 0, log: () => {} });
    try {
      const told = () => client.inChannel("alerts").filter((m) => m.content.includes("Not starting agents")).length;
      const before = told();
      const replies = await client.command("resume", OWNER);
      expect(replies.join("\n")).not.toContain("Resumed");
      expect(replies.join("\n")).toContain("Not starting agents: Claude Code has no sandbox on native Windows");
      expect(replies.join("\n")).toContain("agentSandbox.required");
      // The reply is the answer: no second notice in #alerts.
      expect(told()).toBe(before);
      expect(daemon.projects[0]!.supervisor!.state).toBe("halted");
    } finally {
      await daemon.stop();
    }
  });
});

describe("loadProjects", () => {
  it("resolves roots against the file and rejects bad entries", () => {
    const repo = tempRepo();
    const dir = path.dirname(repo);
    const file = path.join(dir, "projects.json");
    writeFileSync(file, JSON.stringify([{ name: "app", root: "./repo" }]));
    expect(loadProjects(file)).toEqual([{ name: "app", root: repo }]);

    writeFileSync(file, JSON.stringify([{ name: "app", root: "./repo" }, { name: "app", root: "./repo" }]));
    expect(() => loadProjects(file)).toThrow(/twice/);
    writeFileSync(file, "[]");
    expect(() => loadProjects(file)).toThrow(/non-empty/);
    expect(() => loadProjects(path.join(tempDir(), "missing.json"))).toThrow(/No projects file/);
  });
});
