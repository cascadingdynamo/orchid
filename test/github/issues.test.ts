import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { FakeIssueSource, syncIssues } from "../../src/github/issues.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempRepo } from "../helpers.js";

async function orchid(cwd: string, argv: string[], issues?: FakeIssueSource, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: (t) => err.push(t), issues });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repoWithGithub() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "config");
  return repo;
}

describe("GitHub issues sync", () => {
  it("keeps the local inbox bucket on upgrade, while honoring real milestone removals (#422)", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    for (const [issue, milestone] of [[18, "Next release"], [19, "Phase A"], [20, "Next release"]] as const) {
      ledger.addTask({ id: `I${issue}`, title: "Item", status: "inbox", issue, milestone });
      gh.add({ number: issue, title: "Item", labels: ["orchid"], milestone: null });
      // The 0.6.4 ledger recorded authorship alone when filing the first two issues.
      if (issue !== 20) ledger.setSetting(`github.created:${issue}`, "orchid");
    }
    await syncIssues(ledger, gh, "orchid");
    expect(ledger.getTask("I18")!.milestone).toBe("Next release");
    expect(ledger.getTask("I19")!.milestone).toBeNull();
    expect(ledger.getTask("I20")!.milestone).toBeNull();
    gh.issues.get(18)!.milestone = "Next release";
    await syncIssues(ledger, gh, "orchid");
    gh.issues.get(18)!.milestone = null;
    await syncIssues(ledger, gh, "orchid");
    expect(ledger.getTask("I18")!.milestone).toBeNull();
  });

  it("brings labelled issues into the inbox, promotes on orchid:queued, writes progress back, and closes", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    gh.add({ number: 7, title: "Crash on empty config", labels: ["orchid", "lane:fix", "severity:critical"] });
    gh.add({ number: 8, title: "Not for Orchid", labels: ["question"] });

    let r = await syncIssues(ledger, gh, "orchid");
    expect(r.added).toEqual(["GH-7"]);
    expect(ledger.getTask("GH-7")).toMatchObject({ status: "inbox", issue: 7, lane: "fix", severity: "critical" });
    expect(ledger.getTask("GH-8")).toBeUndefined();

    gh.issues.get(7)!.labels.push("orchid:queued");
    r = await syncIssues(ledger, gh, "orchid");
    expect(r.promoted).toEqual(["GH-7"]);
    expect(ledger.getTask("GH-7")!.status).toBe("planned");

    ledger.updateTask("GH-7", { status: "running", stream_id: undefined });
    await syncIssues(ledger, gh, "orchid");
    expect(gh.issues.get(7)!.labels).toContain("orchid:running");
    expect(gh.posted).toEqual([{ number: 7, body: "Orchid started work on this." }]);
    await syncIssues(ledger, gh, "orchid"); // no repeat comment
    expect(gh.posted).toHaveLength(1);

    gh.issues.get(7)!.state = "closed";
    gh.issues.get(7)!.stateReason = "completed";
    r = await syncIssues(ledger, gh, "orchid");
    expect(r.closed).toEqual(["GH-7"]);
    expect(ledger.getTask("GH-7")!.status).toBe("done");
  });

  it("reports added, removed and edited checks while work runs, ignoring prose, progress and repeated reads", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    const issue = gh.add({ number: 7, title: "Parse", labels: ["orchid"] });
    const sync = () => syncIssues(ledger, gh, "orchid");
    const notices = () => ledger.listEvents({ kind: "handoff.requested" }).map((e) => e.payload);
    await sync();
    issue.body = "Intro\n## Done when\n- [ ] numbers parse\n- errors name the row";
    await sync();
    ledger.updateTask("GH-7", { status: "running" });
    gh.posted.push({ number: 7, author: "somebody", body: "Old request", at: "2000-01-01T00:00:00Z" });
    await sync();
    issue.body = "New intro\n## Done when\n- errors name the row\n- [x] numbers parse";
    gh.posted.push({ number: 7, author: "alice", body: "Thanks!" });
    await sync();
    expect(notices()).toEqual([]);
    issue.body += "\n- strings are rejected";
    await sync();
    await sync();
    expect(notices()).toMatchObject([{ task: "GH-7", issue: 7, criteria: true, comment: false }]);
    issue.body = issue.body.replace("numbers parse", "signed numbers parse");
    await sync();
    issue.body = "";
    await sync();
    expect(notices()).toHaveLength(3);
    expect(ledger.getSetting("github.body:7")).toBe("");
    ledger.updateTask("GH-7", { status: "done" });
    issue.body = "- one more point";
    gh.posted.push({ number: 7, author: "alice", body: "One more requirement." });
    await sync();
    expect(notices()).toHaveLength(3);
    ledger.close();
  });

  it.each(["created", "promoted"])("the first comment scan starts when work began, even if the %s task was edited since", async (how) => {
    const start = Date.parse("2026-12-21T14:00:01Z");
    let clock = start - 1000;
    const ledger = new Ledger(":memory:", { now: () => new Date(clock) });
    const gh = new FakeIssueSource();
    gh.add({ number: 7, title: "Parse", labels: ["orchid"] });
    if (how === "promoted") await syncIssues(ledger, gh, "orchid");
    clock = start;
    if (how === "promoted") ledger.updateTask("GH-7", { status: "running" });
    else ledger.addTask({ id: "GH-7", title: "Parse", status: "running", issue: 7 });
    gh.posted.push({ number: 7, author: "alice", body: "Also check decimals.", at: new Date(start + 1000).toISOString() });
    clock = start + 2000;
    ledger.updateTask("GH-7", { priority: 5 });
    await syncIssues(ledger, gh, "orchid");
    await syncIssues(ledger, gh, "orchid");
    expect(ledger.listEvents({ kind: "handoff.requested" })).toMatchObject([{ payload: { issue: 7, task: "GH-7", criteria: false, comment: true } }]);
    ledger.close();
  });

  it("watches a linked issue without the intake label and retries a failed comment read without replaying old comments", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    const issue = gh.add({ number: 7, title: "Parse", body: "- numbers parse" });
    ledger.addTask({ id: "parser", title: "Parser", status: "running", issue: 7 });
    const sync = () => syncIssues(ledger, gh, "orchid");
    const notices = () => ledger.listEvents({ kind: "handoff.requested" }).map((e) => e.payload);
    gh.posted.push({ number: 7, author: "alice", body: "Please handle spaces.", at: "2000-01-01T00:00:00Z" });
    await sync();
    const read = gh.comments.bind(gh);
    gh.comments = async () => { throw new Error("offline"); };
    issue.body = "- signed numbers parse";
    gh.posted.push({ number: 7, author: "alice", body: "Thanks, check decimal input too." });
    await sync();
    expect(notices()).toMatchObject([{ task: "parser", criteria: true, comment: false }]);
    gh.comments = read;
    await sync();
    await sync();
    expect(notices()).toMatchObject([{ criteria: true }, { criteria: false, comment: true }]);
    expect(ledger.getSetting("github.comments:7")).not.toContain("decimal");
    expect(ledger.getTask("GH-7")).toBeUndefined();
    expect(issue.labels).toEqual([]);
    expect(gh.posted).toHaveLength(2);
    ledger.close();
  });

  it("never makes a task of a decision record or an epic, and drops one made before", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    gh.add({ number: 46, title: "ADR: PR-only landing", labels: ["adr", "orchid"] });
    gh.add({ number: 50, title: "Epic: Phase 1", labels: ["orchid:epic", "epic", "orchid"] });
    gh.add({ number: 51, title: "Real work", labels: ["orchid"] });
    // Imported by an older Orchid, before the rule.
    ledger.addTask({ id: "GH-47", title: "ADR: Main landing guard", status: "planned", issue: 47 });
    gh.add({ number: 47, title: "ADR: Main landing guard", labels: ["adr", "orchid"] });
    const r = await syncIssues(ledger, gh, "orchid");
    expect(r.added).toEqual(["GH-51"]);
    expect(r.dropped).toEqual(["GH-47"]);
    expect(ledger.getTask("GH-46")).toBeUndefined();
    expect(ledger.getTask("GH-47")!.status).toBe("dropped");
    // The record pass leaves the decision record open: Orchid did not file it as work.
    const { syncGitHub } = await import("../../src/github/record.js");
    const { DEFAULT_CONFIG } = await import("../../src/config.js");
    await syncGitHub(ledger, { ...DEFAULT_CONFIG, github: { repo: "me/app", roadmap: false } }, gh);
    expect(gh.issues.get(47)!.state).toBe("open");
  });

  it("drops the task when the issue is closed as not planned", async () => {
    const ledger = new Ledger(":memory:");
    const gh = new FakeIssueSource();
    gh.add({ number: 3, title: "Maybe later", labels: ["orchid"] });
    await syncIssues(ledger, gh, "orchid");
    Object.assign(gh.issues.get(3)!, { state: "closed", stateReason: "not_planned" });
    await syncIssues(ledger, gh, "orchid");
    expect(ledger.getTask("GH-3")!.status).toBe("dropped");
  });

  it("files a promoted agent item as a queued issue, and labels a promoted issue task", async () => {
    const repo = repoWithGithub();
    const gh = new FakeIssueSource();
    await orchid(repo, ["task", "add", "T9", "Cache the parser output"], gh, { ORCHID_ROLE: "orchestrator" });
    const promoted = await orchid(repo, ["task", "promote", "T9"], gh);
    expect(promoted.out).toContain("Filed as issue #1.");
    expect(gh.issues.get(1)).toMatchObject({ title: "Cache the parser output", labels: ["orchid", "orchid:queued", "lane:feature"] });

    gh.add({ number: 5, title: "From GitHub", labels: ["orchid"] });
    await orchid(repo, ["issues", "sync"], gh);
    await orchid(repo, ["task", "promote", "GH-5"], gh);
    expect(gh.issues.get(5)!.labels).toContain("orchid:queued");
  });
});

describe("intake inbox", () => {
  it("flags a likely duplicate, and lets the owner merge or drop items", async () => {
    const repo = tempRepo();
    await orchid(repo, ["task", "add", "T1", "Handle empty config files in the parser"]);
    const dup = await orchid(repo, ["task", "add", "T2", "Parser: handle empty config files"], undefined, { ORCHID_ROLE: "worker" });
    expect(dup.err).toContain('Note: this looks like T1 ("Handle empty config files in the parser")');
    expect((await orchid(repo, ["task", "merge", "T2", "--into", "T1"])).out).toBe("T2: merged into T1");
    await orchid(repo, ["task", "add", "T3", "Rename a variable"], undefined, { ORCHID_ROLE: "worker" });
    expect((await orchid(repo, ["task", "drop", "T3", "--reason", "nitpick"])).out).toBe("T3: dropped");
  });

  it("pauses a feature for review once it collects three open follow-ups", async () => {
    const repo = tempRepo();
    await orchid(repo, ["task", "add", "F", "Board view"]);
    const env = { ORCHID_ROLE: "worker", ORCHID_TASK_ID: "F" };
    await orchid(repo, ["task", "add", "F1", "Board colours"], undefined, env);
    await orchid(repo, ["task", "add", "F2", "Board sorting"], undefined, env);
    const third = await orchid(repo, ["task", "add", "F3", "Board keyboard shortcuts"], undefined, env);
    expect(third.err).toMatch(/F reached its follow-up cap \(3\); it is paused and the owner is asked \(question #1\)/);
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.getTask("F")!.status).toBe("blocked");
    expect(l.getTask("F3")).toMatchObject({ status: "inbox", parent: "F" });
    // A re-plan is recommended, not "I'll look" (#285 F4).
    expect(l.getQuestion(1)).toMatchObject({ recommended: "Re-plan with the follow-ups", options: ["Re-plan with the follow-ups", "Carry on", "Drop the follow-ups", "I'll look"] });
    l.close();
  });
});
