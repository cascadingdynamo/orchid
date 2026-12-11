import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { startDaemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { approvedUpdate, offerUpdate } from "../../src/update/offer.js";
import { applyUpdate, checkForUpdate, defaultUpdateRef, describePlan, planInstallUpdate, readUpdateCheck, realShell, remoteReleaseTags, type Shell } from "../../src/update/update.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";

/** An origin with release tags and a clone standing for the Orchid checkout. */
function released(tags: string[]) {
  const dir = tempDir();
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.email", "t@example.com");
  git(origin, "config", "user.name", "T");
  writeFileSync(path.join(origin, "package.json"), JSON.stringify({ version: "0.1.0" }));
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first");
  const root = path.join(dir, "orchid");
  git(dir, "clone", "-q", origin, root);
  for (const t of tags) {
    git(origin, "commit", "-q", "--allow-empty", "-m", t);
    git(origin, "tag", t);
  }
  git(origin, "commit", "-q", "--allow-empty", "-m", "unreleased work on main");
  return { root, origin, env: { ORCHID_JOBS_DB: path.join(dir, "state", "jobs.db") } as NodeJS.ProcessEnv };
}

describe("updates follow releases", () => {
  it("lists final release tags in order and moves to the newest, not main's tip", () => {
    const r = released(["v0.2.0", "v0.10.0", "v0.3.0-beta.1", "v0.9.1"]);
    expect(remoteReleaseTags(realShell, r.root)).toEqual(["v0.2.0", "v0.9.1", "v0.10.0"]);
    expect(defaultUpdateRef(realShell, r.root).ref).toBe("v0.10.0");
    const plan = planInstallUpdate(realShell, r.root, "v0.10.0");
    expect(plan).toMatchObject({ kind: "checkout", tag: "v0.10.0", upToDate: false });
    expect(plan.to).toBe(git(r.origin, "rev-parse", "v0.10.0^{commit}"));
    expect(describePlan(plan)).toMatch(/→ v0.10.0 \(2 commit/);
  });

  it("is up to date on a checkout that already contains the release, and still refuses one that diverged", () => {
    const r = released(["v0.2.0"]);
    git(r.root, "pull", "-q", "--ff-only"); // main's tip, one commit past the tag
    const plan = planInstallUpdate(realShell, r.root, "v0.2.0");
    expect(plan).toMatchObject({ upToDate: true, commits: [], files: [] });
    expect(describePlan(plan)).toBe("Orchid is up to date (v0.2.0).");

    git(r.root, "reset", "-q", "--hard", "v0.2.0~1");
    git(r.root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "local work");
    expect(() => planInstallUpdate(realShell, r.root, "v0.2.0")).toThrow(/has commits that v0.2.0 does not/);
  });

  it("refuses an older release asked for by name, for a checkout and an npm install, instead of saying it is up to date", async () => {
    const r = released(["v0.0.9", "v0.1.0"]); // package.json says 0.1.0
    git(r.root, "pull", "-q", "--ff-only");
    const npmRoot = tempDir();
    writeFileSync(path.join(npmRoot, "package.json"), JSON.stringify({ version: "0.1.0" }));
    for (const root of [r.root, npmRoot]) {
      const out: string[] = [];
      const err: string[] = [];
      const deps = { cwd: root, env: r.env, out: (t: string) => out.push(t), err: (t: string) => err.push(t), shell: realShell, orchidRoot: root };
      expect(await runCli(["update", "--ref", "v0.0.9"], deps)).toBe(1);
      expect(err.join("\n")).toContain("Orchid is at v0.1.0, which is past v0.0.9, and it only updates forwards.");
      expect(out.join("\n")).not.toContain("up to date");
      expect(await runCli(["update", "--ref", "v0.1.0"], deps)).toBe(0);
      expect(out.join("\n")).toContain("Orchid is up to date (v0.1.0).");
    }
  });

  it("refuses an older branch asked for by name the way it refuses an older release, and takes the one it runs (#603)", async () => {
    const r = released([]);
    git(r.origin, "branch", "release/v0.0.9", "HEAD~1");
    git(r.root, "pull", "-q", "--ff-only");
    const update = async (ref: string) => {
      const out: string[] = [];
      const code = await runCli(["update", "--ref", ref], { cwd: r.root, env: r.env, out: (t) => out.push(t), err: (t) => out.push(t), shell: realShell, orchidRoot: r.root });
      return { code, out: out.join("\n") };
    };
    const older = await update("origin/release/v0.0.9");
    expect(older).toEqual({ code: 1, out: "Not updating: Orchid is at v0.1.0, which is past origin/release/v0.0.9, and it only updates forwards." });
    const own = await update("origin/main");
    expect(own.code).toBe(0);
    expect(own.out).toContain("Orchid is up to date");
  });

  it("follows origin/main while there are no releases", () => {
    const r = released([]);
    expect(defaultUpdateRef(realShell, r.root)).toMatchObject({ ref: "origin/main", note: expect.stringMatching(/no releases yet/) });
  });

  it("moves a global npm install by reinstalling at the tag, and reinstalls the old one when the new one fails", () => {
    const root = tempDir();
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "0.1.0" }));
    const plan = planInstallUpdate(realShell, root, "v0.2.0");
    expect(plan).toMatchObject({ kind: "npm", from: "v0.1.0", to: "v0.2.0", upToDate: false });
    expect(() => planInstallUpdate(realShell, root, "origin/main")).toThrow(/follows releases only/);
    const calls: string[] = [];
    let installed = "0.1.0";
    const shell: Shell = {
      run(cmd, args) {
        calls.push([cmd, ...args].join(" "));
        if (cmd === "npm") installed = args.at(-1)!.split("#v")[1]!;
        if (cmd === "orchid") return { code: 0, stdout: installed === "0.2.0" ? "0.1.9" : installed, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const r = applyUpdate(shell, plan, () => []);
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(r.error).toMatch(/reports "0.1.9", not v0.2.0/);
    expect(calls.filter((c) => c.startsWith("npm"))).toEqual([
      "npm install -g --no-audit --no-fund github:cascadingdynamo/orchid#v0.2.0",
      "npm install -g --no-audit --no-fund github:cascadingdynamo/orchid#v0.1.0",
    ]);
  });
});

describe("noticing a new release", () => {
  it("checks at most daily and remembers the answer", () => {
    const r = released(["v0.2.0"]);
    const now = Date.parse("2026-12-05T12:00:00Z");
    const c = checkForUpdate(realShell, r.root, r.env, now);
    expect(c).toMatchObject({ current: "v0.1.0", latest: "v0.2.0", available: true, url: "https://github.com/cascadingdynamo/orchid/releases/tag/v0.2.0" });
    git(r.origin, "tag", "v0.3.0");
    expect(checkForUpdate(realShell, r.root, r.env, now + 3_600_000).latest).toBe("v0.2.0");
    expect(checkForUpdate(realShell, r.root, r.env, now + 86_400_001).latest).toBe("v0.3.0");
    expect(readUpdateCheck(r.env)?.latest).toBe("v0.3.0");
  });

  it("asks the owner once per release, and only an approval requests the update", () => {
    const p = testProject(tempRepo());
    const check = { checkedAt: "", current: "v0.1.0", latest: "v0.2.0", available: true, url: "https://x/v0.2.0" };
    const q = offerUpdate(p.ledger, check)!;
    expect(p.ledger.getQuestion(q)).toMatchObject({ kind: "confirm" });
    expect(p.ledger.getQuestion(q)!.text).toMatch(/Orchid v0.2.0 is out \(you run v0.1.0\)/);
    expect(offerUpdate(p.ledger, check)).toBeUndefined();
    expect(offerUpdate(p.ledger, { ...check, available: false })).toBeUndefined();
    expect(approvedUpdate(p.ledger)).toBeUndefined();
    p.ledger.answerQuestion(q, "Approved", OWNER);
    expect(approvedUpdate(p.ledger)).toBe("v0.2.0");
    expect(approvedUpdate(p.ledger)).toBeUndefined();
    const q2 = offerUpdate(p.ledger, { ...check, latest: "v0.3.0" })!;
    p.ledger.answerQuestion(q2, "Rejected", OWNER);
    expect(approvedUpdate(p.ledger)).toBeUndefined();
  });

  it("answers the owner's yes in #alerts: updating, already installed, or why not (#603)", async () => {
    const afterYes = async (before: (root: string, state: string) => void) => {
      const r = released(["v0.2.0"]);
      const client = new FakeChatClient({ inbox: "i", orchestrator: "o", alerts: "a", activity: "ac" }, ["tasks"]);
      const daemon = await startDaemon({
        projects: [{ name: "app", root: tempRepo() }],
        runner: new FakeSessionRunner(), chat: { client, ownerId: "owner-1" }, env: r.env, shell: realShell, orchidRoot: r.root, pollMs: 0, watchMs: 0, log: () => {},
      });
      try {
        daemon.offerUpdates();
        const { ledger } = daemon.projects[0]!.project;
        ledger.answerQuestion(ledger.listQuestions().find((q) => q.agent_id === "orchid-update:v0.2.0")!.id, "Approved", OWNER);
        before(r.root, path.dirname(r.env.ORCHID_JOBS_DB!));
        daemon.offerUpdates();
        await vi.waitFor(() => expect(client.inChannel("alerts").some((m) => m.content.includes("pdating Orchid"))).toBe(true));
        return client.inChannel("alerts").map((m) => m.content).join("\n");
      } finally {
        await daemon.stop();
      }
    };
    expect(await afterYes(() => {})).toContain("Updating Orchid to v0.2.0 at the next task boundary, as approved.");
    expect(await afterYes((root) => git(root, "pull", "-q", "--ff-only"))).toContain("Not updating Orchid: v0.1.0 is already installed.");
    expect(await afterYes((_root, state) => {
      rmSync(path.join(state, "update.json"), { recursive: true, force: true });
      mkdirSync(path.join(state, "update.json"));
    })).toMatch(/Not updating Orchid to v0\.2\.0: .* Run `orchid update` once that is fixed\./);
    expect(await afterYes((root) => git(root, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "local work"))).toMatch(/Not updating Orchid to v0\.2\.0: .*has commits that v0\.2\.0 does not.* Run `orchid update` once that is fixed\./);
  });
});
