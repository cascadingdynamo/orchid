import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";

import { loadConfig } from "../../src/config.js";
import { effectivePriorities, ownsPath, usageBudget } from "../../src/streams/next.js";
import { wantVerification } from "../../src/streams/verify.js";
import { MAINTENANCE_LANE } from "../../src/maintenance/sweep.js";
import { git, tempRepo, testLedger, testEnv } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    cwd,
    env: testEnv(env),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repoWith(config: Record<string, unknown>) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "config");
  return repo;
}

const ledgerOf = (repo: string) => testLedger(path.join(repo, ".orchid", "orchid.db"));

describe("why orchid next has nothing to start (#490)", () => {
  const next = async (repo: string) => (await orchid(repo, ["next"])).out.split("\n")[0];

  it("no work yet: it names the questions that wait, and never says the roadmap may be done", async () => {
    const repo = repoWith({});
    expect(await next(repo)).toBe("Nothing to start: No work is planned yet, and no question is open. Ask the owner what they want built.");
    const l = ledgerOf(repo);
    const ids = ["What is it for?", "What first?"].map((text) => l.askQuestion({ text, kind: "text" }).id);
    expect(await next(repo)).toBe(`Nothing to start: No work is planned yet. It waits for the owner's answer to questions #${ids[0]}, #${ids[1]}.`);
  });

  it("everything done", async () => {
    const repo = repoWith({});
    ledgerOf(repo).addTask({ id: "T1", title: "Sum", status: "done" });
    expect(await next(repo)).toBe("Nothing to start: Every task is done. The roadmap may be done.");
  });

  it("work under way: what each task waits for", async () => {
    const repo = repoWith({});
    const l = ledgerOf(repo);
    l.addStream({ id: "web", lane: "feature", branch: "feat/web" });
    l.addTask({ id: "T1", title: "Page", status: "verifying", stream_id: "web" });
    l.addTask({ id: "T2", title: "Colour", status: "blocked" });
    l.registerAgent({ id: "w2", role: "worker", task_id: "T2" });
    l.askQuestion({ text: "Which colour?", kind: "text", agent_id: "w2" });
    expect(await next(repo)).toMatch(/^Nothing to start: T1 is built and being checked: record its self-check, then `orchid task done T1`\. T2 is blocked until the owner answers its question\.$/);
    l.updateTask("T1", { status: "done" });
    l.updateTask("T2", { status: "dropped" });
    expect(await next(repo)).toMatch(/^Nothing to start: stream web is finished and waits to be merged: the owner says yes with ✅ in Discord or `orchid stream merge web` in their terminal, and Orchid merges it\.$/);
    l.updateStream("web", { status: "merged" });
    wantVerification(l, "web");
    expect(await next(repo)).toMatch(/landed task\(s\) wait for a verifier.*: T1/);
    expect((await orchid(repo, ["next"])).out).toContain("Nothing to start: T1 landed and waits for its verifier.");
  });
});

describe("orchid next and the stream cap", () => {
  it("opens streams while slots are free, then continues them, and says why it waits", async () => {
    const repo = repoWith({ enforcement: "block", maxStreams: 2, lanes: { fix: { min: 0 }, feature: { min: 1 } } });
    await orchid(repo, ["task", "add", "T1", "Parse config files"]);
    await orchid(repo, ["task", "add", "T2", "Render the board"]);
    await orchid(repo, ["task", "add", "T3", "Export CSV"]);

    let next = await orchid(repo, ["next"]);
    expect(next.out).toContain("Open a feature stream for T1: Parse config files.");
    expect(next.out).toContain("stream open parse-config-files --lane feature --task T1");
    expect((await orchid(repo, ["stream", "open", "parser", "--task", "T1", "--owns", "src/parser/**"])).out).toBe("parser: open");
    expect(readFileSync(path.join(repo, ".orchid", "streams", "parser", "NOTES.md"), "utf8")).toContain("src/parser/**");

    // The open stream has no editor yet, so it comes first.
    next = await orchid(repo, ["next"]);
    expect(next.out).toMatch(/^Continue stream parser with T1/);
    expect(next.out).toContain(path.join(repo, ".orchid", "streams", "parser", "NOTES.md"));

    // Give it an editor, then the next ready task needs a new stream.
    const w = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1", "--status", "running"])).out;
    let l = ledgerOf(repo);
    expect(l.getAgent(w)).toMatchObject({ stream_id: "parser", kind: "implementer" });
    l.close();
    expect((await orchid(repo, ["next"])).out).toMatch(/^Open a feature stream for T2/);
    await orchid(repo, ["stream", "open", "board", "--task", "T2"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T2", "--status", "running"]);

    // Two of two slots in use.
    next = await orchid(repo, ["next"]);
    expect(next.out).toContain("Nothing to start: ready work is waiting for a slot (feature: 2 of 2 stream slots in use (maxStreams is 2): new work waits for a stream to finish, or raise maxStreams)");
    expect(next.out).toContain("streams with an editor at work: parser, board");
    const refused = await orchid(repo, ["stream", "open", "export", "--task", "T3"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("Refused: no stream slot for lane feature");

    const list = await orchid(repo, ["stream", "list"]);
    expect(list.out).toContain("Stream slots: 2 of 2.");
    expect(list.out).toMatch(/parser {2}open {2}feature {2}0 built of 1 tasks {2}editor worker-1 on T1 {2}owns src\/parser\/\*\*/);
  });

  it("keeps a slot for the fix lane, and lets critical work open a fix stream over the cap", async () => {
    const repo = repoWith({ enforcement: "block", maxStreams: 2, lanes: { fix: { min: 1 }, feature: { min: 1 } } });
    await orchid(repo, ["task", "add", "F1", "Feature one"]);
    await orchid(repo, ["task", "add", "F2", "Feature two"]);
    await orchid(repo, ["task", "add", "B1", "Fix the flaky test", "--lane", "fix"]);
    await orchid(repo, ["stream", "open", "one", "--task", "F1"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "F1", "--status", "running"]);
    // A second feature stream would take the slot the waiting fix needs.
    const feature = await orchid(repo, ["stream", "open", "two", "--task", "F2"]);
    expect(feature.err).toMatch(/kept for another lane/);
    expect((await orchid(repo, ["next"])).out).toMatch(/Open a fix stream for B1/);
    await orchid(repo, ["stream", "open", "fixes", "--lane", "fix", "--task", "B1"]);

    // A critical item goes to a fix stream; once the fix stream has merged, it may open one even when the cap is full.
    await orchid(repo, ["task", "add", "C1", "Main build is red", "--lane", "fix", "--severity", "critical"]);
    await orchid(repo, ["stream", "update", "fixes", "--status", "merged"]);
    expect((await orchid(repo, ["next"])).out).toMatch(/Open a fix stream for C1: Main build is red \(critical\)/);
    await orchid(repo, ["stream", "open", "two", "--task", "F2", "--force"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "F2", "--status", "running"]);
    // Now two streams hold both slots, and the critical fix still opens.
    expect((await orchid(repo, ["stream", "open", "hotfix", "--lane", "fix", "--task", "C1"])).out).toBe("hotfix: open");
  });

  it("never reorders for the upkeep share: maintenance waits its turn, and next shows the share (#140)", async () => {
    const repo = repoWith({ enforcement: "block", maxStreams: 4, lanes: { fix: { min: 0 }, feature: { min: 0 } }, maintenance: { share: 0.5, windowDays: 7, sweepDays: 7, pollWinners: 2 } });
    await orchid(repo, ["task", "add", "F1", "Feature one"]);
    const l = ledgerOf(repo);
    l.addTask({ id: "M1", title: "Split the big file", status: "ready", lane: MAINTENANCE_LANE });
    l.addStream({ id: "busy", lane: "feature" });
    l.close();
    // An old config's maintenance.share is ignored: the old floor would have put M1 first, and no limit is shown.
    const next = await orchid(repo, ["next"]);
    expect(next.out).toMatch(/^Open a feature stream for F1/);
    expect(next.out).toMatch(/Upkeep share: 0% of \d+ stream-hour\(s\) in maintenance streams\. Information only/);
    expect(next.out).not.toMatch(/limit/);
  });

  it("shows a stale reading in stream list and status, and does not block on it", async () => {
    const repo = repoWith({ maxStreams: 4 });
    await orchid(repo, ["task", "add", "F1", "Feature"]);
    const l = ledgerOf(repo);
    // A leftover test fixture: a refusal with no reset time from a day ago.
    l.setSetting("usage.window.five_hour", JSON.stringify({ status: "rejected", window: "five_hour", at: new Date(Date.now() - 24 * 3_600_000).toISOString(), from: "fixture" }));
    l.close();
    const list = (await orchid(repo, ["stream", "list"])).out;
    expect(list).toContain("Stream slots: 0 of 4.");
    expect(list).toContain("Usage: five-hour reading 1.0 days old (from fixture): stale, ignored.");
    expect((await orchid(repo, ["status", "--no-reconcile"])).out).toContain("Usage: five-hour reading 1.0 days old (from fixture): stale, ignored.");
  });

  it("lowers the cap past the soft usage limit and opens nothing past the hard one", async () => {
    const repo = repoWith({ maxStreams: 4, lanes: { fix: { min: 1 }, feature: { min: 1 } }, usage: { mode: "fixed" } });
    await orchid(repo, ["task", "add", "F1", "Feature"]);
    await orchid(repo, ["task", "add", "B1", "Bug", "--lane", "fix"]);
    let l = ledgerOf(repo);
    l.setSetting("usage.last", JSON.stringify({ status: "allowed_warning", utilization: 0.8, window: "five_hour" }));
    l.close();
    expect((await orchid(repo, ["next"])).out).toMatch(/Open a fix stream for B1/);
    await orchid(repo, ["stream", "open", "fixes", "--lane", "fix", "--task", "B1"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "B1", "--status", "running"]);
    expect((await orchid(repo, ["next"])).out).toContain('Held by usage.mode "fixed" (it slows streams at 75% when usage.softLimit is not set): 80% of the 5-hour limit is used, so 2 streams, fix lane only (the feature lane waits). Raise usage.softLimit, or set usage.mode to "off"');
    const list = (await orchid(repo, ["stream", "list"])).out;
    expect(list).toContain("Stream slots: 1 of 2 (your cap is 4).");
    expect(list).toContain('Held by usage.mode "fixed"');

    l = ledgerOf(repo);
    l.setSetting("usage.last", JSON.stringify({ status: "allowed", utilization: 0.95 }));
    l.close();
    expect((await orchid(repo, ["next"])).out).toContain("Held by usage.hardLimit 0.9: 95% of the usage limit is used, so no new streams. To use more before the reset, raise usage.hardLimit (at most 0.98)");
  });

  it("follows softLimit and hardLimit, not Claude Code's own warning, when the reading has a figure", async () => {
    const repo = repoWith({ maxStreams: 3, usage: { softLimit: 0.9, hardLimit: 0.95 }, lanes: { fix: { min: 0 }, feature: { min: 1 } } });
    await orchid(repo, ["task", "add", "F1", "Feature"]);
    const l = ledgerOf(repo);
    // Claude Code warns at 85%, below this owner's 90% soft limit: full cap, roadmap work opens.
    l.setSetting("usage.last", JSON.stringify({ status: "allowed_warning", utilization: 0.85, window: "seven_day" }));
    expect(usageBudget(l, loadConfig(repo))).toEqual({ cap: 3, level: "ok" });
    expect((await orchid(repo, ["next"])).out).toMatch(/Open a feature stream for F1/);
    // Past the owner's soft limit it throttles.
    l.setSetting("usage.last", JSON.stringify({ status: "allowed_warning", utilization: 0.91 }));
    expect(usageBudget(l, loadConfig(repo)).level).toBe("soft");
    // A warning with no figure still throttles, and a reading whose window has reset no longer counts.
    l.setSetting("usage.last", JSON.stringify({ status: "allowed_warning" }));
    expect(usageBudget(l, loadConfig(repo)).level).toBe("soft");
    l.setSetting("usage.last", JSON.stringify({ status: "allowed_warning", utilization: 0.97, resetsAt: Date.now() - 1000 }));
    expect(usageBudget(l, loadConfig(repo)).level).toBe("ok");
    l.close();
  });

  it("refuses a second editor in a stream at spawn, but allows a reviewer", async () => {
    const repo = repoWith({ enforcement: "block" });
    await orchid(repo, ["task", "add", "T1", "a"]);
    await orchid(repo, ["task", "add", "T2", "b"]);
    await orchid(repo, ["stream", "open", "s1", "--task", "T1,T2"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--id", "w1", "--task", "T1", "--status", "running"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--id", "w2", "--task", "T2"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--id", "r1", "--task", "T1", "--kind", "reviewer"]);
    const spawn = (id: string) =>
      orchid(repo, ["hook", "pre-tool-use"], {}, { cwd: repo, session_id: "s", tool_name: "Agent", tool_input: { prompt: `[orchid:${id}] go` } });
    const second = await spawn("w2");
    expect(JSON.parse(second.out).hookSpecificOutput.permissionDecisionReason).toContain("already has an editor (w1 on T1)");
    expect((await spawn("r1")).out).toBe("");
  });

  it("opens waiting streams and queues a merge of main into open ones when a stream merges", async () => {
    const repo = repoWith({});
    await orchid(repo, ["stream", "open", "base"]);
    await orchid(repo, ["stream", "open", "other"]);
    expect((await orchid(repo, ["stream", "open", "later", "--depends", "base"])).out).toBe("later: waiting (waiting for base to merge)");
    const before = ledgerOf(repo);
    before.updateStream("other", { depends_on: ["base"] });
    before.close();
    await orchid(repo, ["stream", "update", "base", "--status", "merged"]);
    const l = ledgerOf(repo);
    expect(l.getStream("later")!.status).toBe("open");
    // Only a stream that builds on what merged gets main now (#622); others get it before they land.
    expect(l.getTask("other-sync-base")).toMatchObject({ stream_id: "other", status: "ready", title: "Merge main into other (after base merged) and run its checks again" });
    l.close();
  });

  it("routes a task to the stream that owns its area, and appends stream notes", async () => {
    const repo = repoWith({});
    await orchid(repo, ["stream", "open", "web", "--owns", "web/**"]);
    expect((await orchid(repo, ["task", "add", "T1", "Fix the login form", "--area", "web/login/form.tsx"])).out).toBe("T1 (routed to stream web)");
    const note = await orchid(repo, ["stream", "note", "web", "Forms use the shared validator in web/lib."]);
    expect(readFileSync(note.out, "utf8")).toMatch(/- \d{4}-\d{2}-\d{2}: Forms use the shared validator in web\/lib\.\n$/);
    // Reviewers read the notes with one command, not by finding the file.
    const notes = await orchid(repo, ["stream", "notes", "web"]);
    expect(notes.out).toBe(readFileSync(note.out, "utf8").trimEnd());
    expect(notes.out).toContain("# Stream web notes");
    const missing = await orchid(repo, ["stream", "notes", "nope"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No stream nope");
  });

  it("never routes new work by area into a stream that is done and waiting to merge", async () => {
    const repo = repoWith({});
    await orchid(repo, ["stream", "open", "hooks", "--owns", "src/hooks/**"]);
    await orchid(repo, ["task", "add", "T1", "Guard main", "--stream", "hooks"]);
    ledgerOf(repo).updateTask("T1", { status: "done" });
    // The stream's PR is what lands next: the split starts a stream of its own later.
    expect((await orchid(repo, ["task", "add", "T2", "Split handlers.ts", "--area", "src/hooks/handlers.ts"])).out).toBe("T2");
    expect(ledgerOf(repo).getTask("T2")!.stream_id).toBeNull();
    // A plan naming the area does not pull it in either.
    const plan = path.join(repo, ".orchid", "T2-plan.md");
    writeFileSync(plan, "# T2\n\n## Files\n\n- src/hooks/handlers.ts\n");
    ledgerOf(repo).updateTask("T2", { plan_path: plan });
    const next = await orchid(repo, ["next", "--json"]);
    expect(JSON.parse(next.out).action).not.toBe("continue");
  });
});

describe("stream helpers", () => {
  it("matches owned path globs", () => {
    expect(ownsPath(["web/**"], "web/a/b.ts")).toBe(true);
    expect(ownsPath(["web"], "web/a.ts")).toBe(true);
    expect(ownsPath(["src/*.ts"], "src/a.ts")).toBe(true);
    expect(ownsPath(["src/*.ts"], "src/x/a.ts")).toBe(false);
    expect(ownsPath(["web/**"], "webby/a.ts")).toBe(false);
  });

  it("matches **/ on whole path segments, at any depth", () => {
    expect(ownsPath(["**/generated/**"], "generated/a.ts")).toBe(true);
    expect(ownsPath(["**/generated/**"], "src/x/generated/a.ts")).toBe(true);
    expect(ownsPath(["**/generated/**"], "src/regenerated/a.ts")).toBe(false);
    expect(ownsPath(["src/**/b.ts"], "src/b.ts")).toBe(true);
    expect(ownsPath(["src/**/b.ts"], "src/x/y/b.ts")).toBe(true);
    expect(ownsPath(["src/**/b.ts"], "src/xb.ts")).toBe(false);
    expect(ownsPath(["**/*.d.ts"], "a.d.ts")).toBe(true);
  });

  it.each([
    ["src/**/", "src/a.ts", true],
    ["src/**/", "src/x/a.ts", true],
    ["src/**/", "lib/a.ts", false],
    ["**/", "a.ts", true],
    ["**/", "x/y/a.ts", true],
    ["**", "a.ts", true],
    ["**", "x/y/a.ts", true],
    ["**/x", "x", true],
    ["**/x", "a/x", true],
    ["**/x", "ax", false],
  ])("a glob ending in **/ still covers what is under it: %s on %s is %s", (glob, file, owned) => {
    expect(ownsPath([glob], file)).toBe(owned);
  });

  it("lifts a dependency to the priority of the tasks waiting on it", () => {
    const t = (id: string, priority: number, depends_on: string[] = []) =>
      ({ id, priority, depends_on, status: "ready" }) as unknown as Parameters<typeof effectivePriorities>[0][number];
    const eff = effectivePriorities([t("A", 0), t("B", 0, ["A"]), t("C", 5, ["B"])]);
    expect(eff.get("A")).toBe(5);
    expect(eff.get("B")).toBe(5);
  });
});
