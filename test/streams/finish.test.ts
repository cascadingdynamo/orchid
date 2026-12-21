import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { enterIdle, ROADMAP_DONE } from "../../src/actors/idle.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import type { CliRunner } from "../../src/forge/cli.js";
import { GhPullRequests } from "../../src/forge/pulls.js";
import { proposeTask } from "../../src/direction/plan-pieces.js";
import type { Ledger } from "../../src/ledger/ledger.js";
import { recordSelfCheck, selfCheckProblems, taskDoneWhen } from "../../src/ledger/selfcheck.js";
import { setTaskKind } from "../../src/ledger/spec.js";
import { reservedIdReason } from "../../src/ledger/task-ids.js";
import { admitFinish, FINISH_ADMITTED, FINISH_ROUNDS, finishOffer, finishTitle } from "../../src/streams/finish.js";
import { OWNER } from "../../src/authority/index.js";
import { landReady, ownerHold } from "../../src/streams/land.js";
import { nextWork } from "../../src/streams/next.js";
import { ROUNDS_TO_TELL } from "../../src/streams/pre-merge.js";
import { headWaits, recordWait, type WaitKind } from "../../src/streams/pressure.js";
import { git, tempDir, tempRepo, testEnv, testLedger } from "../helpers.js";
import { finish, landEnv, world } from "./merge-world.js";

/**
 * The finish action (#428): a stuck PR of an approved stream, with no fix round under way, gets one
 * fix task from `orchid next` under integration pressure. The class it guards: an authority bypass
 * through "finishing" work. Each case below names what it holds.
 */

const SRC = path.resolve(import.meta.dirname, "../../src");
/** A commit-like head for `name`, and the finish task id Orchid keys by it. */
const head = (name: string) => createHash("sha1").update(name).digest("hex");
const fid = (stream: string, h = head(`${stream}-head`)) => `${stream}-finish-${h.slice(0, 12)}`;
const A = fid("a");
const ME = "orchestrator-1";

/** A ledger on a clock that moves a second per write, so a record is newer than the work before it. */
function project(dir = tempDir()) {
  let clock = Date.now();
  const tick = () => new Date((clock += 1000));
  const ledger = testLedger(path.join(dir, ".orchid", "orchid.db"), { now: tick });
  // maxStreams 2: with no landing history the norm is 1 PR waiting, so two stuck PRs are pressure.
  const config: OrchidConfig = { ...DEFAULT_CONFIG, maxStreams: 2, lanes: {} };
  return { dir, ledger, config, ...helpers(ledger, { root: dir, config }, () => tick().getTime()) };
}

function helpers(ledger: Ledger, o: { root: string; config: OrchidConfig }, now: () => number = () => Date.now() + 60_000) {
  const record = (stream: string, pr: number, kinds: string[], at = head(`${stream}-head`)) =>
    recordWait(ledger, o, stream, { number: pr, headSha: at }, kinds.map((kind) => ({ kind: kind as WaitKind, text: kind })), now(), ["src/x.ts"]);
  return {
    record,
    /** A finished stream with Orchid's PR `pr`, whose land pass saw `kinds` on its head. */
    finished(stream: string, pr: number, kinds: string[], extra: { taskStatus?: "done" | "dropped" } = {}) {
      ledger.addStream({ id: stream, lane: "feature", branch: `orchid/${stream}` });
      ledger.addTask({ id: `${stream}-t`, title: `Work of ${stream}`, status: extra.taskStatus ?? "done", lane: "feature", stream_id: stream });
      ledger.setSetting(`github.pr:${stream}`, JSON.stringify({ number: pr, url: `https://forge.test/pr/${pr}` }));
      ledger.logEvent("stream.pr_opened", { stream, pr });
      record(stream, pr, kinds);
    },
  };
}

const finishEvents = (ledger: Ledger) => ledger.eventsSince(0, FINISH_ADMITTED);
const dir = (p: { dir: string }) => path.join(p.dir, ".orchid");

describe("(a) a stuck PR gets one finish action", () => {
  it("requires proof for admitted finish work already in flight, without reopening old work or trusting ids", () => {
    const p = project();
    p.finished("a", 11, ["changes", "findings"]);
    p.finished("b", 12, ["findings"]);
    const task = admitFinish(p.ledger, p.config, "a", ME);
    // The admission event already existed before the self-check started requiring criteria.
    expect(p.ledger.getSetting(`task.donewhen:${task.id}`)).toBeUndefined();
    const lines = taskDoneWhen(p.ledger, task);
    expect(lines).toEqual(["For PR #11, address the changes a reviewer with write access requested", "For PR #11, fix or answer the open review warnings"]);
    const old = p.ledger.updateTask(task.id, { status: "done" });
    expect(taskDoneWhen(p.ledger, old)).toEqual([]);
    p.ledger.updateTask(task.id, { status: "verifying" });
    const check = { doneWhen: lines.map((text) => ({ text, proof: "PR #11 review" })), failureModes: [{ text: "bad export", proof: "test/export.ts" }], docPromises: [] };
    expect(selfCheckProblems({ ...check, doneWhen: [] }, lines, [])[0]).toContain("PR #11");
    expect(selfCheckProblems(check, lines, [])).toEqual([]);
    recordSelfCheck(p.ledger, task.id, check, "worker");
    expect(taskDoneWhen(p.ledger, p.ledger.updateTask(task.id, { status: "done" }))).toEqual(lines);
    const other = p.ledger.addTask({ id: fid("b"), title: task.title, status: "ready", stream_id: "b", parent: "b-t" });
    expect(taskDoneWhen(p.ledger, other)).toEqual([]);
  });

  it("offers one fix task for the oldest stuck PR, admits it into that stream under its approved work, and never twice", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["findings", "ci-queued"]);
    const next = nextWork(p.ledger, p.config, dir(p), p.dir);
    expect(next).toMatchObject({ action: "finish", pr: 11, kinds: ["changes"], authorisedBy: "a-t" });
    expect(next.action === "finish" && next.stream.id).toBe("a");

    const t = admitFinish(p.ledger, p.config, "a", ME);
    expect(t).toMatchObject({ id: A, status: "ready", stream_id: "a", parent: "a-t", lane: "feature" });
    expect(t.title).toBe("Finish PR #11 of a: address the changes a reviewer with write access requested. Only that PR's open findings; new work goes to the inbox");
    // Recorded with its authority and who asked, so it can be audited.
    const [e] = finishEvents(p.ledger);
    expect(e!.payload).toEqual({ task: A, stream: "a", authorised_by: "a-t", pr: 11, head: head("a-head"), branch: "orchid/a", kinds: ["changes"], round: 1 });
    expect(e!.actor).toBe(ME);

    // The fix round is under way: `a` continues with it, and is never offered again.
    expect(nextWork(p.ledger, p.config, dir(p), p.dir)).toMatchObject({ action: "continue", task: { id: A } });
    expect(() => admitFinish(p.ledger, p.config, "a", ME)).toThrow(/no finish action now/);
  });

  it("offers nothing without integration pressure", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    expect(nextWork(p.ledger, p.config, dir(p), p.dir).action).toBe("wait");
  });
});

describe("(c) fail closed: no action for an unapproved or foreign stream, or with nothing to finish", () => {
  const cases: [string, (p: ReturnType<typeof project>) => void][] = [
    ["a stream with no accepted work done", (p) => p.finished("a", 11, ["changes"], { taskStatus: "dropped" })],
    [
      "a stream whose only done work is a task Orchid made (a finish task never authorises another)",
      (p) => {
        p.finished("a", 11, ["changes"], { taskStatus: "dropped" });
        p.ledger.addTask({ id: fid("a", head("old")), title: "Earlier finish", status: "done", lane: "feature", stream_id: "a" });
        p.ledger.addTask({ id: "a-sync-other", title: "Merge main", status: "done", lane: "feature", stream_id: "a" });
        p.record("a", 11, ["changes"]);
      },
    ],
    [
      "a spike stream",
      (p) => {
        p.finished("a", 11, ["changes"]);
        setTaskKind(p.ledger, "a-t", "spike");
      },
    ],
    [
      "a stream that is not open",
      (p) => {
        p.finished("a", 11, ["changes"]);
        p.ledger.updateStream("a", { status: "waiting" });
      },
    ],
    [
      "a PR that is not Orchid's own (none saved for the stream)",
      (p) => {
        p.finished("a", 11, ["changes"]);
        p.ledger.setSetting("github.pr:a", undefined);
      },
    ],
    [
      "a record for another PR than the one Orchid opened",
      (p) => {
        p.finished("a", 11, ["changes"]);
        p.ledger.setSetting("github.pr:a", JSON.stringify({ number: 99, url: "" }));
      },
    ],
    ["no open finding (only CI waits)", (p) => p.finished("a", 11, ["ci-failed", "ci-queued"])],
    ["changes only the owner turns into work (an outside review, open threads, the owner's no)", (p) => p.finished("a", 11, ["changes-held"])],
    ["a conflict (left to #429, never merged in by an agent)", (p) => p.finished("a", 11, ["conflict"])],
  ];
  for (const [name, setup] of cases) {
    it(`offers nothing for ${name}, and admitFinish refuses it`, () => {
      const p = project();
      setup(p);
      // Two more stuck PRs keep pressure on; CI failures only, so neither is finishable.
      p.finished("other", 50, ["ci-failed"]);
      p.finished("third", 51, ["ci-failed"]);
      expect(finishOffer(p.ledger, p.config)).toBeUndefined();
      expect(() => admitFinish(p.ledger, p.config, "a", ME)).toThrow(/no finish action now/);
      expect(p.ledger.listTasks().filter((t) => t.id.startsWith(A))).toEqual([]);
      expect(finishEvents(p.ledger)).toEqual([]);
    });
  }
});

describe("(d) no action while a fix round is running, or before the land pass has seen its result", () => {
  it("waits for unfinished work, for a pass after the work finished, and for a PR at the branch's head", () => {
    const p = project();
    p.finished("a", 11, ["findings"]);
    p.finished("b", 12, ["ci-failed"]);
    // A pre-merge review finding filed into `a` is its fix round.
    p.ledger.addTask({ id: "REV-a-1", title: "Finding", status: "ready", lane: "fix", stream_id: "a" });
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    // Done after the land pass last looked: the pass has not judged the fix yet (M2).
    p.ledger.updateTask("REV-a-1", { status: "done" });
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    // The next pass sees the PR behind the branch: still nothing.
    p.record("a", 11, ["findings", "stale-head"]);
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    // Once the PR is at the branch's head and still has the finding, one round.
    p.record("a", 11, ["findings"]);
    expect(finishOffer(p.ledger, p.config)).toMatchObject({ stream: { id: "a" }, round: 1 });
    admitFinish(p.ledger, p.config, "a", ME);
    // Its round done, the same head is never offered again.
    p.ledger.updateTask(A, { status: "done" });
    p.record("a", 11, ["findings"]);
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
  });
});

describe("(e) the finish action's scope can't be widened", () => {
  it("takes only the stream id: a description, branch or other stream passed in never reaches the task", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["changes"]);
    // The offer is for `a`: `b` is refused, and nothing is written.
    expect(() => admitFinish(p.ledger, p.config, "b", ME)).toThrow(/no finish action now/);
    expect(finishEvents(p.ledger)).toEqual([]);
    // Extra arguments, as an agent might try, change nothing.
    const widen = admitFinish as unknown as (...args: unknown[]) => ReturnType<typeof admitFinish>;
    const t = widen(p.ledger, p.config, "a", ME, { title: "Build the new exporter", branch: "orchid/new", stream: "new", plan: "x" }, "Build the new exporter");
    expect(t.title).toBe(finishTitle({ stream: p.ledger.getStream("a")!, pr: 11, head: head("a-head"), kinds: ["changes"], authorisedBy: "a-t", round: 1 }));
    expect(t).toMatchObject({ stream_id: "a", parent: "a-t", plan_path: null, depends_on: [] });
    expect(p.ledger.getStream("a")!.branch).toBe("orchid/a");
    expect(p.ledger.listStreams().map((s) => s.id).sort()).toEqual(["a", "b"]);
    expect(finishEvents(p.ledger)[0]!.payload).toMatchObject({ stream: "a", branch: "orchid/a", pr: 11 });
  });
});

describe("H2: a review that never clears can't admit finish tasks without end", () => {
  it(`admits at most ${ROUNDS_TO_TELL} rounds on one PR, and tells the owner once, at the last`, () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["ci-failed"]);
    for (let round = 1; round <= ROUNDS_TO_TELL; round++) {
      const h = head(`a-head-${round}`);
      p.record("a", 11, ["changes"], h);
      expect(finishOffer(p.ledger, p.config)).toMatchObject({ round, head: h });
      const t = admitFinish(p.ledger, p.config, "a", ME);
      p.ledger.updateTask(t.id, { status: "done" });
    }
    p.record("a", 11, ["changes"], head("a-head-4"));
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    expect(finishEvents(p.ledger)).toHaveLength(ROUNDS_TO_TELL);
    const told = p.ledger.eventsSince(0, FINISH_ROUNDS);
    expect(told.map((e) => e.payload)).toEqual([{ stream: "a", pr: 11, rounds: ROUNDS_TO_TELL, task: fid("a", head("a-head-3")) }]);
  });

  it("counts a change request as finishable only from a reviewer with write access (GitHub author_association)", async () => {
    const rows = [
      { user: { login: "owner" }, state: "CHANGES_REQUESTED", author_association: "OWNER" },
      { user: { login: "teammate" }, state: "CHANGES_REQUESTED", author_association: "COLLABORATOR" },
      { user: { login: "stranger" }, state: "CHANGES_REQUESTED", author_association: "NONE" },
      { user: { login: "contributor" }, state: "CHANGES_REQUESTED", author_association: "CONTRIBUTOR" },
      { user: null, state: "CHANGES_REQUESTED", author_association: "MEMBER" },
    ];
    const run: CliRunner = async () => JSON.stringify(rows);
    const gh = new GhPullRequests("me/app", run);
    // Every request still holds the merge; only write access makes it work.
    expect((await gh.changesRequested(7)).sort()).toEqual(["contributor", "owner", "someone", "stranger", "teammate"]);
    expect((await gh.trustedChangesRequested(7)).sort()).toEqual(["owner", "teammate"]);
  });

  it("the land pass records an outsider's request as changes-held, and a writer's as changes", async () => {
    const w = await world();
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.pulls.outsiders.add("stranger");
    w.pulls.reviews.set(100, ["stranger"]);
    await landReady(env);
    expect(headWaits(env.ledger, "parser")!.kinds).toContain("changes-held");
    expect(headWaits(env.ledger, "parser")!.kinds).not.toContain("changes");
    w.pulls.reviews.set(100, ["stranger", "alice"]);
    await landReady(env);
    expect(headWaits(env.ledger, "parser")!.kinds).toEqual(expect.arrayContaining(["changes", "changes-held"]));
  });
});

describe("M1: the owner's no is the owner's to turn into work", () => {
  it("records a no to merging high-risk work as changes-held, which no finish action takes", () => {
    const p = project();
    p.ledger.addTask({ id: "H1", title: "Rewrite the signer", risk: "high" });
    const pr = { number: 11, url: "https://forge.test/pr/11", headSha: "abc", base: "main" };
    const asked = ownerHold(p.ledger, DEFAULT_CONFIG, "a", pr, [p.ledger.getTask("H1")!]);
    p.ledger.answerQuestion(asked.question!, "No", OWNER);
    expect(ownerHold(p.ledger, DEFAULT_CONFIG, "a", pr, [p.ledger.getTask("H1")!])).toMatchObject({ kind: "changes-held" });
  });
});

describe("L2: Maintenance and critical work come first, checked inside the admission too", () => {
  it("offers nothing while a critical task waits to open, or in Maintenance", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["changes"]);
    p.ledger.addTask({ id: "C1", title: "Main is red", status: "ready", lane: "fix", severity: "critical" });
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    expect(() => admitFinish(p.ledger, p.config, "a", ME)).toThrow(/no finish action now/);
    p.ledger.updateTask("C1", { status: "dropped" });
    expect(finishOffer(p.ledger, p.config)).toBeDefined();
    enterIdle(p.ledger, ROADMAP_DONE);
    expect(finishOffer(p.ledger, p.config)).toBeUndefined();
    expect(() => admitFinish(p.ledger, p.config, "a", ME)).toThrow(/no finish action now/);
  });
});

describe("H1: ids Orchid makes are reserved, so nobody can block or pose as a generator", () => {
  async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  }
  const AGENT = { ORCHID_ROLE: "orchestrator" };

  function repo() {
    const r = tempRepo();
    writeFileSync(path.join(r, "orchid.config.json"), JSON.stringify({ maxStreams: 2, lanes: {} }));
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "config");
    mkdirSync(path.join(r, ".orchid"), { recursive: true });
    const ledger = testLedger(path.join(r, ".orchid", "orchid.db"));
    const h = helpers(ledger, { root: r, config: { ...DEFAULT_CONFIG, maxStreams: 2, lanes: {} } });
    h.finished("a", 11, ["changes"]);
    h.finished("b", 12, ["changes"]);
    ledger.close();
    return r;
  }

  it("refuses a finish task's id from an agent, so `orchid next` still admits; an agent's own task goes to the inbox (b)", async () => {
    const r = repo();
    const taken = await orchid(r, ["task", "add", A, "x"], AGENT);
    expect(taken.code).not.toBe(0);
    expect(taken.err).toMatch(/form of a finish task's/);
    // An agent's own idea for the stuck stream is not finishing work: it goes to the inbox, as before.
    expect((await orchid(r, ["task", "add", "X1", "Rewrite the exporter while fixing PR 11"], AGENT)).code).toBe(0);

    const next = await orchid(r, ["next"]);
    expect(next.code).toBe(0);
    expect(next.out).toContain(`Finish stream a: PR #11 is stuck and no fix round is under way, so Orchid added ${A} to it under a-t, its approved work`);
    expect((await orchid(r, ["next"])).out).toMatch(new RegExp(`^Continue stream a with ${A}`, "m"));

    await orchid(r, ["task", "add", "X2", "Also add CSV export", "--stream", "a"], AGENT);
    // An agent can't rewrite what the finish task says; it can still move its status.
    const rewrite = await orchid(r, ["task", "update", A, "--title", "Build the CSV exporter"], AGENT);
    expect(rewrite.code).not.toBe(0);
    expect(rewrite.err).toMatch(/only its status moves/);
    const l = testLedger(path.join(r, ".orchid", "orchid.db"));
    try {
      expect(l.getTask("X1")!.status).toBe("inbox");
      expect(l.getTask("X2")!.status).toBe("inbox");
      expect(l.getTask(A)!.title).toMatch(/^Finish PR #11 of a:/);
      expect(l.listTasks().filter((t) => t.id.includes("-finish-")).map((t) => t.id)).toEqual([A]);
    } finally {
      l.close();
    }
  });

  it("refuses an agent's task with a main-sync id even when no stream of that name exists, beside an ordinary id it may use (#638)", async () => {
    const r = repo();
    const taken = await orchid(r, ["task", "add", "docs-sync-0123456789ab", "x"], AGENT);
    expect(taken.code).not.toBe(0);
    expect(taken.err).toMatch(/form of a merge-main task's/);
    expect((await orchid(r, ["task", "add", "docs-sync-later", "x"], AGENT)).code).toBe(0);
  });

  it("refuses every generated form to the owner's task add and to a proposed task, and leaves ordinary ids alone", async () => {
    const r = repo();
    // Streams a and b exist: these are the exact shapes the generators make.
    for (const id of ["PRE-a-1", "REV-a-1", "a-sync-b", "a-sync-0123456789ab", "a-finish-0123456789ab", "a-finish-0123456789ab-2"]) {
      const res = await orchid(r, ["task", "add", id, "Mine"]);
      expect(res.code, id).not.toBe(0);
      expect(res.err, id).toMatch(/which Orchid makes itself/);
    }
    // Ordinary ids that only contain the words are the owner's to use.
    for (const id of ["cloud-sync-ui", "my-finish-line", "a-sync-later", "a-finish-up"]) {
      expect((await orchid(r, ["task", "add", id, "Mine"])).code, id).toBe(0);
    }
    const l = testLedger(path.join(r, ".orchid", "orchid.db"));
    try {
      expect(() => proposeTask(l, { task: "PRE-a-9", title: "Looks like a finding", goal: "G" }, "agent")).toThrow(/which Orchid makes itself/);
      expect(reservedIdReason(l, "parser-2")).toBeUndefined();
      // A sync id needs both halves to be streams; with a stream `cloud` and `ui`, it is the generator's.
      expect(reservedIdReason(l, "cloud-sync-ui")).toBeUndefined();
      l.addStream({ id: "cloud", lane: "feature" });
      l.addStream({ id: "ui", lane: "feature" });
      expect(reservedIdReason(l, "cloud-sync-ui")).toMatch(/merge-main task's/);
      // A main-sync id is reserved before its stream exists: a stream named later would make it one (#638).
      expect(reservedIdReason(l, "docs-sync-0123456789ab")).toMatch(/merge-main task's/);
      expect(reservedIdReason(l, "docs-sync-0123456789")).toBeUndefined();
    } finally {
      l.close();
    }
  });

  it("picks a free id inside the write even if one of its form exists already", () => {
    const p = project();
    p.finished("a", 11, ["changes"]);
    p.finished("b", 12, ["changes"]);
    // As from before ids were reserved.
    p.ledger.addTask({ id: A, title: "Squatter", status: "inbox", lane: "feature" });
    expect(admitFinish(p.ledger, p.config, "a", ME).id).toBe(`${A}-2`);
  });
});

describe("guard: admitFinish is the one admission path, reached only from `orchid next`; reserved ids are checked where ids come in", () => {
  const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []));
  const using = (re: RegExp) =>
    files(SRC)
      .filter((f) => re.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
  const text = (f: string) => readFileSync(path.join(SRC, f), "utf8");

  it("calls admitFinish only in `orchid next`'s finish case, with the stream that nextWork named", () => {
    expect(using(/\badmitFinish\(/)).toEqual(["cli/app.ts", "streams/finish.ts"]);
    expect([...text("cli/app.ts").matchAll(/\badmitFinish\((.*?)\);/g)].map((m) => m[1])).toEqual(["p.ledger, config, next.stream.id, who().id"]);
    expect(text("cli/app.ts")).toMatch(/case "finish": \{[^}]*admitFinish\(p\.ledger, config, next\.stream\.id, who\(\)\.id\)/);
    // The admission event is written only by admitFinish, and the task only there.
    expect(using(/logEvent\(FINISH_ADMITTED|"stream\.finish_admitted"/)).toEqual(["streams/finish.ts"]);
    expect(using(/-finish-/)).toEqual(["ledger/task-ids.ts", "streams/finish.ts"]);
    // admitFinish takes the stream's id and who asked, nothing that could describe work.
    expect(text("streams/finish.ts")).toMatch(/export function admitFinish\(ledger: Ledger, config: OrchidConfig, stream: string, actor: string\): Task \{/);
  });

  it("checks reserved ids wherever a task id comes from outside: filing, proposing and updating", () => {
    expect(using(/\breservedIdReason\(/)).toEqual(["cli/app.ts", "direction/admit.ts", "direction/plan-pieces.ts", "ledger/task-ids.ts"]);
    // Every addTask caller is known: new ones must say where their id comes from.
    expect(using(/\.addTask\(/)).toEqual(["direction/admit.ts", "direction/plan-pieces.ts", "direction/record.ts", "github/issues.ts", "skills/manage.ts", "streams/finish.ts", "streams/merge.ts", "streams/revert.ts"]);
  });
});
