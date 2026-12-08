import { describe, expect, it } from "vitest";
import { renderPage, renderRegions, waitedFor } from "../src/dashboard-page.js";
import type { DashboardView, ProjectView } from "../src/dashboard-view.js";

const project = (over: Partial<ProjectView> = {}): ProjectView => ({
  key: "orchid",
  name: "orchid",
  control: "active",
  health: [{ text: "Context 10%", tone: "plain" }, { text: "5-hour limit 78%", tone: "warn", title: "Resets 14:00 UTC" }],
  waiting: [
    { key: "t:T3", kind: "blocked", critical: true, title: "T3 Tag check <fails>", from: "Release flow", minutes: 40, command: "orchid task show T3" },
    { key: "q:1", kind: "question", critical: false, title: "Tag v0.1.0 now?", from: "Orchid", minutes: 12, command: "orchid question answer 1 Approved" },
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
    },
  ],
  ...over,
});
const view = (p: ProjectView = project()): DashboardView => ({ projects: [p], queue: "Test queue: nothing running", waitingCount: p.waiting.length, title: p.waiting.length ? `(${p.waiting.length}) ${p.name}` : p.name, builtAt: 0 });

describe("dashboard page", () => {
  it("has one heading line: the icon and the project name, never a second 'Orchid' (#161)", () => {
    const html = renderPage(view(), { token: "s3cret", canStop: true });
    expect(html.match(/<h1[^>]*>[\s\S]*?<\/h1>/g)).toHaveLength(1);
    expect(html).toMatch(/<h1 class="name"><svg class="logo"[\s\S]*<\/svg><span>orchid<\/span><\/h1>/);
    expect(html).toContain("<title>(2) orchid</title>");
  });

  it("says critical in words and names each item's kind on its icon (#161)", () => {
    const html = renderPage(view(), { token: "t", canStop: true });
    expect(html).toContain('<span class="cw">critical</span>');
    expect(html).toContain('title="Blocked" aria-label="Blocked, critical"');
    expect(html).toContain('title="Question" aria-label="Question"');
    expect(html).toContain("T3 Tag check &lt;fails&gt;");
    expect(html).toContain("from Release flow · waiting 40 min");
    expect(html).toContain(">orchid task show T3</code>");
    // A critical task in a stream's list carries a text badge too.
    expect(html).toMatch(/T2<\/b> Palette <span class="b crit">critical<\/span>/);
  });

  it("shows a calm state when nothing waits", () => {
    const html = renderPage(view(project({ waiting: [] })), { token: "t", canStop: true });
    expect(html).toContain("Nothing needs you.");
    expect(html).toContain("<title>orchid</title>");
  });

  it("makes each stream a button that opens its tasks in place", () => {
    const html = renderPage(view(), { token: "t", canStop: true });
    expect(html).toMatch(/<div class="st" role="button" tabindex="0" aria-expanded="false" aria-controls="tasks-0-0" data-stream="brand">/);
    expect(html).toMatch(/<div class="tasks" id="tasks-0-0" hidden>/);
    expect(html.match(/<i class="on"><\/i>/g)).toHaveLength(2);
  });

  it("carries the session secret, updates in place and loads nothing from elsewhere", () => {
    const html = renderPage(view(), { token: "s3cret", canStop: true });
    expect(html).toContain('<meta name="orchid-token" content="s3cret">');
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).not.toMatch(/(src|href)="https?:/);
    expect(html).toContain('<a href="/api/status">Raw status (JSON)</a>');
  });

  it("offers Stop only when the server can stop, and no state button without an orchestrator", () => {
    expect(renderPage(view(), { token: "t", canStop: true })).toContain("Stop Orchid…");
    expect(renderPage(view(), { token: "t", canStop: false })).not.toContain("Stop Orchid…");
    const watch = renderPage(view(project({ control: null })), { token: "t", canStop: true });
    expect(watch).not.toContain('class="sb"');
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
});
