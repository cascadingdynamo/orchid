import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { cleanupMerged, ledgerRecorder, openPrBranches, orchidBranches, removedTip, restoreBranch, tidyBranches } from "../../src/git/branches.js";
import { FakePullRequests } from "../../src/forge/pulls.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempDir, tempRepo } from "../helpers.js";

const DAY = 86_400_000;

/** A repo with an origin remote. `branch` makes a branch with one commit, `days` old, pushed. */
function world() {
  const remote = path.join(tempDir(), "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const root = tempRepo();
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  const place = { root, remote: "origin", base: "main" };
  const branch = (name: string, days = 0, merge = false) => {
    git(root, "checkout", "-q", "-b", name, "main");
    const when = new Date(Date.now() - days * DAY).toISOString();
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `work on ${name}`], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } });
    git(root, "push", "-q", "origin", name);
    git(root, "checkout", "-q", "main");
    if (merge) {
      git(root, "merge", "-q", "--no-edit", name);
      git(root, "push", "-q", "origin", "main");
    }
  };
  const has = (where: string, name: string) => git(where, "branch", "--list", name) !== "";
  return { root, remote, place, branch, has };
}

describe("branch upkeep", () => {
  it("after a merge: deletes the branch here and on the remote, and its clean worktree", () => {
    const w = world();
    w.branch("orchid/parser", 0, true);
    const wt = path.join(path.dirname(w.root), "wt-parser");
    git(w.root, "worktree", "add", "-q", wt, "orchid/parser");
    const tip = git(w.root, "rev-parse", "orchid/parser");
    const ledger = new Ledger(":memory:");
    const r = cleanupMerged(w.place, "orchid/parser", ledgerRecorder(ledger));
    const s = tip.slice(0, 7);
    expect(r.done).toEqual([`removed worktree ${wt}`, `deleted local branch orchid/parser (was at ${s})`, `deleted origin/orchid/parser (was at ${s})`]);
    expect(r.left).toEqual([]);
    expect(r.removed).toEqual([{ name: "orchid/parser", tip }]);
    expect(existsSync(wt)).toBe(false);
    expect(w.has(w.root, "orchid/parser")).toBe(false);
    expect(w.has(w.remote, "orchid/parser")).toBe(false);
    // Recorded first, so it can be undone.
    expect(removedTip(ledger, "orchid/parser")).toBe(tip);
    expect(restoreBranch(w.place, "orchid/parser", removedTip(ledger, "orchid/parser"))).toBe(`Restored orchid/parser at ${s}, here and on origin.`);
    expect(git(w.root, "rev-parse", "orchid/parser")).toBe(tip);
    expect(git(w.remote, "rev-parse", "refs/heads/orchid/parser")).toBe(tip);
    expect(() => restoreBranch(w.place, "orchid/parser", tip)).toThrow("already exists");
  });

  it("leaves a dirty worktree and its branch, and says why", () => {
    const w = world();
    w.branch("orchid/parser", 0, true);
    const wt = path.join(path.dirname(w.root), "wt-parser");
    git(w.root, "worktree", "add", "-q", wt, "orchid/parser");
    writeFileSync(path.join(wt, "notes.txt"), "half done\n");
    const r = cleanupMerged(w.place, "orchid/parser");
    expect(r.left[0]).toContain(`kept its worktree ${wt} and the local branch, because the worktree has uncommitted changes`);
    expect(existsSync(path.join(wt, "notes.txt"))).toBe(true);
    expect(w.has(w.root, "orchid/parser")).toBe(true);
    // The remote copy is on main, so it goes.
    expect(r.done).toEqual([`deleted origin/orchid/parser (was at ${git(w.root, "rev-parse", "--short=7", "orchid/parser")})`]);
  });

  it("never deletes a branch with work that is not on main", () => {
    const w = world();
    w.branch("orchid/wip");
    const r = cleanupMerged(w.place, "orchid/wip");
    expect(r.done).toEqual([]);
    expect(r.left).toEqual(["orchid/wip: kept, because it has commits that are not on main."]);
    expect(w.has(w.root, "orchid/wip")).toBe(true);
    expect(w.has(w.remote, "orchid/wip")).toBe(true);
  });

  it("the daily pass deletes merged branches, archives idle unmerged ones, and keeps live and recent ones", () => {
    const w = world();
    w.branch("old-merged", 30, true);
    w.branch("idle", 20);
    w.branch("recent", 2);
    w.branch("live", 40);
    const idleTip = git(w.root, "rev-parse", "idle");
    const merged = git(w.root, "rev-parse", "--short=7", "old-merged");
    const owned = new Map([["old-merged", { merged: true }], ["idle", { merged: false }], ["recent", { merged: false }], ["live", { merged: false }]]);
    const dry = tidyBranches(w.place, { days: 14, owned, keep: new Set(["live"]), dryRun: true });
    expect(dry.done).toEqual(["would archive idle (no commits for 20 days) as refs/archive/idle", "would delete merged branch old-merged"]);
    expect(w.has(w.root, "idle")).toBe(true);

    const r = tidyBranches(w.place, { days: 14, owned, keep: new Set(["live"]) });
    expect(r.done).toEqual(["archived idle (no commits for 20 days) as refs/archive/idle on origin", `deleted local branch old-merged (was at ${merged})`, `deleted origin/old-merged (was at ${merged})`]);
    for (const gone of ["idle", "old-merged"]) {
      expect(w.has(w.root, gone)).toBe(false);
      expect(w.has(w.remote, gone)).toBe(false);
    }
    // The archived work is still there, on the remote and here.
    expect(git(w.remote, "rev-parse", "refs/archive/idle")).toBe(idleTip);
    expect(git(w.root, "rev-parse", "refs/archive/idle")).toBe(idleTip);
    for (const kept of ["recent", "live", "main"]) expect(w.has(w.root, kept)).toBe(true);

    // An archived branch comes back from refs/archive/, even from a fresh clone that only has the remote.
    const clone = path.join(tempDir(), "clone");
    execFileSync("git", ["clone", "-q", w.remote, clone]);
    expect(restoreBranch({ ...w.place, root: clone }, "idle")).toBe(`Restored idle at ${idleTip.slice(0, 7)}, here and on origin.`);
    expect(git(w.remote, "rev-parse", "refs/heads/idle")).toBe(idleTip);
    expect(() => restoreBranch(w.place, "never-there")).toThrow("No record of never-there");
  });

  it("tidies only branches Orchid made, never one with an open PR, and never calls a branch without commits merged", async () => {
    const w = world();
    // Not Orchid's: someone's PR head, gh-pages, a release branch. All old, some merged.
    w.branch("gh-pages", 40);
    w.branch("release/1.x", 40, true);
    w.branch("someone/fix", 40);
    // Orchid's: a stream branch with an open PR, and a fresh stream branch with no commits yet.
    w.branch("orchid/open-pr", 40);
    git(w.root, "branch", "orchid/fresh", "main");
    git(w.root, "push", "-q", "origin", "orchid/fresh");
    const ledger = new Ledger(":memory:");
    ledger.addStream({ id: "open-pr", branch: "orchid/open-pr" });
    ledger.addStream({ id: "fresh", branch: "orchid/fresh" });
    ledger.updateStream("open-pr", { status: "dropped" });
    ledger.updateStream("fresh", { status: "dropped" });
    const owned = orchidBranches(ledger);
    expect([...owned.keys()].sort()).toEqual(["orchid/fresh", "orchid/open-pr"]);
    const pulls = new FakePullRequests();
    await pulls.create({ head: "orchid/open-pr", base: "main", title: "x", body: "" });
    const openPr = await openPrBranches(pulls, [...owned.keys()]);
    expect([...openPr]).toEqual(["orchid/open-pr"]);
    const r = tidyBranches(w.place, { days: 14, owned, openPr });
    for (const kept of ["gh-pages", "release/1.x", "someone/fix", "orchid/open-pr", "orchid/fresh"]) {
      expect(w.has(w.root, kept), kept).toBe(true);
      expect(w.has(w.remote, kept), kept).toBe(true);
    }
    expect(r.done).toEqual([]);
    expect(r.left).toEqual(["orchid/open-pr: has an open pull request, so kept."]);
  });

  it("is on by default, after 14 days, and can be turned off", () => {
    const root = tempRepo();
    expect(loadConfig(root).branches).toEqual({ cleanup: true, archiveAfterDays: 14 });
    writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify({ branches: { cleanup: false } }));
    expect(loadConfig(root).branches).toEqual({ cleanup: false, archiveAfterDays: 14 });
    writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify({ branches: { archiveAfterDays: 0 } }));
    expect(() => loadConfig(root)).toThrow("branches.archiveAfterDays must be a whole number of days, 1 or more");
  });
});

describe("spike branches (#136)", () => {
  it("an idle spike branch is archived here only, never pushed", () => {
    const w = world();
    w.branch("orchid/try-ui", 20);
    const tip = git(w.root, "rev-parse", "refs/heads/orchid/try-ui");
    const r = tidyBranches(w.place, { days: 14, owned: new Map([["orchid/try-ui", { merged: false }]]), localOnly: new Set(["orchid/try-ui"]) });
    expect(r.done[0]).toBe("archived orchid/try-ui (no commits for 20 days) as refs/archive/orchid/try-ui here only");
    expect(git(w.root, "rev-parse", "refs/archive/orchid/try-ui")).toBe(tip);
    expect(() => git(w.remote, "rev-parse", "--verify", "-q", "refs/archive/orchid/try-ui")).toThrow();
    // Restoring it brings it back here only: a spike branch is never pushed.
    expect(restoreBranch(w.place, "orchid/try-ui", tip, { local: true })).toBe(`Restored orchid/try-ui at ${tip.slice(0, 7)}, here only.`);
    expect(git(w.root, "rev-parse", "refs/heads/orchid/try-ui")).toBe(tip);
    expect(w.has(w.remote, "orchid/try-ui")).toBe(false);
  });

  it("a branch archived with no remote keeps the old wording; only spikes say here only", () => {
    const root = tempRepo();
    const when = new Date(Date.now() - 20 * DAY).toISOString();
    for (const name of ["orchid/idle", "orchid/try-ui"]) {
      git(root, "checkout", "-q", "-b", name, "main");
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", `work on ${name}`], { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: when, GIT_AUTHOR_DATE: when } });
      git(root, "checkout", "-q", "main");
    }
    const owned = new Map([["orchid/idle", { merged: false }], ["orchid/try-ui", { merged: false }]]);
    const r = tidyBranches({ root, remote: "origin", base: "main" }, { days: 14, owned, localOnly: new Set(["orchid/try-ui"]) });
    expect(r.done).toEqual(["archived orchid/idle (no commits for 20 days) as refs/archive/orchid/idle", "archived orchid/try-ui (no commits for 20 days) as refs/archive/orchid/try-ui here only"]);
  });
});
