import { DEFAULT_CONFIG } from "../../src/config.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import type { CheckRun, CiSource } from "../../src/github/ci.js";
import { landReady, landStream } from "../../src/streams/land.js";
import { afterMerged, mergeStreamPr, openStreamPr } from "../../src/streams/merge.js";
import { recordFinding, requestPreMergeReview } from "../../src/streams/blind-review.js";
import { isSpikeStream } from "../../src/streams/spike.js";
import { awaitingMerge, holdsSlot, streamNotesPath, takesNewWork } from "../../src/streams/next.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";

/**
 * Spikes never land (#136): a stream holding a spike task is never pushed, gets no PR and is
 * never merged or recorded as merged, whoever asks and with whatever flag. Runs the real CLI on a
 * temp repository with a bare remote, against the fake forge, with green CI throughout.
 */

const CHECK = "ubuntu-latest · Node 22";

class GreenCi implements CiSource {
  async checkRuns(): Promise<CheckRun[]> {
    return [{ name: CHECK, status: "completed", conclusion: "success" }];
  }
}

async function world(config: Record<string, unknown> = {}) {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", remote);
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, ".gitignore"), ".orchid/\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, merge: { requiredChecks: [CHECK] }, ...config }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ci");
  git(repo, "push", "-q", "origin", "main");
  const pulls = new FakePullRequests();
  pulls.headOf = (branch) => {
    try {
      return git(remote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return undefined;
    }
  };
  const ci = new GreenCi();
  const run = async (env: Record<string, string>, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd: repo, env, out: (t) => out.push(t), err: (t) => err.push(t), pulls, ci });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const orchid = (...argv: string[]) => run({}, ...argv);
  /** The orchestrator, not the owner. */
  const agent = (...argv: string[]) => run({ ORCHID_ROLE: "orchestrator" }, ...argv);
  git(repo, "checkout", "-q", "-b", "orchid/try-ui");
  git(repo, "commit", "-q", "--allow-empty", "-m", "spike: try the layout");
  git(repo, "checkout", "-q", "main");
  expect((await orchid("stream", "open", "try-ui", "--branch", "orchid/try-ui")).code).toBe(0);
  expect((await orchid("task", "add", "S1", "Try the layout", "--stream", "try-ui", "--kind", "spike")).code).toBe(0);
  const project = testProject(repo);
  const env = { ledger: project.ledger, root: repo, orchidDir: project.paths.dir, config: loadConfig(repo), pulls, ci };
  const remoteBranch = () => {
    try {
      return git(remote, "rev-parse", "refs/heads/orchid/try-ui");
    } catch {
      return undefined;
    }
  };
  return { repo, remote, pulls, orchid, agent, env, remoteBranch, mainOnRemote: () => git(remote, "rev-parse", "refs/heads/main") };
}

describe("a spike never lands", () => {
  it("is never pushed and gets no PR, from the CLI or from Orchid's own landing pass", async () => {
    const w = await world();
    const main = w.mainOnRemote();
    expect(isSpikeStream(w.env.ledger, "try-ui")).toBe(true);
    const pr = await w.orchid("stream", "pr", "try-ui");
    expect(pr.code).not.toBe(0);
    expect(pr.err).toContain("spike code never lands on main");
    await expect(openStreamPr(w.env, "try-ui")).rejects.toThrow(/never lands/);
    // Finished: the daemon's pass leaves it alone.
    w.env.ledger.updateTask("S1", { status: "done" });
    expect(await landReady(w.env)).toEqual([]);
    expect(w.pulls.prs).toEqual([]);
    expect(w.pulls.calls.filter((c) => c.startsWith("create"))).toEqual([]);
    expect(w.remoteBranch()).toBeUndefined();
    expect(w.mainOnRemote()).toBe(main);
  });

  it("is never merged, even with a PR someone opened by hand and green CI", async () => {
    const w = await world();
    // A PR opened outside Orchid for the spike's branch: still never merged.
    git(w.repo, "push", "-q", "origin", "orchid/try-ui");
    await w.pulls.create({ head: "orchid/try-ui", base: "main", title: "spike", body: "" });
    w.env.ledger.updateTask("S1", { status: "done" });
    const merge = await w.orchid("stream", "merge", "try-ui");
    expect(merge.code).not.toBe(0);
    expect(merge.err).toContain("spike code never lands on main");
    expect((await landStream(w.env, "try-ui", { owner: true })).merged).toBe(false);
    expect((await mergeStreamPr(w.env, "try-ui")).problems.join(" ")).toContain("never lands");
    expect(w.pulls.calls.filter((c) => c.startsWith("merge"))).toEqual([]);
    expect(w.pulls.prs[0]!.merged).toBe(false);
    // Nor recorded as merged by hand, with or without --force.
    expect((await w.orchid("stream", "update", "try-ui", "--status", "merged")).code).not.toBe(0);
    expect((await w.orchid("stream", "update", "try-ui", "--status", "merged", "--force")).code).not.toBe(0);
    expect(w.env.ledger.getStream("try-ui")!.status).not.toBe("merged");
  });

  it("a normal stream still opens its PR (the rule is only for spikes)", async () => {
    const w = await world();
    w.env.ledger.setSetting("task.kind:S1", undefined);
    expect(isSpikeStream(w.env.ledger, "try-ui")).toBe(false);
    const pr = await w.orchid("stream", "pr", "try-ui");
    expect(pr.code).toBe(0);
    expect(w.pulls.prs).toHaveLength(1);
  });
});

describe("a spike's light gates (#136)", () => {
  const plan = (w: Awaited<ReturnType<typeof world>>, id: string, text: string) => {
    mkdirSync(path.join(w.env.orchidDir, "plans"), { recursive: true });
    writeFileSync(path.join(w.env.orchidDir, "plans", `${id}.md`), text);
  };
  const SCOPE_ONLY = "# S1\n\n## Scope\nDoes a two-column layout fit the settings panel? It should teach which column holds the preview.\n";

  it("moves to ready with only a Scope, where a normal task needs the full plan", async () => {
    const w = await world({ enforcement: "block" });
    w.env.ledger.updateTask("S1", { status: "planned" });
    plan(w, "S1", SCOPE_ONLY);
    expect((await w.orchid("task", "ready", "S1")).code).toBe(0);
    expect(w.env.ledger.getTask("S1")!.status).toBe("ready");
    // An empty Scope is still refused.
    expect((await w.orchid("task", "add", "S2", "Try more", "--stream", "try-ui", "--kind", "spike", "--status", "planned")).code).toBe(0);
    plan(w, "S2", "# S2\n\n## Scope\n\n");
    const empty = await w.orchid("task", "ready", "S2");
    expect(empty.code).not.toBe(0);
    expect(empty.err).toContain("needs only ## Scope");
    // A normal task with the same plan is refused: every gate still applies to it.
    expect((await w.orchid("task", "add", "N1", "Normal", "--status", "planned")).code).toBe(0);
    plan(w, "N1", SCOPE_ONLY.replace("S1", "N1"));
    const normal = await w.orchid("task", "ready", "N1");
    expect(normal.code).not.toBe(0);
    expect(normal.err).toMatch(/missing: Done when, Risk/);
  });

  it("is done with a finding and no test run; the finished stream is dropped, archived here only, and frees its slot", async () => {
    const w = await world({ enforcement: "block" });
    w.env.ledger.updateTask("S1", { status: "running" });
    const stream = () => w.env.ledger.getStream("try-ui")!;
    expect(holdsSlot(w.env.ledger, stream())).toBe(true);
    // Without a finding: refused, under the evidence gate, saying how to record one.
    const bare = await w.orchid("task", "done", "S1");
    expect(bare.code).not.toBe(0);
    expect(bare.err).toContain('orchid task done S1 --finding "<what you learned>"');
    expect(w.env.ledger.eventsSince(0, "gate.blocked").some((e) => e.payload.task === "S1" && e.payload.gate === "evidence")).toBe(true);
    // With one: no passing run, no self-check, no review; done.
    const done = await w.orchid("task", "done", "S1", "--finding", "Two columns fit; the preview goes on the right.");
    expect(done.code).toBe(0);
    expect(w.env.ledger.getTask("S1")!.status).toBe("done");
    expect(readFileSync(streamNotesPath(w.env.orchidDir, "try-ui"), "utf8")).toContain("Finding (S1): Two columns fit; the preview goes on the right.");
    // Finished: dropped (never merged), the branch kept and archived here, not on the remote.
    expect(done.out).toContain("Spike stream try-ui is finished");
    expect(stream().status).toBe("dropped");
    expect(holdsSlot(w.env.ledger, stream())).toBe(false);
    expect(awaitingMerge(w.env.ledger, stream())).toBe(false);
    expect(git(w.repo, "rev-parse", "refs/heads/orchid/try-ui")).toBe(git(w.repo, "rev-parse", "refs/archive/orchid/try-ui"));
    expect(() => git(w.remote, "rev-parse", "--verify", "-q", "refs/archive/orchid/try-ui")).toThrow();
    expect(w.remoteBranch()).toBeUndefined();
  });

  it("takes a plain Finding: line in the stream notes; a normal task still needs its passing run", async () => {
    const w = await world({ enforcement: "block" });
    w.env.ledger.updateTask("S1", { status: "running" });
    expect((await w.orchid("stream", "note", "try-ui", "Finding: the library cannot stream; use the other one.")).code).toBe(0);
    expect((await w.orchid("task", "done", "S1")).code).toBe(0);
    expect((await w.orchid("task", "add", "N1", "Normal", "--status", "running")).code).toBe(0);
    const normal = await w.orchid("task", "done", "N1");
    expect(normal.code).not.toBe(0);
    expect(normal.err).toContain("has no passing run");
    // --finding is only for spikes.
    expect((await w.orchid("task", "done", "N1", "--finding", "x")).err).toContain("N1 is not a spike");
  });

  it("dropping its last open task finishes the spike stream too", async () => {
    const w = await world();
    expect((await w.orchid("task", "drop", "S1", "--reason", "answered elsewhere")).code).toBe(0);
    expect(w.env.ledger.getStream("try-ui")!.status).toBe("dropped");
    expect(git(w.repo, "rev-parse", "refs/archive/orchid/try-ui")).toBe(git(w.repo, "rev-parse", "refs/heads/orchid/try-ui"));
  });
});

describe("a spike keeps a stream of its own (#136)", () => {
  it("refuses normal work in a spike stream and a spike in a normal stream, by add, kind, spike and stream open", async () => {
    const w = await world();
    const add = await w.orchid("task", "add", "N1", "Normal work", "--stream", "try-ui");
    expect(add.code).not.toBe(0);
    expect(add.err).toContain("give the spike a stream of its own");
    expect(w.env.ledger.getTask("N1")).toBeUndefined();
    // Turning the spike into normal work beside another spike would mix them too.
    expect((await w.orchid("task", "add", "S2", "Another try", "--stream", "try-ui", "--kind", "spike")).code).toBe(0);
    expect((await w.orchid("task", "kind", "S2", "normal")).code).not.toBe(0);
    expect((await w.orchid("task", "spike", "S2", "--off")).code).not.toBe(0);
    // A normal stream refuses a spike.
    git(w.repo, "branch", "orchid/parser");
    expect((await w.orchid("stream", "open", "parser", "--branch", "orchid/parser")).code).toBe(0);
    expect((await w.orchid("task", "add", "N2", "Tokenizer", "--stream", "parser")).code).toBe(0);
    expect((await w.orchid("task", "add", "S3", "Try a lexer", "--stream", "parser", "--kind", "spike")).code).not.toBe(0);
    expect((await w.orchid("task", "add", "N5", "Parser", "--stream", "parser")).code).toBe(0);
    expect((await w.orchid("task", "kind", "N2", "spike")).code).not.toBe(0);
    expect((await w.orchid("task", "spike", "N2")).code).not.toBe(0);
    // Nor does a new stream start with both.
    expect((await w.orchid("task", "add", "S4", "Try X", "--kind", "spike")).code).toBe(0);
    expect((await w.orchid("task", "add", "N3", "Do Y")).code).toBe(0);
    const both = await w.orchid("stream", "open", "mixed", "--task", "S4,N3");
    expect(both.code).not.toBe(0);
    expect(w.env.ledger.getStream("mixed")).toBeUndefined();
  });

  it("is never given routed work by area", async () => {
    const w = await world();
    w.env.ledger.updateStream("try-ui", { owned_paths: ["src/ui/**"] });
    expect(takesNewWork(w.env.ledger, w.env.ledger.getStream("try-ui")!)).toBe(false);
    const routed = await w.orchid("task", "add", "N1", "Fix the panel", "--area", "src/ui/panel.ts");
    expect(routed.code).toBe(0);
    expect(w.env.ledger.getTask("N1")!.stream_id).toBeNull();
  });
});

describe("a spike cannot launder work past the gates (#136 review)", () => {
  it("refuses the chain: spike at ready, done with a finding, kind back to normal, stream reopened", async () => {
    const w = await world({ enforcement: "block" });
    // Normal work in its own stream, ready to start.
    git(w.repo, "checkout", "-q", "-b", "orchid/parser");
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "feat: parser");
    git(w.repo, "checkout", "-q", "main");
    expect((await w.orchid("stream", "open", "parser", "--branch", "orchid/parser")).code).toBe(0);
    expect((await w.orchid("task", "add", "T", "Parser", "--stream", "parser")).code).toBe(0);
    // While it has not started, its kind may change.
    expect((await w.agent("task", "kind", "T", "spike")).code).toBe(0);
    w.env.ledger.updateTask("T", { status: "running" });
    expect((await w.agent("task", "done", "T", "--finding", "x")).code).toBe(0);
    expect(w.env.ledger.getStream("parser")!.status).toBe("dropped");
    // Turning it back into normal work is refused, by both commands.
    const back = await w.agent("task", "kind", "T", "normal");
    expect(back.code).not.toBe(0);
    expect(back.err).toContain("T's kind is locked (it is done)");
    expect((await w.agent("task", "spike", "T", "--off")).code).not.toBe(0);
    expect(w.env.ledger.getSetting("task.kind:T")).toBe("spike");
    // Reopening the finished spike stream is the owner's.
    const reopen = await w.agent("stream", "update", "parser", "--status", "open");
    expect(reopen.code).not.toBe(0);
    expect(reopen.err).toContain("Only the owner reopens a spike stream");
    expect(w.env.ledger.getStream("parser")!.status).toBe("dropped");
    // And had it been reopened, it would still never land.
    expect(await landReady(w.env)).toEqual([]);
    expect(w.pulls.prs).toEqual([]);
  });

  it("refuses the variant: a finished spike with no stream turned normal, then given a stream", async () => {
    const w = await world({ enforcement: "block" });
    expect((await w.orchid("task", "add", "T2", "Loose spike", "--kind", "spike", "--status", "running")).code).toBe(0);
    expect((await w.agent("task", "done", "T2", "--finding", "nothing")).code).toBe(0);
    expect((await w.agent("task", "kind", "T2", "normal")).code).not.toBe(0);
    // A started normal task cannot become a spike to skip its gates either.
    expect((await w.orchid("task", "add", "N", "Normal", "--status", "running")).code).toBe(0);
    expect((await w.agent("task", "kind", "N", "spike")).err).toContain("N's kind is locked (it is running)");
    expect((await w.agent("task", "spike", "N")).code).not.toBe(0);
    // Given a stream, the spike still makes it a spike stream: it never lands.
    git(w.repo, "branch", "orchid/loose");
    expect((await w.orchid("stream", "open", "loose", "--branch", "orchid/loose", "--task", "T2")).code).toBe(0);
    expect((await w.orchid("stream", "pr", "loose")).err).toContain("never lands");
    // The owner may still change a locked kind; the lock is for agents.
    expect((await w.orchid("task", "kind", "N", "feature")).code).toBe(0);
  });
});

describe("nothing adds normal work to a spike stream (#136 review)", () => {
  it("a merge elsewhere gives open normal streams a sync task, but not the spike stream", async () => {
    const w = await world();
    const l = w.env.ledger;
    l.updateTask("S1", { status: "running" });
    l.addStream({ id: "parser", lane: "feature" });
    l.addTask({ id: "N1", title: "Parser", stream_id: "parser", status: "running" });
    l.addStream({ id: "done-one", lane: "feature" });
    // Both build on it (#622: only a dependent stream gets main after a merge).
    for (const s of l.listStreams().filter((x) => x.id !== "done-one")) l.updateStream(s.id, { depends_on: ["done-one"] });
    afterMerged(l, "done-one");
    expect(l.listTasks().filter((t) => t.id.includes("-sync-")).map((t) => t.stream_id)).toEqual(["parser"]);
  });

  it("a pre-merge review finding on a spike stream goes to the inbox, not into the stream", async () => {
    const w = await world();
    const l = w.env.ledger;
    requestPreMergeReview(l, "try-ui", { head: "a".repeat(40), areas: ["authority"] });
    const t = recordFinding(l, "try-ui", { title: "x", scenario: "y", evidence: "z", relevance: "plan", impact: "i", cause: "c" }, "owner", undefined, { root: ".", config: DEFAULT_CONFIG });
    expect(t.stream_id).toBeNull();
    expect(t.status).toBe("inbox");
  });
});
