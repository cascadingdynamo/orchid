import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { recordBug } from "../../src/bugs/bugs.js";
import { DEFAULT_CONFIG, loadConfig } from "../../src/config.js";
import { fileTask } from "../../src/direction/admit.js";
import { getGoal, listGoals, NEXT_RELEASE } from "../../src/direction/goals.js";
import { foundBy, precision, precisionBadge, servesOf } from "../../src/direction/record.js";
import { whyLine } from "../../src/direction/serves.js";
import { isForgeRun, markForgeRun } from "../../src/direction/evidence.js";
import { taskKind } from "../../src/ledger/spec.js";
import type { CiSource } from "../../src/github/ci.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { buildBoard } from "../../src/streams/board.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { Supervisor } from "../../src/supervisor/supervisor.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";
import { recordLanding } from "../../src/streams/work-state.js";
import { afterRevertLanded, revertKey } from "../../src/streams/landed.js";
import { testSupervisor } from "../test-supervisor.js";

const OWNER = "owner-1";
const AGENT = { ORCHID_ROLE: "orchestrator" };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function repoWithRoadmap() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## M3\n\n### Parser\n\nParse it.\n\n## M4\n\n### Export\n\nExport it.\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "roadmap");
  return repo;
}

const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));

describe("release goals (#85)", () => {
  it("only the owner sets a goal; an agent's attempt becomes a question whose button sets it as the owner", async () => {
    const repo = repoWithRoadmap();
    const asked = await orchid(repo, ["goal", "set", "M3", "--text", "parser ships"], AGENT);
    expect(asked.out).toMatch(/Only the owner sets release goals\. Asked them \(question #\d+\)/);
    let l = ledgerOf(repo);
    expect(listGoals(l)).toEqual([]);
    const q = l.listQuestions("open")[0]!;
    expect(q).toMatchObject({ kind: "action", action: ["goal", "set", "M3", "--text", "parser ships"], subject: "goal:m3" });
    expect(q).toMatchObject({ recommended: "Run" });
    expect(q.recommend_why).toBeTruthy();
    l.close();
    expect((await orchid(repo, ["goal", "drop", "M3"], AGENT)).code).not.toBe(0);

    // The owner's button runs the command as the owner.
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const bot = new ControlBot(client, {
      ownerId: OWNER,
      project,
      notifier: new MemoryNotifier(),
      pollMs: 0,
      runOwnerCommand: async (argv) => {
        const r = await orchid(repo, argv);
        return { code: r.code, output: r.out + r.err };
      },
    });
    await bot.start();
    await bot.sync();
    const card = client.inChannel("inbox").find((m) => m.content.includes(`Question #${q.id}`))!;
    expect(card.buttons!.map((b) => b.label)).toContain("⭐ Set goal M3");
    await client.press(card.id, `q:${q.id}:run`, OWNER);
    expect(getGoal(project.ledger, "m3")).toMatchObject({ name: "M3", text: "parser ships", set_by: "owner" });
    expect(project.ledger.listEvents({ kind: "goal.set" }).at(-1)).toMatchObject({ actor: "owner" });
    await bot.stop();
    project.close();
  });
});

describe("every task names what it serves", () => {
  it("starts an agent's roadmap work only when its phase is the owner's goal", async () => {
    const repo = repoWithRoadmap();
    await orchid(repo, ["goal", "set", "M3"]);
    const r1 = await orchid(repo, ["task", "add", "P1", "Parser", "--ref", "Parser"], AGENT);
    const r2 = await orchid(repo, ["task", "add", "E1", "Export", "--ref", "Export"], AGENT);
    expect(r2.err).toMatch(/E1 waits in Next release until the owner promotes it\. "M4" is not a release goal/);
    const l = ledgerOf(repo);
    expect(l.getTask("P1")).toMatchObject({ status: "planned", milestone: "M3" });
    expect(servesOf(l, "P1")).toEqual({ kind: "goal", ref: "M3" });
    expect(l.getTask("E1")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(r1.err).not.toMatch(/Next release/);
    l.close();
  });

  it("parks agent work that serves nothing, and every follow-up, under Next release; the owner's own task is their request", async () => {
    const repo = repoWithRoadmap();
    await orchid(repo, ["goal", "set", "M3"]);
    expect((await orchid(repo, ["task", "add", "H1", "Harden the config loader", "--status", "ready"], AGENT)).err).toMatch(/do not choose a new task's status/);
    await orchid(repo, ["task", "add", "H1", "Harden the config loader"], AGENT);
    await orchid(repo, ["task", "add", "F1", "Follow-up polish", "--serves", "goal:M3"], { ...AGENT, ORCHID_TASK_ID: "P1" });
    await orchid(repo, ["task", "add", "O1", "Owner's idea"]);
    const l = ledgerOf(repo);
    expect(l.getTask("H1")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(l.getTask("F1")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE, parent: "P1" });
    expect(l.getTask("O1")!.status).toBe("ready");
    expect(servesOf(l, "O1")).toEqual({ kind: "request", ref: "added by the owner" });
    expect([foundBy(l, "H1"), foundBy(l, "O1")]).toEqual(["orchid", "owner"]);
    l.close();
    // Promoting it makes it the owner's request.
    await orchid(repo, ["task", "promote", "H1"]);
    const l2 = ledgerOf(repo);
    expect(servesOf(l2, "H1")).toEqual({ kind: "request", ref: "promoted by the owner (cli)" });
    l2.close();
  });

  /** A finished run with its exit code, as `orchid run` records it: by default the configured `npm test`, on a clean tree. */
  const failedRun = (l: Ledger, input: { task_id?: string; stream_id?: string; exit?: number; command?: string; kind?: string; clean?: boolean; sha?: string; log?: boolean }) => {
    const r = l.startRun({ task_id: input.task_id, stream_id: input.stream_id, kind: input.kind ?? "test", command: input.command ?? "npm test", cwd: ".", commit_sha: input.sha ?? "1a2b3c4d5e6f", clean: input.clean ?? true, ...(input.log === false ? {} : { log_path: "/tmp/run.log" }) });
    return l.finishRun(r.id, input.exit ?? 1, 10).id;
  };

  /** Stream `id` on branch orchid/<id>, with one commit of its own made off main; returns that commit. */
  const streamWithCommit = async (repo: string, id: string, file = `${id}.txt`) => {
    git(repo, "checkout", "-q", "-b", `orchid/${id}`);
    writeFileSync(path.join(repo, file), `${id}\n`);
    git(repo, "add", file);
    git(repo, "commit", "-q", "-m", id);
    const sha = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    expect((await orchid(repo, ["stream", "open", id, "--branch", `orchid/${id}`])).code).toBe(0);
    return sha;
  };
  /** A forge whose checks on any commit came back with `conclusion`, as GitHub reports them (head_sha included). */
  const forge = (conclusion: string, reports?: string): CiSource => ({ checkRuns: async (sha) => [{ name: "test", status: "completed", conclusion, sha: reports ?? sha }] });
  /** `orchid ci sync` against `source`; returns the ci run it recorded, if any. */
  const ciSync = async (repo: string, argv: string[], env: NodeJS.ProcessEnv, source: CiSource = forge("failure")) => {
    const newest = () => {
      const l = ledgerOf(repo);
      const r = l.listRuns({ limit: 100_000 }).at(-1);
      l.close();
      return r;
    };
    const before = newest()?.id ?? 0;
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["ci", "sync", ...argv], { cwd: repo, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t), ci: source });
    const last = newest();
    const run = last && last.id > before && last.kind === "ci" ? last : undefined;
    return { code, out: out.join("\n"), err: err.join("\n"), run };
  };
  const ciFailed = (sha: string, id: number) => `CI failed on ${sha.slice(0, 7)} (run #${id})`;

  /** A repo with goal M3, roadmap task P1 working in stream s1 (one commit of its own), and the agent on P1. */
  const parentInStream = async () => {
    const repo = repoWithRoadmap();
    await orchid(repo, ["goal", "set", "M3"]);
    await orchid(repo, ["task", "add", "P1", "Parser", "--ref", "Parser"], AGENT);
    const sha = await streamWithCommit(repo, "s1");
    const l = ledgerOf(repo);
    l.updateTask("P1", { stream_id: "s1" });
    l.close();
    return { repo, sha, on: { ...AGENT, ORCHID_TASK_ID: "P1" } };
  };

  it("admits a follow-up to planned work only with proof of a failure in its parent's own work, for the accepted goal the parent serves (#286 D2)", async () => {
    const { repo, sha, on } = await parentInStream();
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    const fixed = await orchid(repo, ["task", "add", "F1", "Parser rejects empty input", "--serves", `bug:run:${red.id}`], on);
    expect(fixed.err).toContain(`F1 is planned work for the goal "M3": it fixes a failure in P1's work (${ciFailed(sha, red.id)}). The owner gets a notice and can drop it.`);
    // --lane fix is the agent's own word, and the task is not a fix by what it is: refused (#315).
    const chosen = await orchid(repo, ["task", "add", "F2", "Parser edge cases", "--serves", "goal:M3", "--lane", "fix"], on);
    expect(chosen.err).toMatch(/takes its lane from what it is/);
    // Without proof it waits for Promote, whatever goal it cites.
    await orchid(repo, ["task", "add", "F2", "Parser edge cases", "--serves", "goal:M3"], on);
    // Proof, but not a plain fix: a spike still waits.
    await orchid(repo, ["task", "add", "F4", "Try a faster parser", "--serves", `bug:run:${red.id}`, "--kind", "spike"], on);
    const l = ledgerOf(repo);
    expect(l.getTask("F1")).toMatchObject({ status: "planned", milestone: "M3", parent: "P1" });
    expect(servesOf(l, "F1")).toMatchObject({ kind: "bug", ref: `run:${red.id}` });
    expect(existsSync(path.join(repo, ".orchid", "plans", "F1.md"))).toBe(true);
    expect(l.listEvents({ kind: "task.admitted" }).map((e) => e.payload)).toEqual([{ task: "F1", goal: "M3", parent: "P1", evidence: ciFailed(sha, red.id), runs: [red.id] }]);
    for (const id of ["F2", "F4"]) expect(l.getTask(id)).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    l.close();
  });

  it("admits no run from the agent's own shell, configured or not; only CI Orchid read from the forge (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    // A high cap: this test files many refused follow-ups first, and the cap's open review would hold C1 too.
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ release: { checks: ["npm run lint"] }, followUpCap: 100 }));
    const l0 = ledgerOf(repo);
    const local = {
      // The reviewer's probes: a command the agent chose; the configured checks, which its shell can
      // make fail (an environment variable, an ignored file, an old checkout); a hang-up's 129.
      chosen: failedRun(l0, { task_id: "P1", stream_id: "s1", command: "false", sha }),
      configured: failedRun(l0, { task_id: "P1", stream_id: "s1", sha }),
      lint: failedRun(l0, { task_id: "P1", stream_id: "s1", kind: "lint", command: "npm run lint", sha }),
      hungUp: failedRun(l0, { task_id: "P1", stream_id: "s1", exit: 129, sha }),
      // Shaped like a forge run, but recorded without Orchid reading the forge.
      ciShaped: failedRun(l0, { task_id: "P1", stream_id: "s1", kind: "ci", command: `github checks on ${sha.slice(0, 10)}`, log: false, sha }),
      // orchid check: Orchid's code, but over files the agent wrote.
      check: failedRun(l0, { task_id: "P1", stream_id: "s1", kind: "check", command: "orchid check", log: false, sha }),
    };
    l0.close();
    for (const [name, id] of Object.entries(local)) {
      const r = await orchid(repo, ["task", "add", `L-${name}`, "Add a brand new plugin marketplace", "--serves", `bug:run:${id}`], on);
      expect(r.err, name).toMatch(/waits in Next release until the owner promotes it/);
    }
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    await orchid(repo, ["task", "add", "C1", "Fix the red CI", "--serves", `bug:run:${red.id}`], on);
    const l = ledgerOf(repo);
    for (const name of Object.keys(local)) expect(l.getTask(`L-${name}`), name).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(l.getTask("C1")).toMatchObject({ status: "planned", milestone: "M3" });
    l.close();
  });

  it("admits forge CI only on the parent stream's own commits: not main's, another stream's, or recorded under another stream (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    const other = await streamWithCommit(repo, "s2");
    const mainSha = git(repo, "rev-parse", "main");
    // `ci sync --sha <any red sha>`: an old commit already on main, and a commit only in another stream.
    const onMain = (await ciSync(repo, ["--stream", "s1", "--sha", mainSha], on)).run!;
    const elsewhere = (await ciSync(repo, ["--stream", "s1", "--sha", other], on)).run!;
    // A red run that later passed on the same commit is flaky.
    const flakyRed = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    // Synced again under stream s2, the parent's own red commit is the same record, s1's (#317).
    expect((await ciSync(repo, ["--stream", "s2", "--sha", sha], AGENT)).run).toBeUndefined();
    await ciSync(repo, ["--stream", "s1", "--sha", sha], on, forge("success"));
    // A forge run of the parent's commit recorded under stream s2 (an older ledger): not the parent's stream.
    const l0 = ledgerOf(repo);
    const underS2 = l0.startRun({ stream_id: "s2", kind: "ci", command: "github checks on other", cwd: repo, commit_sha: sha, clean: true });
    markForgeRun(l0, underS2, sha);
    l0.finishRun(underS2.id, 1, 0);
    l0.close();
    for (const [id, run] of [["G1", onMain], ["G2", elsewhere], ["G3", underS2], ["G4", flakyRed]] as const) {
      await orchid(repo, ["task", "add", id, "Fix it", "--serves", `bug:run:${run.id}`], on);
    }
    const l = ledgerOf(repo);
    for (const id of ["G1", "G2", "G3", "G4"]) expect(l.getTask(id), id).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    l.close();
  });

  it("ci sync asks the forge about a full commit it resolved, records the forge's commit, and records nothing when the forge reports another (#317)", async () => {
    const { repo, sha, on } = await parentInStream();
    const short = await ciSync(repo, ["--stream", "s1", "--sha", "refs/heads/orchid/s1"], on);
    expect(short.run).toMatchObject({ commit_sha: sha, stream_id: "s1", task_id: "P1", clean: 1, exit_code: 1 });
    const l = ledgerOf(repo);
    const before = l.listRuns({ limit: 100 }).length;
    l.close();
    const lied = await ciSync(repo, ["--stream", "s1", "--sha", git(repo, "rev-parse", "main")], on, forge("failure", "f".repeat(40)));
    expect(lied.code).not.toBe(0);
    expect(lied.err).toMatch(/The forge reported checks on ffffffffff, not .*; nothing recorded/);
    const unknown = await ciSync(repo, ["--stream", "s1", "--sha", "abc123"], on);
    expect(unknown.err).toMatch(/"abc123" is not a commit Orchid can find here; give the full commit id/);
    const l2 = ledgerOf(repo);
    expect(l2.listRuns({ limit: 100 }).length).toBe(before);
    l2.close();
  });

  it("admits a bug class only through a hit from a run that proves the failure (#286 D2)", async () => {
    const { repo, sha, on } = await parentInStream();
    // A high cap: three refused follow-ups come first, and the cap's open review would hold B3 too.
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ followUpCap: 100 }));
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    const l0 = ledgerOf(repo);
    const config = { ...DEFAULT_CONFIG };
    const hit = (run: number | undefined, text: string, extra: { source?: string } = {}) =>
      recordBug(l0, config, { text: `Error: ${text}\n    at parse (src/parse.ts:1:1)`, kind: "test", source: extra.source ?? "orchid-run", task_id: "P1", run_id: run, report: !run }) as { bug: { id: number } };
    const adHoc = hit(failedRun(l0, { task_id: "P1", stream_id: "s1", command: "node -e 'throw 1'", sha }), "ad hoc");
    const configured = hit(failedRun(l0, { task_id: "P1", stream_id: "s1", sha }), "configured npm test");
    const reported = hit(undefined, "owner saw it", { source: "cli" });
    const real = hit(red.id, "real failure");
    l0.close();
    await orchid(repo, ["task", "add", "B1", "Fix ad hoc", "--serves", `bug:bug#${adHoc.bug.id}`], on);
    await orchid(repo, ["task", "add", "B2", "Fix reported", "--serves", `bug:bug#${reported.bug.id}`], on);
    await orchid(repo, ["task", "add", "B4", "Fix configured", "--serves", `bug:bug#${configured.bug.id}`], on);
    const ok = await orchid(repo, ["task", "add", "B3", "Fix real", "--serves", `bug:bug#${real.bug.id}`], on);
    const l = ledgerOf(repo);
    expect(l.getTask("B3")).toMatchObject({ status: "planned", milestone: "M3" });
    expect(ok.err).toContain(`(bug #${real.bug.id}, 1 hit: ${ciFailed(sha, red.id)})`);
    for (const id of ["B1", "B2", "B4"]) expect(l.getTask(id), id).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    l.close();
  });

  it("admits proof from the parent's stream, but not for a parent outside an accepted goal or done in a stream that has landed (#286 D2)", async () => {
    const { repo, sha, on } = await parentInStream();
    await orchid(repo, ["task", "add", "P2", "Lexer", "--ref", "Parser"], AGENT);
    await orchid(repo, ["task", "add", "P3", "Tidy", "--serves", "bug:looks wrong", "--repro", "x", "--observed", "y"], AGENT);
    const s2 = await streamWithCommit(repo, "s2");
    const s3 = await streamWithCommit(repo, "s3");
    const l0 = ledgerOf(repo);
    l0.updateTask("P1", { status: "done" });
    l0.updateTask("P2", { stream_id: "s2", status: "done" });
    l0.updateStream("s2", { status: "merged" });
    l0.updateTask("P3", { stream_id: "s3" });
    l0.close();
    const r1 = (await ciSync(repo, ["--stream", "s1", "--sha", sha], AGENT)).run!;
    const r2 = (await ciSync(repo, ["--stream", "s2", "--sha", s2], AGENT)).run!;
    const r3 = (await ciSync(repo, ["--stream", "s3", "--sha", s3], AGENT)).run!;
    // P1 is done, but its stream has not landed: the fix finishes that stream's approved work.
    await orchid(repo, ["task", "add", "F1", "Stream test fails", "--serves", `bug:run:${r1.id}`], on);
    // P2's stream has merged: a fix now is new work, so it waits.
    await orchid(repo, ["task", "add", "F2", "Lexer bug", "--serves", `bug:run:${r2.id}`], { ...AGENT, ORCHID_TASK_ID: "P2" });
    // P3 serves no accepted goal: nothing to admit it under.
    await orchid(repo, ["task", "add", "F3", "Tidy bug", "--serves", `bug:run:${r3.id}`], { ...AGENT, ORCHID_TASK_ID: "P3" });
    const l = ledgerOf(repo);
    expect(l.getTask("F1")).toMatchObject({ status: "planned", milestone: "M3" });
    for (const id of ["F2", "F3"]) expect(l.getTask(id)).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    l.close();
  });

  it("admits at most one follow-up per proving run; the rest wait in the inbox naming the run (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    // The reviewer's probe: one red run filed four unrelated tasks, all admitted.
    const first = await orchid(repo, ["task", "add", "X1", "Fix the red CI", "--serves", `bug:run:${red.id}`], on);
    expect(first.err).toContain("X1 is planned work");
    const second = await orchid(repo, ["task", "add", "X2", "Rewrite the auth layer", "--serves", `bug:run:${red.id}`], on);
    expect(second.err).toContain(`X2 waits in Next release until the owner promotes it.`);
    expect(second.err).toContain(`the failure on ${sha.slice(0, 10)} already admitted X1`);
    // A bug class whose proving hit is that same run is the same evidence.
    const l0 = ledgerOf(repo);
    const hit = recordBug(l0, { ...DEFAULT_CONFIG }, { text: "Error: boom\n    at parse (src/parse.ts:1:1)", kind: "test", source: "orchid-run", task_id: "P1", run_id: red.id, report: false }) as { bug: { id: number } };
    l0.close();
    const third = await orchid(repo, ["task", "add", "X3", "Add telemetry", "--serves", `bug:bug#${hit.bug.id}`], on);
    expect(third.err).toContain(`the failure on ${sha.slice(0, 10)} already admitted X1`);
    const l = ledgerOf(repo);
    expect(l.getTask("X1")).toMatchObject({ status: "planned", milestone: "M3" });
    for (const id of ["X2", "X3"]) expect(l.getTask(id), id).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(l.listEvents({ kind: "task.admitted" }).map((e) => e.payload.task)).toEqual(["X1"]);
    l.close();
  });

  it("counts one red commit of a stream as one piece of evidence, whatever task or run recorded it (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    await orchid(repo, ["task", "add", "P2", "Lexer", "--ref", "Parser"], AGENT);
    const l0 = ledgerOf(repo);
    l0.updateTask("P2", { stream_id: "s1" });
    l0.close();
    // The reviewer's probe: the same red commit synced with no task, as P1 and as P2.
    const a = (await ciSync(repo, ["--stream", "s1", "--sha", sha], AGENT)).run!;
    expect((await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run).toBeUndefined();
    expect((await ciSync(repo, ["--stream", "s1", "--sha", sha], { ...AGENT, ORCHID_TASK_ID: "P2" })).run).toBeUndefined();
    // A second forge run on that commit (an older ledger, or two syncs at once) is still the same evidence.
    const l1 = ledgerOf(repo);
    const twin = l1.startRun({ task_id: "P2", stream_id: "s1", kind: "ci", command: `github checks on ${sha.slice(0, 10)}`, cwd: repo, commit_sha: sha, clean: true });
    markForgeRun(l1, twin, sha);
    l1.finishRun(twin.id, 1, 0);
    expect(l1.listRuns({ limit: 100 }).filter((r) => r.kind === "ci" && isForgeRun(l1, r)).map((r) => r.id)).toEqual([a.id, twin.id]);
    l1.close();
    const first = await orchid(repo, ["task", "add", "X1", "Fix the red CI", "--serves", `bug:run:${a.id}`], on);
    expect(first.err).toContain("X1 is planned work");
    const second = await orchid(repo, ["task", "add", "X2", "Unrelated feature", "--serves", `bug:run:${twin.id}`], { ...AGENT, ORCHID_TASK_ID: "P2" });
    expect(second.err).toContain(`the failure on ${sha.slice(0, 10)} already admitted X1`);
    const l = ledgerOf(repo);
    expect(l.getTask("X2")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(l.listEvents({ kind: "task.admitted" }).map((e) => e.payload.task)).toEqual(["X1"]);
    l.close();
  });

  it("admits all or nothing: a failure part-way through leaves no claim, task, serves or event behind (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    const l = ledgerOf(repo);
    const input = { task: { id: "A1", title: "Fix the red CI", status: "inbox" as const, parent: "P1" }, by: { agent: true, id: "P1" }, serves: `bug:run:${red.id}`, ctx: { root: repo, config: loadConfig(repo) } };
    // The last step of an admission, its event, fails: everything before it must go too.
    const log = l.logEvent.bind(l);
    const spy = vi.spyOn(l, "logEvent").mockImplementation((kind, payload, actor) => {
      if (kind === "task.admitted") throw new Error("crash before the event");
      return log(kind, payload, actor);
    });
    expect(() => fileTask(l, input)).toThrow("crash before the event");
    spy.mockRestore();
    expect(l.getTask("A1")).toBeUndefined();
    expect(servesOf(l, "A1")).toBeUndefined();
    expect(l.db.prepare("SELECT key FROM kv WHERE key LIKE 'admission.%'").all()).toEqual([]);
    // ...so the same evidence still admits, once.
    expect(fileTask(l, input)).toMatchObject({ task: { id: "A1", status: "planned" } });
    expect(l.listEvents({ kind: "task.admitted" }).map((e) => e.payload.task)).toEqual(["A1"]);
    l.close();
  });

  it("admits a follow-up only into its parent's stream (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    await streamWithCommit(repo, "s2");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ followUpCap: 100 }));
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    const away = await orchid(repo, ["task", "add", "S2", "Fix it over there", "--stream", "s2", "--serves", `bug:run:${red.id}`], on);
    expect(away.err).toContain("Not admitted: it is filed in stream s2, not P1's stream s1.");
    // With no stream named, it goes where the failure is.
    const here = await orchid(repo, ["task", "add", "S1", "Fix it", "--serves", `bug:run:${red.id}`], on);
    expect(here.err).toContain("S1 is planned work");
    let l = ledgerOf(repo);
    expect(l.getTask("S2")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE, stream_id: "s2" });
    expect(l.getTask("S1")).toMatchObject({ status: "planned", stream_id: "s1" });
    l.close();
    // Its stream is frozen with the rest: an agent cannot open a stream around it.
    const moved = await orchid(repo, ["stream", "open", "s9", "--task", "S1"], on);
    expect(moved.code).not.toBe(0);
    expect(moved.err).toMatch(/Refused: S1's stream is fixed, since it was admitted to planned work/);
    l = ledgerOf(repo);
    expect(l.getStream("s9")).toBeUndefined();
    expect(l.getTask("S1")).toMatchObject({ stream_id: "s1" });
    l.close();
  });

  it("claims a red commit once, whatever stream label it is synced under: relabelling the stream does not split it (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ followUpCap: 100 }));
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    expect((await orchid(repo, ["task", "add", "X1", "Fix the red CI", "--serves", `bug:run:${red.id}`], on)).err).toContain("X1 is planned work");
    // The reviewer's repro: a second stream on the same branch, with P1 (not admitted) moved into it.
    const twin = await orchid(repo, ["stream", "open", "s1b", "--branch", "orchid/s1", "--task", "P1"], on);
    expect(twin.code).not.toBe(0);
    expect(twin.err).toContain("Branch orchid/s1 is stream s1's; one branch belongs to one stream.");
    let l = ledgerOf(repo);
    expect(l.getStream("s1b")).toBeUndefined();
    expect(l.getTask("P1")).toMatchObject({ stream_id: "s1" });
    l.close();
    // A second stream on another branch that holds the same commit: the red commit is still one record.
    git(repo, "branch", "orchid/s1b", "orchid/s1");
    expect((await orchid(repo, ["stream", "open", "s1b", "--branch", "orchid/s1b", "--task", "P1"], on)).code).toBe(0);
    const again = await ciSync(repo, ["--stream", "s1b", "--sha", sha], on);
    expect(again.run).toBeUndefined();
    expect(again.err).toContain(`already recorded as run #${red.id} in stream s1`);
    // The hint names the stream that holds it, and the owner's way to count it for s1b.
    expect(again.err).toContain(`This commit's failure is recorded under stream s1's run #${red.id}, not stream s1b's; only the owner can count it for stream s1b, by promoting the task (orchid task promote <task>)`);
    // Even a forge run recorded under the new label (an older ledger) is the same claim: X1 has it.
    l = ledgerOf(repo);
    const relabelled = l.startRun({ task_id: "P1", stream_id: "s1b", kind: "ci", command: `github checks on ${sha.slice(0, 10)}`, cwd: repo, commit_sha: sha, clean: true });
    markForgeRun(l, relabelled, sha);
    l.finishRun(relabelled.id, 1, 0);
    l.close();
    const second = await orchid(repo, ["task", "add", "X2", "Unrelated feature", "--serves", `bug:run:${relabelled.id}`], on);
    expect(second.err).toContain(`Not admitted: the failure on ${sha.slice(0, 10)} already admitted X1`);
    // ...and the old run, from s1, is not P1's stream's any more.
    const third = await orchid(repo, ["task", "add", "X3", "Another", "--serves", `bug:run:${red.id}`], on);
    expect(third.err).toContain(`this commit's failure is recorded under stream s1's run #${red.id}, not stream s1b's; only the owner can count it for stream s1b`);
    l = ledgerOf(repo);
    for (const id of ["X2", "X3"]) expect(l.getTask(id), id).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(l.listEvents({ kind: "task.admitted" }).map((e) => e.payload.task)).toEqual(["X1"]);
    l.close();
  });

  it("lets an admitted task reopened by a revert start a new stream: next offers it, stream open takes it, and it is fixed there again (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    expect((await orchid(repo, ["task", "add", "X1", "Fix the red CI", "--serves", `bug:run:${red.id}`], on)).err).toContain("X1 is planned work");
    // s1 lands with X1 done, then a revert of it lands: Orchid plans X1 again, out of s1.
    let l = ledgerOf(repo);
    for (const id of ["P1", "X1"]) l.updateTask(id, { status: "done" });
    l.updateStream("s1", { status: "merged" });
    l.addStream({ id: "r1", branch: "orchid/revert-s1" });
    l.setSetting(revertKey("r1"), JSON.stringify({ of: "s1", pr: 7, url: "https://example.test/pr/7" }));
    expect(afterRevertLanded(l, "r1").sort()).toEqual(["P1", "X1"]);
    expect(l.getTask("X1")).toMatchObject({ status: "planned", stream_id: null });
    // Planned again and ready (its plan was approved before); P1 waits, so X1 is next.
    l.updateTask("X1", { status: "ready" });
    l.updateTask("P1", { status: "inbox" });
    l.updateStream("r1", { status: "merged" });
    l.close();
    const next = await orchid(repo, ["next"], AGENT);
    expect(next.out).toMatch(/Open a \w+ stream for X1/);
    const opened = await orchid(repo, ["stream", "open", "s3", "--branch", "orchid/s3", "--task", "X1"], AGENT);
    expect(opened.err).toBe("");
    expect(opened.code).toBe(0);
    l = ledgerOf(repo);
    expect(l.getTask("X1")).toMatchObject({ stream_id: "s3" });
    l.close();
    // next moves on: X1 is s3's work now, not a stream to open again.
    expect((await orchid(repo, ["next"], AGENT)).out).toMatch(/Continue stream s3 with X1/);
    // And in its new stream it is fixed again: moving it is the owner's.
    const moved = await orchid(repo, ["stream", "open", "s4", "--task", "X1"], AGENT);
    expect(moved.err).toMatch(/Refused: X1's stream is fixed, since it was admitted to planned work/);
    l = ledgerOf(repo);
    expect(l.getStream("s4")).toBeUndefined();
    expect(l.getTask("X1")).toMatchObject({ stream_id: "s3" });
    l.close();
  });

  it("admits nothing while the owner's follow-up review of the parent is open; the cap still asks (#286 D2)", async () => {
    const { repo, sha, on } = await parentInStream();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ followUpCap: 1 }));
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    // A second red commit of the stream's own, so the second follow-up has proof of its own.
    git(repo, "checkout", "-q", "orchid/s1");
    writeFileSync(path.join(repo, "s1b.txt"), "b\n");
    git(repo, "add", "s1b.txt");
    git(repo, "commit", "-q", "-m", "s1b");
    const sha2 = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    const red2 = (await ciSync(repo, ["--stream", "s1", "--sha", sha2], on)).run!;
    const first = await orchid(repo, ["task", "add", "Y1", "Fix the red CI", "--serves", `bug:run:${red.id}`], on);
    expect(first.err).toMatch(/P1 reached its follow-up cap \(1\); it is paused and the owner is asked \(question #(\d+)\)/);
    const q = /question #(\d+)/.exec(first.err)![1];
    const second = await orchid(repo, ["task", "add", "Y2", "Fix the other red CI", "--serves", `bug:run:${red2.id}`], on);
    expect(second.err).toContain(`the owner is reviewing P1's follow-ups (question #${q})`);
    const l = ledgerOf(repo);
    expect(l.getTask("Y1")).toMatchObject({ status: "planned" });
    expect(l.getTask("Y2")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(l.listEvents({ kind: "task.admitted" }).map((e) => e.payload.task)).toEqual(["Y1"]);
    l.close();
  });

  it("decides a follow-up's kind before admission: a roadmap foundation is not admitted as plain work (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n## M3\n\n### Parser\n\nParse it.\n\n### Foundation: Store\n\nStore it.\n");
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    const r = await orchid(repo, ["task", "add", "FD", "New storage layer", "--ref", "Foundation: Store", "--serves", `bug:run:${red.id}`], on);
    expect(r.err).not.toContain("is planned work");
    const l = ledgerOf(repo);
    expect(l.getTask("FD")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    expect(taskKind(l, "FD")).toBe("foundation");
    expect(l.listEvents({ kind: "task.admitted" })).toEqual([]);
    l.close();
  });

  it("freezes what admission read about a task: an agent cannot change its kind, milestone or roadmap section; the owner can (#286 D2, #317)", async () => {
    const { repo, sha, on } = await parentInStream();
    const red = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!;
    await orchid(repo, ["task", "add", "K1", "Fix", "--serves", `bug:run:${red.id}`], on);
    for (const argv of [["task", "kind", "K1", "feature"], ["task", "kind", "K1", "spike"], ["task", "update", "K1", "--milestone", "M4"], ["task", "update", "K1", "--ref", "Export"]]) {
      const r = await orchid(repo, argv, on);
      expect(r.code, argv.join(" ")).not.toBe(0);
      expect(r.err, argv.join(" ")).toMatch(/admitted to planned work/);
    }
    let l = ledgerOf(repo);
    expect(taskKind(l, "K1")).toBe("normal");
    expect(l.getTask("K1")).toMatchObject({ milestone: "M3", roadmap_ref: null });
    l.close();
    expect((await orchid(repo, ["task", "kind", "K1", "feature"])).code).toBe(0);
    expect((await orchid(repo, ["task", "update", "K1", "--milestone", "M4"])).code).toBe(0);
    l = ledgerOf(repo);
    expect(taskKind(l, "K1")).toBe("feature");
    expect(l.getTask("K1")).toMatchObject({ milestone: "M4" });
    l.close();
  });

  it("ci sync marks no run as forge CI when the forge reports no commit for its checks (#317)", async () => {
    const { repo, sha, on } = await parentInStream();
    // GitLab and Gitea statuses name no commit: the run is kept as CI, but it is never evidence.
    const noSha: CiSource = { checkRuns: async () => [{ name: "test", status: "completed", conclusion: "failure" }] };
    const r = await ciSync(repo, ["--stream", "s1", "--sha", sha], on, noSha);
    expect(r.err).toContain("The forge named no commit for its checks, so this run is not evidence of a failure.");
    expect(r.run).toMatchObject({ commit_sha: sha, exit_code: 1 });
    const l0 = ledgerOf(repo);
    expect(isForgeRun(l0, r.run!)).toBe(false);
    l0.close();
    await orchid(repo, ["task", "add", "N1", "Fix", "--serves", `bug:run:${r.run!.id}`], on);
    const l = ledgerOf(repo);
    expect(l.getTask("N1")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE });
    l.close();
  });

  it("ci sync takes only a full commit id or a full branch ref, never a short name a tag can shadow (#317)", async () => {
    const { repo, sha, on } = await parentInStream();
    git(repo, "tag", sha.slice(0, 12), git(repo, "rev-parse", "main"));
    for (const asked of [sha.slice(0, 12), "orchid/s1", "HEAD", "-c"]) {
      const r = await ciSync(repo, ["--stream", "s1", "--sha", asked], on);
      expect(r.code, asked).not.toBe(0);
      expect(r.err, asked).toMatch(/give the full commit id, or a branch as refs\/heads\/<name> or refs\/remotes\/<remote>\/<name>/);
      expect(r.run, asked).toBeUndefined();
    }
    expect((await ciSync(repo, ["--stream", "s1", "--sha", "refs/heads/orchid/s1"], on)).run).toMatchObject({ commit_sha: sha });
    expect((await ciSync(repo, ["--stream", "s1", "--sha", sha], on, forge("success"))).run).toMatchObject({ commit_sha: sha });
  });

  it("check --base by a short name counts for no task and names the full refs that would (#317)", async () => {
    const { repo, on } = await parentInStream();
    const r = await orchid(repo, ["check", "--base", "main"], on);
    expect(r.err).toContain("Checked against main, not refs/heads/main or refs/remotes/origin/main, so this run counts for no task.");
  });

  it("an admitted follow-up's notice needs no answer and offers only Drop (#286 D2)", async () => {
    const { repo, sha, on } = await parentInStream();
    const run = (await ciSync(repo, ["--stream", "s1", "--sha", sha], on)).run!.id;
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const bot = new ControlBot(client, { ownerId: OWNER, project, notifier: new MemoryNotifier(), pollMs: 0 });
    try {
      await bot.start();
      await orchid(repo, ["task", "add", "F1", "Parser rejects empty input", "--serves", `bug:run:${run}`], on);
      await bot.sync();
      const notice = client.inChannel("inbox").find((m) => m.content.startsWith("**Added: F1**"))!;
      expect(notice.content).toContain(`Fixes a failure in P1's work (${ciFailed(sha, run)}). Planned work for the goal "M3", which P1 serves. Nothing to answer; Drop removes it.`);
      expect(notice.buttons!.map((b) => b.label)).toEqual(["Drop"]);
      expect(project.ledger.listQuestions("open")).toEqual([]);
      await client.press(notice.id, "t:F1:drop", OWNER);
      expect(project.ledger.getTask("F1")!.status).toBe("dropped");
      expect(notice.content).toMatch(/❌ Dropped$/);
    } finally {
      await bot.stop();
      project.close();
    }
  });

  it("files an Orchid-found bug only with a reproduced failure; without one it is a note", async () => {
    const repo = repoWithRoadmap();
    const noted = await orchid(repo, ["task", "add", "B1", "Handlers may leak", "--serves", "bug:looks wrong"], AGENT);
    expect(noted.err).toMatch(/^Recorded as a note, not a task: no reproduced failure attached/);
    await orchid(repo, ["task", "add", "B2", "Sum is off by one", "--serves", "bug:sum", "--repro", "node -e 'sum(1,1)'", "--observed", "3, expected 2"], AGENT);
    let l = ledgerOf(repo);
    expect(l.getTask("B1")).toBeUndefined();
    expect(l.listEvents({ kind: "finding.noted" }).at(-1)!.payload).toMatchObject({ text: "Handlers may leak", source: "agent" });
    expect(l.getTask("B2")!.status).toBe("inbox");
    expect(servesOf(l, "B2")).toMatchObject({ kind: "bug", repro: "node -e 'sum(1,1)'", observed: "3, expected 2" });
    const failed = l.startRun({ kind: "test", command: "npm test", cwd: repo });
    l.finishRun(failed.id, 1, 10);
    const passed = l.startRun({ kind: "test", command: "npm test", cwd: repo });
    l.finishRun(passed.id, 0, 10);
    l.close();
    await orchid(repo, ["task", "add", "B3", "Tests fail on parse", "--serves", `bug:run:${failed.id}`], AGENT);
    expect((await orchid(repo, ["task", "add", "B4", "Tests pass but", "--serves", `bug:run:${passed.id}`], AGENT)).err).toMatch(/did not fail/);
    l = ledgerOf(repo);
    expect(servesOf(l, "B3")).toMatchObject({ kind: "bug", ref: `run:${failed.id}`, repro: "npm test", observed: "exit 1" });
    expect(l.getTask("B4")).toBeUndefined();
    l.close();
  });

  it("shows the share of Orchid-found work that was fixed as a badge on the board", async () => {
    const repo = repoWithRoadmap();
    for (const id of ["A", "B", "C", "D"]) await orchid(repo, ["task", "add", id, `found ${id}`], AGENT);
    await orchid(repo, ["task", "add", "O", "owner work"]);
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const l = project.ledger;
    expect(buildBoard(l, DEFAULT_CONFIG).precision).toBeUndefined();
    for (const id of ["A", "B", "C"]) l.updateTask(id, { status: "done" });
    l.updateTask("D", { status: "dropped" });
    l.updateTask("O", { status: "dropped" });
    // Fixed means landed (workState): done work still on its branch is not counted yet.
    expect(precision(l)).toEqual({ fixed: 0, dropped: 1, open: 3 });
    for (const id of ["A", "B", "C"]) recordLanding(l, id, { commit: "abc1234" });
    expect(precision(l)).toEqual({ fixed: 3, dropped: 1, open: 0 });
    expect(precisionBadge(precision(l))).toBe("🎯 75% (3 fixed, 1 dropped)");
    expect(buildBoard(l, DEFAULT_CONFIG).precision).toBe("🎯 75% (3 fixed, 1 dropped)");
    project.close();
  });
});

describe("why this, why now, and Not now (#86)", () => {
  async function bot(repo: string, supervised = false) {
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const runner = new FakeSessionRunner(() => {});
    const supervisor = supervised ? testSupervisor({ project, config: DEFAULT_CONFIG, runner, checkpointTimeoutMs: 500, idleCheckMs: 10 }) : undefined;
    const b = new ControlBot(client, { ownerId: OWNER, project, supervisor, notifier: new MemoryNotifier(), pollMs: 0 });
    await b.start();
    return { project, client, bot: b, ledger: project.ledger };
  }

  it("opens every stream's post and first #orchestrator line with what it serves; Not now moves its tasks and keeps its branch", async () => {
    const repo = repoWithRoadmap();
    await orchid(repo, ["purpose", "set", "Make a video editor app anyone can script."]);
    await orchid(repo, ["goal", "set", "M3", "--serves-purpose", "scripts need a parser"]);
    await orchid(repo, ["task", "add", "P1", "Parser", "--ref", "Parser"], AGENT);
    // #12 is an issue the sync saw the owner file, so it is their request.
    const seen = ledgerOf(repo);
    seen.setSetting("github.access", JSON.stringify({ login: "marc" }));
    seen.setSetting("github.author:12", "marc");
    seen.close();
    await orchid(repo, ["task", "add", "P2", "Parser errors", "--serves", "request:#12"], AGENT);
    git(repo, "branch", "feat/parser");
    const t = await bot(repo);
    t.ledger.addStream({ id: "parser", display_name: "Parser", branch: "feat/parser" });
    t.ledger.updateTask("P1", { stream_id: "parser", status: "running" });
    t.ledger.updateTask("P2", { stream_id: "parser" });
    await t.bot.sync();

    expect(whyLine(t.ledger, "parser")).toBe("Why this, why now: Parser → release goal M3 → purpose: Make a video editor app anyone can script; Parser errors → owner request #12");
    const post = t.client.posts.find((p) => p.title === "Parser")!;
    expect(post.messages[0]!.split("\n")[0]).toBe("Why this, why now: Parser → release goal M3 → purpose: Make a video editor app anyone can script; Parser errors → owner request #12");
    const first = t.client.inChannel("orchestrator").find((m) => m.content.includes("Started **Parser**"))!;
    expect(first.content.split("\n")[0]).toBe("Why this, why now: Parser → release goal M3 → purpose: Make a video editor app anyone can script; Parser errors → owner request #12");

    // Git commits on the branch, so there is work to keep.
    git(repo, "checkout", "-q", "feat/parser");
    writeFileSync(path.join(repo, "parser.js"), "export {};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feat: parser");
    const tip = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");

    const offer = t.client.sent.find((m) => m.channelId === post.threadId && m.buttons?.some((b) => b.label === "Not now"))!;
    expect(offer).toBeDefined();
    await t.client.press(offer.id, "s:parser:notnow", "stranger");
    expect(t.ledger.getStream("parser")!.status).toBe("open");
    await t.client.press(offer.id, "s:parser:notnow", OWNER);

    expect(t.ledger.getTask("P1")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE, stream_id: null });
    expect(t.ledger.getTask("P2")).toMatchObject({ status: "inbox", milestone: NEXT_RELEASE, stream_id: null });
    expect(t.ledger.getStream("parser")!.status).toBe("dropped");
    expect(git(repo, "rev-parse", "feat/parser")).toBe(tip);
    expect(git(repo, "rev-parse", "refs/archive/feat/parser")).toBe(tip);
    expect(offer.content).toBe("⏸️ Not now: 2 tasks moved to Next release; branch feat/parser kept and archived as refs/archive/feat/parser.");
    expect(offer.buttons).toEqual([]);
    // Each moved task is back in #inbox with a Promote button: the way back.
    expect(t.client.inChannel("inbox").filter((m) => /^\*\*Inbox: P[12]\*\*/.test(m.content) && m.buttons?.some((b) => b.label === "Promote"))).toHaveLength(2);
    // The badge is the one notice in the thread.
    expect(post.messages.some((m) => m.includes("Stream is now dropped"))).toBe(false);
    // A second press says it is already stopped.
    await t.client.press(offer.id, "s:parser:notnow", OWNER);
    expect(t.client.replies.at(-1)!.text).toBe("parser is already stopped.");
    await t.bot.stop();
    t.project.close();
  });

  it("tells the orchestrator to stop the stream's worker", async () => {
    const repo = repoWithRoadmap();
    const t = await bot(repo, true);
    const sup = (t.bot as unknown as { options: { supervisor: Supervisor } }).options.supervisor;
    await sup.start();
    t.ledger.addStream({ id: "web", branch: "feat/web" });
    t.ledger.addTask({ id: "W1", title: "Web", status: "running", stream_id: "web" });
    expect((await orchid(repo, ["stream", "not-now", "web"], AGENT)).err).toMatch(/Only the owner/);
    expect((await orchid(repo, ["stream", "not-now", "web"])).out).toMatch(/^⏸️ Not now: 1 task moved to Next release; branch feat\/web kept \(feat\/web does not exist here\)\.$/);
    const sent: string[] = [];
    const send = sup.sendFromHuman.bind(sup);
    sup.sendFromHuman = (text: string, owner?: boolean) => {
      sent.push(text);
      return send(text, owner);
    };
    await (sup as unknown as { healStreams(): Promise<void> }).healStreams();
    expect(sent.find((m) => m.includes("Not now on stream web"))).toMatch(/Stop its worker and send it no more work/);
    // The weekly report reaches #activity as one message.
    t.ledger.logEvent("maintenance.report", { text: "Weekly health report: 0 note(s), not tasks." }, "orchid");
    await t.bot.sync();
    expect(t.client.inChannel("activity").filter((m) => m.content.startsWith("Weekly health report"))).toHaveLength(1);
    await sup.stop();
    await t.bot.stop();
    t.project.close();
    expect(existsSync(path.join(repo, ".orchid"))).toBe(true);
  });
});
