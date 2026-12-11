import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CliRunner } from "../../src/forge/cli.js";
import { GlabCiSource } from "../../src/forge/gitlab.js";
import { TeaCiSource } from "../../src/forge/gitea.js";
import { checksState, FakePullRequests } from "../../src/forge/pulls.js";
import { ciVerdict, GhCiSource, latestPerCheck, latestRuns, UnreadableChecks, type CheckRun, type CiSource } from "../../src/github/ci.js";
import { ciWait } from "../../src/streams/merge.js";

/**
 * #446, class: several results of one check name reduced to one verdict with some()/every(), so an
 * older success outweighed a newer failure (and an older failure a newer pass). Only the latest
 * result of each check name on the head counts, latest meaning most recently created: by the forge's
 * id (a rerun or retry is always created after the run it repeats), else by completion time, else
 * the forge's order. Guard: the one reader of a commit's checks is latestRuns.
 */

const SHA = "a".repeat(40);
const fake = (reply: unknown): CliRunner => async () => JSON.stringify(reply);
const done = (conclusion: string, completedAt?: string, id?: number): CheckRun => ({ name: "test", status: "completed", conclusion, ...(completedAt ? { completedAt } : {}), ...(id !== undefined ? { id } : {}) });

describe("only the latest result of a check counts (#446)", () => {
  it("a newer failure outweighs an older success, and a newer success an older failure", () => {
    // Listed newest first, so the forge's order alone would pick the wrong one.
    const failedLast = [done("failure", "2026-12-09T11:00:00Z"), done("success", "2026-12-09T10:00:00Z")];
    expect(checksState(failedLast, ["test"])).toMatchObject({ green: false, failed: ["test"], passed: [] });
    expect(checksState(failedLast)).toMatchObject({ green: false, failed: ["test"] });
    const passedLast = [done("success", "2026-12-09T11:00:00Z"), done("failure", "2026-12-09T10:00:00Z")];
    expect(checksState(passedLast, ["test"])).toMatchObject({ green: true, passed: ["test"], failed: [] });
  });

  it("orders by the forge's id (creation), then by completion time, then by the forge's order", () => {
    expect(latestPerCheck([done("failure", undefined, 9), done("success", undefined, 4)])).toEqual([done("failure", undefined, 9)]);
    // The run created last counts even when an older one finished after it (#479 review).
    expect(latestPerCheck([done("failure", "2026-12-09T10:00:00Z", 9), done("success", "2026-12-09T11:00:00Z", 4)])[0]!.conclusion).toBe("failure");
    // Completion time only where either side has no id.
    expect(latestPerCheck([done("failure", "2026-12-09T10:00:00Z", 9), done("success", "2026-12-09T11:00:00Z")])[0]!.conclusion).toBe("success");
    expect(latestPerCheck([done("failure"), done("success")])[0]!.conclusion).toBe("success");
    expect(latestPerCheck([done("success"), done("failure")])[0]!.conclusion).toBe("failure");
  });

  it("a run still going is the latest: the check waits, whatever finished before it", () => {
    const running: CheckRun = { name: "test", status: "in_progress", conclusion: null };
    const queued: CheckRun = { name: "test", status: "queued", conclusion: null };
    expect(checksState([done("success", "2026-12-09T11:00:00Z"), running], ["test"])).toMatchObject({ green: false, pending: ["test"] });
    expect(checksState([done("failure", "2026-12-09T11:00:00Z"), queued], ["test"])).toMatchObject({ green: false, queued: ["test"] });
    expect(checksState([queued, running], ["test"])).toMatchObject({ pending: ["test"] });
  });

  it("the no-runner rule (#260) reads the latest run too", () => {
    const never: CheckRun = { name: "test", status: "completed", conclusion: "cancelled", started: false, id: 2, completedAt: "2026-12-09T11:00:00Z" };
    const started: CheckRun = { name: "test", status: "completed", conclusion: "cancelled", started: true, id: 3, completedAt: "2026-12-09T12:00:00Z" };
    // A rerun that ran and was cancelled after a run no runner took is a real result.
    expect(checksState([never, started], ["test"])).toMatchObject({ failed: ["test"], noRunner: [] });
    // A rerun no runner took after a run that ran: the latest has no result yet.
    expect(checksState([{ ...started, id: 1, completedAt: "2026-12-09T10:00:00Z" }, never], ["test"])).toMatchObject({ failed: [], noRunner: ["test"] });
  });

  it("a newer workflow run outweighs an older run's later-created checks (superseded run cancelled)", () => {
    // PR #528 head aa8e30a1: GitHub cancelled the superseded run 48611580461 and created check
    // runs for its never-started jobs at cancel time, with ids above the live run 48611640587's.
    const cancelledOld: CheckRun = { name: "ubuntu-latest · Node 22", status: "completed", conclusion: "cancelled", id: 149385219500, runId: 48611580461, started: false };
    const passedNew: CheckRun = { name: "ubuntu-latest · Node 22", status: "completed", conclusion: "success", id: 149334405787, runId: 48611640587 };
    expect(latestPerCheck([passedNew, cancelledOld])).toEqual([passedNew]);
    expect(latestPerCheck([cancelledOld, passedNew])).toEqual([passedNew]);
    expect(checksState([passedNew, cancelledOld], ["ubuntu-latest · Node 22"])).toMatchObject({ green: true, failed: [], noRunner: [] });
    // The older run still going does not hold back the newer run's result either.
    const runningOld: CheckRun = { ...cancelledOld, status: "in_progress", conclusion: null, started: undefined };
    expect(latestPerCheck([passedNew, runningOld])).toEqual([passedNew]);
  });

  it("within one workflow run, a rerun attempt (higher id) is the latest", () => {
    const first: CheckRun = { name: "test", status: "completed", conclusion: "failure", id: 100, runId: 7 };
    const rerun: CheckRun = { name: "test", status: "completed", conclusion: "success", id: 200, runId: 7 };
    expect(latestPerCheck([rerun, first])).toEqual([rerun]);
    expect(latestPerCheck([first, { ...rerun, conclusion: "failure" }, { ...first, id: 50, conclusion: "success" }])[0]!.id).toBe(200);
    // A rerun in flight in the same run is the latest.
    expect(latestPerCheck([{ ...rerun, status: "queued", conclusion: null }, { ...first, id: 300 }])[0]!.status).toBe("queued");
    // A check with no run id (not an Actions job) keeps the id rule.
    expect(latestPerCheck([{ ...first, id: 300 }, { ...rerun, runId: undefined }])[0]!.id).toBe(300);
  });

  it("orchid ci sync's verdict reads only the latest result of each check", () => {
    expect(ciVerdict([done("failure", "2026-12-09T10:00:00Z"), done("success", "2026-12-09T11:00:00Z")])).toEqual({ state: "passed", names: ["test"] });
    expect(ciVerdict([done("success", "2026-12-09T10:00:00Z"), done("failure", "2026-12-09T11:00:00Z")])).toMatchObject({ state: "failed", failed: [{ conclusion: "failure" }] });
  });
});

describe("each forge adapter gives what the latest result needs (#446)", () => {
  const verdicts = async (ci: CiSource) => checksState(await latestRuns(ci, SHA), ["test"]);

  it("GitHub: completed_at and the check run's id", async () => {
    const check = (id: number, conclusion: string, at: string) => ({ id, name: "test", status: "completed", conclusion, completed_at: at, head_sha: SHA });
    const passThenFail = new GhCiSource("me/app", "gh", fake({ check_runs: [check(8, "failure", "2026-12-09T11:00:00Z"), check(7, "success", "2026-12-09T10:00:00Z")] }));
    expect(await verdicts(passThenFail)).toMatchObject({ green: false, failed: ["test"] });
    const failThenPass = new GhCiSource("me/app", "gh", fake({ check_runs: [check(8, "success", "2026-12-09T11:00:00Z"), check(7, "failure", "2026-12-09T10:00:00Z")] }));
    expect(await verdicts(failThenPass)).toMatchObject({ green: true, passed: ["test"] });
    // Two suites on one commit: the run created last failed first, the older one passed later.
    const newerFailedFirst = new GhCiSource("me/app", "gh", fake({ check_runs: [check(7, "success", "2026-12-09T10:05:00Z"), check(8, "failure", "2026-12-09T10:00:00Z")] }));
    expect(await verdicts(newerFailedFirst)).toMatchObject({ green: false, failed: ["test"] });
  });

  it("GitHub: the workflow run from html_url, so a superseded run's late cancellations don't count", async () => {
    const check = (id: number, run: number, conclusion: string) => ({ id, name: "test", status: "completed", conclusion, completed_at: "2026-12-09T10:00:00Z", head_sha: SHA, html_url: `https://github.com/me/app/actions/runs/${run}/job/${id}` });
    const ci = new GhCiSource("me/app", "gh", fake({ check_runs: [check(90, 2, "success"), check(95, 1, "cancelled")] }));
    const runs = await ci.checkRuns(SHA);
    expect(runs.map((r) => r.runId)).toEqual([2, 1]);
    expect(await verdicts(ci)).toMatchObject({ green: true, passed: ["test"] });
    // A check that is not an Actions job has no run id.
    const app = new GhCiSource("me/app", "gh", fake({ check_runs: [{ id: 1, name: "test", status: "completed", conclusion: "success", html_url: "https://ci.example.com/build/1" }] }));
    expect((await app.checkRuns(SHA))[0]!.runId).toBeUndefined();
  });

  it("GitLab: every status of the commit, with finished_at and the job's id", async () => {
    const status = (id: number, s: string, at: string) => ({ id, name: "test", status: s, finished_at: at });
    const passThenFail = new GlabCiSource("g/app", undefined, fake([status(1, "success", "2026-12-09T10:00:00Z"), status(2, "failed", "2026-12-09T11:00:00Z")]));
    expect(await verdicts(passThenFail)).toMatchObject({ green: false, failed: ["test"] });
    const failThenPass = new GlabCiSource("g/app", undefined, fake([status(1, "failed", "2026-12-09T10:00:00Z"), status(2, "success", "2026-12-09T11:00:00Z")]));
    expect(await verdicts(failThenPass)).toMatchObject({ green: true, passed: ["test"] });
    // A branch pipeline and a detached MR pipeline on one commit: the MR pipeline's job (created
    // last) failed at 10:00, the branch pipeline's passed at 10:05. The newer job counts.
    const twoPipelines = new GlabCiSource("g/app", undefined, fake([status(10, "success", "2026-12-09T10:05:00Z"), status(11, "failed", "2026-12-09T10:00:00Z")]));
    expect(await verdicts(twoPipelines)).toMatchObject({ green: false, failed: ["test"] });
  });

  it("GitLab: reads every page of statuses, so a retry on page 2 counts", async () => {
    const status = (id: number, name: string, s: string) => ({ id, name, status: s, finished_at: "2026-12-09T10:00:00Z" });
    const page1 = [status(1, "test", "success"), ...Array.from({ length: 99 }, (_, i) => status(i + 2, `job ${i}`, "success"))];
    const page2 = [...Array.from({ length: 30 }, (_, i) => status(i + 101, `late ${i}`, "success")), status(131, "test", "failed")];
    const pages: CliRunner = async (_bin, args) => JSON.stringify(args.includes("page=2") ? page2 : args.includes("page=1") ? page1 : []);
    const runs = await latestRuns(new GlabCiSource("g/app", undefined, pages), SHA);
    expect(runs).toHaveLength(130);
    expect(checksState(runs, ["test"])).toMatchObject({ green: false, failed: ["test"] });
  });

  it("GitLab: past the page cap the checks can't be read, and the gate says so instead of passing", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i, name: "test", status: "success" }));
    const ci = new GlabCiSource("g/app", undefined, async () => JSON.stringify(full));
    await expect(latestRuns(ci, SHA)).rejects.toThrow(UnreadableChecks);
    const pulls = new FakePullRequests();
    pulls.protection.set("main", ["test"]);
    const wait = await ciWait({ pulls, ci, config: { merge: { requirePr: true } } as never }, "main", SHA);
    expect(wait).toMatchObject({ kind: "setup", noRunner: [], neverStarted: [] });
    expect(wait!.text).toMatch(/more than \d+ statuses/);
  });

  it("Gitea: updated_at and the status's id", async () => {
    const status = (id: number, s: string, at: string) => ({ id, context: "test", status: s, updated_at: at, created_at: at });
    const passThenFail = new TeaCiSource("me/app", { run: fake({ statuses: [status(2, "failure", "2026-12-09T11:00:00Z"), status(1, "success", "2026-12-09T10:00:00Z")] }) });
    expect(await verdicts(passThenFail)).toMatchObject({ green: false, failed: ["test"] });
    const failThenPass = new TeaCiSource("me/app", { run: fake({ statuses: [status(2, "success", "2026-12-09T11:00:00Z"), status(1, "error", "2026-12-09T10:00:00Z")] }) });
    expect(await verdicts(failThenPass)).toMatchObject({ green: true, passed: ["test"] });
  });
});

describe("guard: one reader of a commit's checks (#446 class)", () => {
  const root = path.join(import.meta.dirname, "..", "..");
  const sources = readdirSync(path.join(root, "src"), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => path.posix.join("src", f.split(path.sep).join("/")));

  it("no code outside src/github/ci.ts reads a commit's checks except through latestRuns", () => {
    // A raw read gives every result of a check name, old and new: some()/every() over it lets an
    // older result decide. latestRuns gives one result per name, the latest.
    // Any mention counts (a call, ["checkRuns"], { checkRuns } = ...), except an adapter's own method.
    const raw = /\bcheckRuns\b/;
    const found = sources
      .filter((f) => f !== "src/github/ci.ts")
      .flatMap((f) =>
        readFileSync(path.join(root, f), "utf8")
          .split("\n")
          .flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && raw.test(l) && !/^\s*async checkRuns\s*\(sha: string\): Promise<CheckRun\[\]> \{$/.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])),
      );
    expect(found).toEqual([]);
  });

  // Comparing, sorting or taking max/min over a check run's id, run id or completion time, in any
  // form, including over a field that names the run some other way (`run`, as #530 first had it).
  const FIELD = String.raw`\.(id|runId|run|completedAt)\b`;
  const ordersById = (l: string) =>
    new RegExp(String.raw`${FIELD}!?\s*([<>]=?|-(?!-))\s*[\w(]`).test(l) || // a.id > b.id, b.id! > a.id!, a.id - b.id
    new RegExp(String.raw`[\w)\]!]\s*([<>]=?|-(?!-))\s*[\w.!()]*${FIELD}`).test(l) || // x > a.id, (b.id ?? 0) - a.id
    new RegExp(String.raw`Math\.(max|min)\(.*${FIELD}`).test(l) || // Math.max(...runs.map((r) => r.id))
    new RegExp(String.raw`\bsort\(.*${FIELD}`).test(l); // runs.sort((a, b) => cmp(a.id, b.id))
  // The same in two steps: the ids gathered into a list on one line, then ordered on another
  // (`const ids = list.map((r) => r.run)…; Math.max(...ids)`, #530's newestRun before #479).
  const ordersGathered = (text: string): number[] => {
    const lines = text.split("\n");
    const names = lines.flatMap((l) => [...l.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(\w+)\s*=.*\.map\(\(?(\w+)\)?(?:\s*:\s*\w+)?\s*=>\s*\2${FIELD}`, "g"))].map((m) => m[1]!));
    if (!names.length) return [];
    const use = new RegExp(String.raw`Math\.(max|min)\(\s*(\.\.\.)?(${names.join("|")})\b|\b(${names.join("|")})\s*\.\s*(sort|reduce|toSorted)\(`);
    return lines.flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && use.test(l) ? [i] : []));
  };

  it("the guard catches every form of ordering by id", () => {
    for (const l of ["a.id > b.id", "b.id! > a.id!", "if (b.runId! >= a.runId!) x", "a.id - b.id", "best.id < r.id", "(b.id ?? 0) - (a.id ?? 0)", "Math.max(...runs.map((r) => r.id!))", "Math.min(a.runId, b.runId)", "runs.sort((a, b) => cmp(a.id, b.id))", "x > r.id", "b.run > a.run", "Math.max(...list.map((r) => r.run ?? 0))", "Date.parse(b.completedAt) - Date.parse(a.completedAt)"]) expect(ordersById(l), l).toBe(true);
    for (const l of ["const latest = new Map<string, CheckRun>();", "runs.map((r) => r.id)", "if (r.id) ids.push(r.id)", "a.id === b.id", "--x.id", "r.run !== run", "this.run(this.gh, args)"]) expect(ordersById(l), l).toBe(false);
    // Two steps, as #530's newestRun first had it: caught on the line that orders.
    const twoStep = ["const ids = list.map((r) => r.run).filter((n): n is number => n !== undefined);", "if (!ids.length) return { runs: list };", "const run = Math.max(...ids);"].join("\n");
    expect(ordersGathered(twoStep)).toEqual([2]);
    expect(ordersGathered(["const ids = runs.map((r) => r.id);", "ids.sort((a, b) => a - b);"].join("\n"))).toEqual([1]);
    expect(ordersGathered(["const ids = runs.map((r) => r.id);", "await ci.rerunJobs(ids);"].join("\n"))).toEqual([]);
  });

  it("only latestPerCheck orders a check's results: no other code compares, sorts or takes max/min of check run ids", () => {
    // One rule (newest run, then newest attempt, then newest check run) lives in src/github/ci.ts.
    const found = sources
      .filter((f) => f !== "src/github/ci.ts")
      .flatMap((f) => {
        const text = readFileSync(path.join(root, f), "utf8");
        if (!/\bCheckRun\b/.test(text)) return [];
        const lines = text.split("\n");
        const direct = lines.flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && ordersById(l) ? [i] : []));
        return [...new Set([...direct, ...ordersGathered(text)])].map((i) => `${f}:${i + 1}: ${lines[i]!.trim()}`);
      });
    expect(found).toEqual([]);
  });

  it("CheckRun names its CI run once, as runId: no second run field for a second rule to order by", () => {
    const text = readFileSync(path.join(root, "src/github/ci.ts"), "utf8");
    const body = /export interface CheckRun \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    const fields = [...body.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]!);
    expect(fields).toContain("runId");
    expect(fields.filter((f) => /^(run|pipeline|workflow|suite)(Id|Number)?$/i.test(f) && f !== "runId")).toEqual([]);
  });

  it("inside src/github/ci.ts, each raw read goes straight into latestPerCheck", () => {
    const lines = readFileSync(path.join(root, "src/github/ci.ts"), "utf8").split("\n");
    const reads = lines.filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /\.checkRuns\s*\(/.test(l));
    expect(reads.length).toBeGreaterThan(0);
    for (const l of reads) expect(l, l.trim()).toMatch(/latestPerCheck\(await [\w.]+\.checkRuns\(/);
  });
});
