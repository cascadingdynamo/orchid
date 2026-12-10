import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CliRunner } from "../../src/forge/cli.js";
import { GlabCiSource } from "../../src/forge/gitlab.js";
import { TeaCiSource } from "../../src/forge/gitea.js";
import { checksState } from "../../src/forge/pulls.js";
import { ciVerdict, GhCiSource, latestPerCheck, latestRuns, type CheckRun, type CiSource } from "../../src/github/ci.js";

/**
 * #446, class: several results of one check name reduced to one verdict with some()/every(), so an
 * older success outweighed a newer failure (and an older failure a newer pass). Only the latest
 * result of each check name on the head counts: by completion time, else the forge's id (a rerun's
 * id is higher), else the forge's order. Guard: the one reader of a commit's checks is latestRuns.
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

  it("orders by completion time, then by the forge's id, then by the forge's order", () => {
    expect(latestPerCheck([done("failure", undefined, 9), done("success", undefined, 4)])).toEqual([done("failure", undefined, 9)]);
    expect(latestPerCheck([done("failure", "2026-12-09T10:00:00Z", 9), done("success", "2026-12-09T11:00:00Z", 4)])[0]!.conclusion).toBe("success");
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
  });

  it("GitLab: every status of the commit, with finished_at and the job's id", async () => {
    const status = (id: number, s: string, at: string) => ({ id, name: "test", status: s, finished_at: at });
    const passThenFail = new GlabCiSource("g/app", undefined, fake([status(1, "success", "2026-12-09T10:00:00Z"), status(2, "failed", "2026-12-09T11:00:00Z")]));
    expect(await verdicts(passThenFail)).toMatchObject({ green: false, failed: ["test"] });
    const failThenPass = new GlabCiSource("g/app", undefined, fake([status(1, "failed", "2026-12-09T10:00:00Z"), status(2, "success", "2026-12-09T11:00:00Z")]));
    expect(await verdicts(failThenPass)).toMatchObject({ green: true, passed: ["test"] });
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
    const raw = /\.checkRuns\s*\(/;
    const found = sources
      .filter((f) => f !== "src/github/ci.ts")
      .flatMap((f) =>
        readFileSync(path.join(root, f), "utf8")
          .split("\n")
          .flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && raw.test(l) && !/^\s*async checkRuns\s*\(/.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])),
      );
    expect(found).toEqual([]);
  });

  it("inside src/github/ci.ts, each raw read goes straight into latestPerCheck", () => {
    const lines = readFileSync(path.join(root, "src/github/ci.ts"), "utf8").split("\n");
    const reads = lines.filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /\.checkRuns\s*\(/.test(l));
    expect(reads.length).toBeGreaterThan(0);
    for (const l of reads) expect(l, l.trim()).toMatch(/latestPerCheck\(await [\w.]+\.checkRuns\(/);
  });
});
