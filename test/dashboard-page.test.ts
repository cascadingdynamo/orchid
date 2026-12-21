import { describe, expect, it } from "vitest";
import { PAGE_SCRIPT, renderPage, renderRegions, waitedFor } from "../src/dashboard-page.js";
import type { DashboardView, ProjectView, StreamRow } from "../src/dashboard-view.js";

const project = (over: Partial<ProjectView> = {}): ProjectView => ({
  key: "orchid",
  name: "orchid",
  control: "active",
  reason: null,
  until: null,
  owner: "Working: 1 worker runs. 2 things wait on you: task T3 is blocked (\"Tag check <fails>\"), and 1 more.",
  health: [{ text: "Context 10%", tone: "plain" }, { text: "5-hour limit 78%", tone: "warn", title: "Resets 14:00 UTC" }],
  waiting: [
    { key: "t:T3", kind: "blocked", critical: true, title: "T3 Tag check <fails>", from: "Release flow", minutes: 40, command: "orchid task show T3", commandTitle: "Inspect the blocked task in your terminal." },
    { key: "q:1", kind: "question", critical: false, title: "Tag v0.1.0 now?", from: "Orchid", minutes: 12, command: "orchid question answer 1 Approved", commandTitle: "Review your choices." },
  ],
  streams: [
    {
      key: "brand",
      name: "Dashboard brand",
      lane: "ui",
      task: { id: "T1", title: "Favicon", critical: false, blocked: false },
      stage: 1,
      stageLabel: "running",
      stages: [
        { label: "ready", tasks: [{ id: "T2", title: "Palette", critical: true, blocked: false }] },
        { label: "running", tasks: [{ id: "T1", title: "Favicon", critical: false, blocked: false }] },
      ],
      model: { text: "Sonnet 5", why: "raised for high-risk work" },
    },
  ],
  ...over,
});
const view = (p: ProjectView = project()): DashboardView => ({ projects: [p], queue: "Test queue: nothing running", waitingCount: p.waiting.length, title: p.waiting.length ? `(${p.waiting.length}) ${p.name}` : p.name, builtAt: 0 });

describe("dashboard page", () => {
  it("has one heading line: the icon and the project name, never a second 'Orchid' (#161)", () => {
    const html = renderPage(view(), { access: "act", canStop: true });
    expect(html.match(/<h1[^>]*>[\s\S]*?<\/h1>/g)).toHaveLength(1);
    expect(html).toMatch(/<h1 class="name"><svg class="logo"[\s\S]*<\/svg><span>orchid<\/span><\/h1>/);
    expect(html).toContain("<title>(2) orchid</title>");
  });

  it("says critical in words and names each item's kind on its icon (#161)", () => {
    const html = renderPage(view(), { access: "act", canStop: true });
    expect(html).toContain('<span class="cw">critical</span>');
    expect(html).toContain('title="Blocked" aria-label="Blocked, critical"');
    expect(html).toContain('title="Question" aria-label="Question"');
    expect(html).toContain("T3 Tag check &lt;fails&gt;");
    expect(html).toContain("from Release flow · waiting 40 min");
    expect(html).toContain('title="Inspect the blocked task in your terminal.">orchid task show T3</code>');
    expect(html).toContain('title="Review your choices.">orchid question answer 1 Approved</code>');
    // A critical task in a stream's list carries a text badge too.
    expect(html).toMatch(/T2<\/b> Palette <span class="b crit">critical<\/span>/);
  });

  it("shows a calm state when nothing waits", () => {
    const html = renderPage(view(project({ waiting: [] })), { access: "act", canStop: true });
    expect(html).toContain("Nothing needs you.");
    expect(html).toContain("<title>orchid</title>");
  });

  it("shows a stream's model as a badge in a cell that is there with or without one (#256)", () => {
    const html = renderRegions(view()).projects[0]!.streams;
    expect(html).toContain('<span class="mdl"><span class="b" aria-label="Model Sonnet 5"><span>Sonnet 5</span></span></span>');
    // No hover-only reason, and no model id or internal reason anywhere in the row.
    expect(html).not.toMatch(/claude-sonnet-5|role default|title="[^"]*Sonnet/);
    // The badge is inline-flex, so the ellipsis sits on the label's own span (#256 review).
    expect(renderPage(view(), { access: "act", canStop: true })).toContain(".mdl .b>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}");
    const none = renderRegions(view(project({ streams: [{ ...project().streams[0]!, model: null }] }))).projects[0]!.streams;
    expect(none).toContain('<span class="mdl"></span>');
    expect(none).toContain('<p class="mwhy"></p>');
  });

  it("says why a stream runs on its model in plain words, in its opened row, without hover (#256 review)", () => {
    const html = renderRegions(view()).projects[0]!.streams;
    expect(html).toMatch(/<div class="tasks" id="tasks-0-0" hidden><p class="mwhy">Why Sonnet 5: raised for high-risk work\.<\/p>/);
    // Without a reason the line is still there, empty, so an open panel doesn't move when one arrives.
    const older = renderRegions(view(project({ streams: [{ ...project().streams[0]!, model: { text: "Sonnet 5", why: null } }] }))).projects[0]!.streams;
    expect(older).toContain('<div class="tasks" id="tasks-0-0" hidden><p class="mwhy"></p>');
    expect(renderPage(view(), { access: "act", canStop: true })).toContain(".mwhy{grid-column:1/-1;margin:0;min-height:1.4em;");
  });

  it("keeps the model's place on every layout, so a badge coming or going moves no row (#256 review)", () => {
    const html = renderPage(view(), { access: "act", canStop: true });
    // Desktop: the 96px column is reserved whether or not a badge is in it.
    expect(html).toContain(".st{display:grid;grid-template-columns:200px minmax(0,1fr) auto 96px 180px;");
    // Stacked (900px and below): the model shares the name line, in a reserved 96px column, so a
    // badge appearing or going (the poll swaps the streams region) adds or removes no line.
    const start = html.indexOf("@media (max-width:900px)");
    const stacked = html.slice(start, html.indexOf("}}", start) + 2);
    expect(stacked).toContain(".st{grid-template-columns:minmax(0,1fr) 96px;");
    expect(stacked).toContain(".st .sn{grid-row:1;grid-column:1}");
    expect(stacked).toContain(".st .mdl{grid-row:1;grid-column:2;justify-content:flex-end}");
    expect(stacked).toMatch(/\.st \.task\{grid-column:1\/-1;/);
    expect(stacked).toMatch(/\.st \.trk\{grid-column:1\/-1;/);
    // Nothing hides or collapses the model cell anywhere.
    expect(html).not.toMatch(/\.mdl:empty|\.mdl\{[^}]*display:none/);
    // The same markup with and without a badge: one cell, the same elements around it.
    const rows = (model: StreamRow["model"]) => renderRegions(view(project({ streams: [{ ...project().streams[0]!, model }] }))).projects[0]!.streams;
    const shape = (h: string) => h.replace(/<span class="mdl">.*?<\/span><\/span><\/span>|<span class="mdl"><\/span>/, "<MDL>").replace(/<p class="mwhy">[^<]*<\/p>/, "<WHY>");
    expect(shape(rows(null))).toBe(shape(rows({ text: "Sonnet 5", why: "raised for high-risk work" })));
  });

  it("makes each stream a button that opens its tasks in place", () => {
    const html = renderPage(view(), { access: "act", canStop: true });
    expect(html).toMatch(/<div class="st" role="button" tabindex="0" aria-expanded="false" aria-controls="tasks-0-0" data-stream="brand">/);
    expect(html).toMatch(/<div class="tasks" id="tasks-0-0" hidden>/);
    expect(html.match(/<i class="on"><\/i>/g)).toHaveLength(2);
  });

  it("carries no secret, updates in place and loads nothing from elsewhere", () => {
    const html = renderPage(view(), { access: "act", canStop: true });
    expect(html).not.toContain("orchid-token");
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toMatch(/(src|href)="https?:/);
    expect(html).toContain('<a href="/api/status">Raw status (JSON)</a>');
  });

  it("offers Stop only when the server can stop, and no state button without an orchestrator", () => {
    expect(renderPage(view(), { access: "act", canStop: true })).toContain("Stop Orchid…");
    expect(renderPage(view(), { access: "act", canStop: false })).not.toContain("Stop Orchid…");
    const watch = renderPage(view(project({ control: null })), { access: "act", canStop: true });
    expect(watch).not.toContain('class="sb"');
    expect(watch).toContain("Watching only.");
    const local = renderPage(view(project({ control: null })), { access: "needs-link", canStop: true });
    expect(local).toContain("Watching only.");
    expect(local).not.toMatch(/app menu|--open/);
  });

  it("serves the regions the page swaps in on each update", () => {
    const r = renderRegions(view());
    expect(r.title).toBe("(2) orchid");
    expect(r.projects[0]).toMatchObject({ key: "orchid", control: "active" });
    expect(r.projects[0]!.waiting).toContain("Tag v0.1.0 now?");
    expect(r.queue).toBe("Test queue: nothing running");
  });

  it("words how long something has waited", () => {
    expect(waitedFor(0)).toBe("waiting under a minute");
    expect(waitedFor(12)).toBe("waiting 12 min");
    expect(waitedFor(125)).toBe("waiting 2 h 5 min");
    expect(waitedFor(60 * 50)).toBe("waiting 2 days");
  });

  it("read-only pages disable the button and suggest the terminal only on the computer running Orchid", () => {
    const local = renderPage(view(), { access: "needs-link", canStop: true });
    expect(local).toContain('data-state="active" disabled');
    expect(local).not.toContain("Stop Orchid…");
    expect(local).toContain("Read-only. Sign in with <code>orchid dashboard --open</code> on this computer.");
    expect(local).not.toContain("app menu");
    const remote = renderPage(view(), { access: "read-only", canStop: true });
    expect(remote).toContain('data-state="active" disabled');
    expect(remote).not.toMatch(/app menu|--open/);
  });

  it("escapes quotes so no text breaks out of an attribute or into markup", () => {
    const evil = `x" onmouseover="alert(1)' onfocus='alert(2)"><script>alert(3)</script>`;
    const p = project({
      key: evil,
      name: evil,
      health: [{ text: evil, tone: "plain", title: evil }],
      waiting: [{ key: evil, kind: "question", critical: false, title: evil, from: evil, minutes: 1, command: evil, commandTitle: evil }],
      streams: [{ ...project().streams[0]!, key: evil, name: evil, lane: evil, task: { id: evil, title: evil, critical: false, blocked: false } }],
    });
    const html = renderPage(view(p), { access: "act", canStop: true });
    const body = html.slice(html.indexOf("<body>"), html.indexOf("<script>"));
    expect(body).not.toContain("<script>");
    expect(body).not.toMatch(/["'] on(mouseover|focus)=/);
    expect(body).toContain("x&quot; onmouseover=&quot;alert(1)&#39; onfocus=&#39;alert(2)&quot;&gt;&lt;script&gt;");
    expect(html).toContain(`<title>(1) ${"x&quot; onmouseover"}`);
  });
});

/**
 * The page's script, run against a small stand-in for the browser: enough of document, fetch and
 * timers to drive polling and the state button.
 */
function browser() {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const elem = (extra: Record<string, unknown> = {}) => {
    const attrs: Record<string, string> = {};
    return { textContent: "", innerHTML: "", hidden: true, dataset: {} as Record<string, string>, classList: { toggle() {} }, setAttribute: (k: string, v: string) => (attrs[k] = v), removeAttribute: (k: string) => delete attrs[k], getAttribute: (k: string) => attrs[k] ?? null, querySelector: () => null, closest: () => null, ...extra };
  };
  const upd = elem();
  const note = elem();
  const proj = elem({ dataset: { project: "app" } });
  const state = elem({ dataset: { state: "active" } });
  (proj as { querySelector: (s: string) => unknown }).querySelector = (s: string) => (s === ".note" ? note : null);
  (state as { closest: (s: string) => unknown }).closest = (s: string) => (s === ".state" ? state : s === ".proj" ? proj : null);
  const doc = {
    hidden: false,
    title: "",
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: (s: string) => (s === ".proj" ? [proj] : []),
    getElementById: (id: string) => (id === "upd" ? upd : null),
    addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] ??= []).push(f),
  };
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const fetches: { url: string; resolve: (r: { ok: boolean; status: number; json: () => Promise<unknown> }) => void; reject: (e: Error) => void }[] = [];
  const fetch = (url: string) => new Promise((resolve, reject) => fetches.push({ url, resolve, reject }));
  const setTimeout = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { fn, ms });
    return id;
  };
  const clearTimeout = (id: number) => timers.delete(id);
  const setInterval = () => 0;
  new Function("document", "fetch", "setTimeout", "clearTimeout", "setInterval", PAGE_SCRIPT)(doc, fetch, setTimeout, clearTimeout, setInterval);
  const polls = () => [...timers.entries()].filter(([, t]) => t.ms === 15000);
  const fire = (id: number) => {
    const t = timers.get(id)!;
    timers.delete(id);
    t.fn();
  };
  const emit = (type: string, e: unknown = {}) => listeners[type]?.forEach((f) => f(e));
  const flush = () => new Promise((r) => globalThis.setTimeout(r, 0));
  return { doc, polls, fire, emit, fetches, flush, note, state };
}

const view0 = { title: "app", queue: null, projects: [] };

describe("dashboard page script", () => {
  it("keeps one poll chain when the tab hides and shows during a request", async () => {
    const b = browser();
    expect(b.polls()).toHaveLength(1);
    b.fire(b.polls()[0]![0]);
    expect(b.fetches).toHaveLength(1);
    // Hidden, then shown again while the first request is still out.
    b.doc.hidden = true;
    b.emit("visibilitychange");
    b.doc.hidden = false;
    b.emit("visibilitychange");
    expect(b.fetches).toHaveLength(2);
    for (const f of b.fetches) f.resolve({ ok: true, status: 200, json: async () => view0 });
    await b.flush();
    await b.flush();
    expect(b.polls()).toHaveLength(1);
  });

  it("says to reload the page when an action is refused, in the button's notice", async () => {
    const b = browser();
    b.emit("click", { target: b.state });
    const req = b.fetches.find((f) => f.url === "/api/action")!;
    req.resolve({ ok: false, status: 403, json: async () => ({}) });
    await b.flush();
    await b.flush();
    expect(b.note.hidden).toBe(false);
    expect(b.note.textContent).toBe("That did not go through. Reload the page.");
  });
});

describe("a stream row's task keeps a readable width (#256 review)", () => {
  const css = renderPage(view(), { access: "act", canStop: true });
  const px = (re: RegExp) => Number(re.exec(css)![1]);

  it("lays the row out in one line only where its task column gets at least 200px, and stacks it below", () => {
    const cols = /\.st\{display:grid;grid-template-columns:([^;]+);gap:(\d+)px/.exec(css)!;
    const fixed = cols[1]!.split(" ").filter((c) => /^\d+px$/.test(c)).reduce((a, c) => a + parseInt(c, 10), 0);
    const gaps = (cols[1]!.split(" ").length - 1) * Number(cols[2]);
    const stackBelow = px(/@media \(max-width:(\d+)px\)\{\.st\{grid-template-columns:minmax\(0,1fr\)/);
    // At the narrowest one-line width: the page's side padding (20px each), the row's (6px each), and the risk badge's auto cell (at most 80px).
    const task = stackBelow + 1 - 40 - 12 - fixed - gaps - 80;
    expect(task).toBeGreaterThanOrEqual(200);
    for (const width of [360, 720, 900]) expect(width <= stackBelow, `${width}px stacks`).toBe(true);
    expect(1240 > stackBelow).toBe(true);
  });
});
