import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { placeProblem, real, shellAuthorityProblem, shellWriteProblem, UnresolvablePath } from "../../src/authority/index.js";
import { agentPlaceOf, placeEnv } from "../../src/git/daemon-git.js";
import { GitWorktreeSource, normalizePath, placeKey } from "../../src/git/worktrees.js";
import { reconcile } from "../../src/ledger/reconcile.js";
import { streamWorktreeFor } from "../../src/streams/prepare.js";
import { runCli } from "../../src/cli/app.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { restrictedTier } from "../../src/supervisor/restricted.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { isEditable } from "../../src/hooks/handlers.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { addWorktree, bashPath, FakeSessionProbe, git, tempDir, tempRepo, testLedger } from "../helpers.js";

// #117: the daemon's own state under .orchid/ (backup.git, run/, staging/, mirrors, the ledger,
// the lock) is written by no agent through the Edit tools, not only through the shell.
describe("Orchid's daemon-owned state is protected from every agent's edits", () => {
  const daemonOwned = [".orchid/backup.git/x", ".orchid/backup.git/refs/tips/a", ".orchid/run/x", ".orchid/staging/x", ".orchid/mirrors/m.git/config", ".orchid/supervisor.json", ".orchid/orchid.db", ".orchid/STATE.md", ".orchid/x.lock"];

  it("refuses the orchestrator's Write, Edit and NotebookEdit there, also through .. and symlinks", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, ".orchid", "backup.git"), { recursive: true });
    const asOrchestrator = (tool: string, file: string) =>
      decidePermission(tool, { file_path: file, notebook_path: file, content: "x", old_string: "a", new_string: "b" }, { root: repo }, DEFAULT_CONFIG);
    for (const rel of daemonOwned) {
      for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) expect(asOrchestrator(tool, path.join(repo, rel)), `${tool} ${rel}`).toMatchObject({ allow: false });
    }
    expect(asOrchestrator("Write", path.join(repo, ".orchid/plans/../backup.git/x"))).toMatchObject({ allow: false });
    expect(asOrchestrator("Write", ".orchid/plans/../run/x")).toMatchObject({ allow: false });
    symlinkSync(path.join(repo, ".orchid", "backup.git"), path.join(repo, ".orchid", "plans", "evil"));
    expect(asOrchestrator("Write", path.join(repo, ".orchid/plans/evil/x"))).toMatchObject({ allow: false });
    expect(asOrchestrator("Write", path.join(repo, ".orchid/plans/evil/new/deeper/x"))).toMatchObject({ allow: false });
  });

  it("keeps the orchestrator's own .orchid/ files editable: plans, stream notes, drafts", () => {
    const repo = tempRepo();
    const asOrchestrator = (file: string) => decidePermission("Write", { file_path: path.join(repo, file), content: "x" }, { root: repo }, DEFAULT_CONFIG);
    for (const rel of [".orchid/plans/T1.md", ".orchid/streams/web/NOTES.md", ".orchid/skills/drafts/orchid-x/SKILL.md", ".orchid/decisions/drafts/x.md", "ROADMAP.md", "docs/a.md"]) {
      expect(asOrchestrator(rel), rel).toEqual({ allow: true });
    }
  });

  it("refuses a worker's edits there too, from its worktree or by path into the main checkout", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const asWorker = (file: string) => decidePermission("Write", { file_path: file, content: "x" }, { agentId: "sub-1", worktree: wt, root: repo }, DEFAULT_CONFIG);
    for (const rel of daemonOwned) {
      expect(asWorker(path.join(repo, rel)), rel).toMatchObject({ allow: false });
      expect(asWorker(path.join(wt, rel)), rel).toMatchObject({ allow: false });
    }
    expect(asWorker(path.join(wt, "../repo/.orchid/backup.git/x"))).toMatchObject({ allow: false });
    expect(asWorker(path.join(wt, "src/a.ts"))).toEqual({ allow: true });
  });

  it("refuses shell writes there for the orchestrator", () => {
    const repo = tempRepo();
    expect(shellWriteProblem(path.join(repo, ".orchid/backup.git/x"), { kind: "orchestrator", root: repo })).toBeDefined();
    expect(shellWriteProblem(path.join(repo, ".orchid/run/x"), { kind: "orchestrator", root: repo })).toBeDefined();
  });

  it("the default and template orchestratorEditable no longer name all of .orchid/", () => {
    expect(DEFAULT_CONFIG.orchestratorEditable).not.toContain(".orchid/");
    expect(DEFAULT_CONFIG.orchestratorEditable).toContain(".orchid/plans/");
  });
});

describe("symlinks are followed before a path is judged (#117 review)", () => {
  it("a dangling symlink in plans/ that points at the ledger is refused", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    symlinkSync("../orchid.db", path.join(repo, ".orchid", "plans", "db"));
    symlinkSync("../backup.git/new", path.join(repo, ".orchid", "plans", "gone"));
    const asOrchestrator = (file: string) => decidePermission("Write", { file_path: path.join(repo, file), content: "x" }, { root: repo }, DEFAULT_CONFIG);
    expect(asOrchestrator(".orchid/plans/db")).toMatchObject({ allow: false });
    expect(asOrchestrator(".orchid/plans/gone/x")).toMatchObject({ allow: false });
  });

  it("a symlink loop is refused, not judged as written", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    symlinkSync("b", path.join(repo, ".orchid", "plans", "a"));
    symlinkSync("a", path.join(repo, ".orchid", "plans", "b"));
    expect(decidePermission("Write", { file_path: path.join(repo, ".orchid/plans/a/x"), content: "x" }, { root: repo }, DEFAULT_CONFIG)).toMatchObject({ allow: false, reason: expect.stringMatching(/symlinks/) });
    expect(shellWriteProblem(path.join(repo, ".orchid/plans/a/x"), { kind: "orchestrator", root: repo })).toMatch(/symlinks/);
    expect(isEditable(".orchid/plans/a/x", repo, DEFAULT_CONFIG.orchestratorEditable)).toBe(false);
    expect(() => real(path.join(repo, ".orchid/plans/a"))).toThrow(UnresolvablePath);
  });

  // Raw strings on purpose: path.join would fold `l/..` as text, which is the bug being tested.
  it("`..` after a link climbs from the link's target, as the OS does", () => {
    const repo = tempRepo();
    const elsewhere = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, "src", "sub"), { recursive: true });
    mkdirSync(path.join(elsewhere, "dir"), { recursive: true });
    symlinkSync("../../src/sub", path.join(repo, ".orchid", "plans", "l"));
    symlinkSync(path.join(elsewhere, "dir"), path.join(repo, ".orchid", "plans", "abs"));
    symlinkSync("l/..", path.join(repo, ".orchid", "plans", "viaL"));
    const asOrchestrator = (raw: string) => decidePermission("Write", { file_path: raw, content: "x" }, { root: repo }, DEFAULT_CONFIG);
    const R = repo;
    expect(real(R + "/.orchid/plans/l/../a.ts")).toBe(path.join(real(R), "src", "a.ts"));
    expect(real(R + "/.orchid/plans/abs/../x")).toBe(path.join(real(elsewhere), "x"));
    expect(real(R + "/.orchid/plans/viaL/a.ts")).toBe(path.join(real(R), "src", "a.ts"));
    // The Edit tools: src/a.ts is not the orchestrator's (hook), and outside the project is refused.
    const editable = DEFAULT_CONFIG.orchestratorEditable;
    expect(isEditable(R + "/.orchid/plans/l/../a.ts", R, editable)).toBe(false);
    expect(isEditable(R + "/.orchid/plans/viaL/a.ts", R, editable)).toBe(false);
    expect(asOrchestrator(R + "/.orchid/plans/abs/../x")).toMatchObject({ allow: false });
    // Into the daemon's state the same way: refused by the protected list itself.
    symlinkSync("../backup.git/refs", path.join(repo, ".orchid", "plans", "refs"));
    mkdirSync(path.join(repo, ".orchid", "backup.git", "refs"), { recursive: true });
    expect(asOrchestrator(R + "/.orchid/plans/refs/../x")).toMatchObject({ allow: false });
    expect(asOrchestrator(R + "/.orchid/plans/T1.md")).toEqual({ allow: true });
  });

  it("isEditable judges the resolved path: a plans/ symlink into src/ is not editable", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, "src"), { recursive: true });
    symlinkSync(path.join(repo, "src"), path.join(repo, ".orchid", "plans", "tosrc"));
    const allowed = DEFAULT_CONFIG.orchestratorEditable;
    expect(isEditable(path.join(repo, ".orchid/plans/tosrc/a.ts"), repo, allowed)).toBe(false);
    expect(isEditable(".orchid/plans/tosrc/new/a.ts", repo, allowed)).toBe(false);
    expect(isEditable(path.join(repo, ".orchid/plans/T1.md"), repo, allowed)).toBe(true);
    expect(isEditable("docs/a.md", repo, allowed)).toBe(true);
    expect(isEditable(path.join(repo, "src/a.ts"), repo, allowed)).toBe(false);
  });
});

// Raw strings throughout: every caller hands real() the path as written, `..` and all (#117 re-review).
describe("no caller normalises a path before its links are read", () => {
  function linked() {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, ".claude", "x"), { recursive: true });
    symlinkSync("../../.claude/x", path.join(repo, ".orchid", "plans", "cl"));
    return repo;
  }

  it("the shell check: a redirect or cp through `link/..` into .claude/ is refused", () => {
    const repo = linked();
    const sh = (cmd: string) => shellAuthorityProblem(cmd, { kind: "orchestrator", root: repo, cwd: repo });
    expect(sh("echo '{}' > .orchid/plans/cl/../settings.json")).toMatch(/settings/);
    expect(sh("cp /tmp/f .orchid/plans/cl/../settings.json")).toMatch(/settings/);
    expect(sh(`echo x > ${bashPath(repo)}/.orchid/plans/cl/../settings.json`)).toMatch(/settings/);
  });

  it("the shell check: no agent makes a link under .orchid/", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    const sh = (cmd: string, kind: "orchestrator" | "worker" = "orchestrator") => shellAuthorityProblem(cmd, { kind, root: repo, cwd: repo });
    expect(sh("ln -s ../../.claude/x .orchid/plans/cl")).toMatch(/link under \.orchid/);
    expect(sh("ln -s ../src .orchid/plans/")).toBeDefined();
    expect(sh(`ln -sf /etc ${bashPath(repo)}/.orchid/streams/s`)).toMatch(/link under \.orchid/);
    expect(sh("ln -s a docs/b")).toBeUndefined();
  });

  it("placeProblem judges `link/..` where it really leads", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    mkdirSync(path.join(outside, "sub"), { recursive: true });
    symlinkSync(path.join(outside, "sub"), path.join(repo, "out"));
    expect(placeProblem(repo, repo, "out/../x")).toMatch(/outside the project/);
    expect(placeProblem(repo, repo, `${repo}/out/../x`)).toMatch(/outside the project/);
    expect(placeProblem(repo, repo, "docs/../x")).toBeUndefined();
  });

  it("the credential check on the Read tools follows `link/..`", () => {
    const repo = tempRepo();
    const secrets = tempRepo();
    mkdirSync(path.join(secrets, "sub"), { recursive: true });
    symlinkSync(path.join(secrets, "sub"), path.join(repo, "s"));
    const config = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, extraDenyRead: [secrets] } } as typeof DEFAULT_CONFIG;
    expect(decidePermission("Read", { file_path: "s/../key" }, { root: repo, cwd: repo }, config)).toMatchObject({ allow: false });
    expect(decidePermission("Read", { file_path: "docs/a.md" }, { root: repo, cwd: repo }, config)).toEqual({ allow: true });
  });

  it("restricted mode's place check follows `link/..`", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    mkdirSync(path.join(outside, "sub"), { recursive: true });
    symlinkSync(path.join(outside, "sub"), path.join(repo, "out"));
    const tier = (cmd: string) => restrictedTier(cmd, { place: repo, cwd: repo, allow: [], hookCommand: "orchid", tmp: path.join(repo, "no-tmp") }).tier;
    expect(tier("touch out/../x")).toBe("never");
    expect(tier("touch docs/x")).not.toBe("never");
  });

  it("one worktree whose gitdir loops does not stop git for the others", () => {
    const repo = tempRepo();
    const area = `${repo}-worktrees`;
    mkdirSync(area, { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", "orchid/s1", path.join(area, "s1"));
    const loop = tempDir();
    symlinkSync("b", path.join(loop, "a"));
    symlinkSync("a", path.join(loop, "b"));
    mkdirSync(path.join(repo, ".git", "worktrees", "aa"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "worktrees", "aa", "gitdir"), path.join(loop, "a", ".git") + "\n");
    const place = agentPlaceOf(path.join(area, "s1"));
    expect(place).toBeDefined();
    expect(placeEnv(place!).GIT_DIR).toBe(path.join(repo, ".git", "worktrees", "s1"));
  });
});

describe("a path an agent names is stored as it was checked (#117 re-review)", () => {
  async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd, env: { PATH: process.env.PATH, ...env }, out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }
  const AGENT = { ORCHID_ROLE: "orchestrator" };

  function linkedRepo() {
    const repo = tempRepo();
    mkdirSync(path.join(repo, "a", "b", "c"), { recursive: true });
    mkdirSync(path.join(path.dirname(repo), "outside"), { recursive: true });
    symlinkSync("a/b/c", path.join(repo, "l"));
    return repo;
  }

  it("normalizePath walks `link/..` as the OS does, and refuses a loop", () => {
    const repo = linkedRepo();
    expect(normalizePath("l/../../../outside", repo)).toBe(path.join(real(repo), "outside"));
    symlinkSync("loop", path.join(repo, "loop"));
    expect(() => normalizePath("loop/x", repo)).toThrow(/symlink loop/);
  });

  it("stream update --worktree stores the place placeProblem judged", async () => {
    // A stream's worktree may not sit inside the main checkout, so the link leads into a real
    // worktree next to it: the OS walks `l/../..` to that worktree; folding `..` as text would
    // give the folder above the repo.
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-s");
    mkdirSync(path.join(wt, "a", "b"), { recursive: true });
    symlinkSync(path.join(wt, "a", "b"), path.join(repo, "l"));
    expect((await orchid(repo, ["stream", "open", "s"])).code).toBe(0);
    const r = await orchid(repo, ["stream", "update", "s", "--worktree", "l/../.."], AGENT);
    expect(r.code, r.err).toBe(0);
    const stored = testLedger(path.join(repo, ".orchid", "orchid.db")).getStream("s")?.worktree;
    expect(stored).toBe(wt);
    expect(stored).not.toBe(real(path.dirname(repo)));
  });

  it("agent register --worktree stores the place placeProblem judged", async () => {
    const repo = linkedRepo();
    const r = await orchid(repo, ["agent", "register", "--role", "worker", "--worktree", "l/../../../outside", "--json"], AGENT);
    expect(r.code, r.err).toBe(0);
    const agent = testLedger(path.join(repo, ".orchid", "orchid.db")).listAgents().at(-1);
    expect(agent?.worktree_path).toBe(path.join(real(repo), "outside"));
  });
});

describe("no hard link to a protected file (#117 re-review)", () => {
  it("refuses ln without -s, and cp -l/--link, from a protected path or .orchid/", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid"), { recursive: true });
    writeFileSync(path.join(repo, ".orchid", "orchid.db"), "");
    const sh = (cmd: string, kind: "orchestrator" | "worker" = "orchestrator") => shellAuthorityProblem(cmd, { kind, root: repo, cwd: repo });
    expect(sh("ln .orchid/orchid.db docs/db")).toMatch(/hard-links/);
    expect(sh("ln -f .orchid/plans/T1.md docs/p")).toMatch(/hard-links/);
    expect(sh("ln .claude/settings.json docs/s")).toMatch(/hard-links/);
    expect(sh("ln -t docs .orchid/orchid.db")).toMatch(/hard-links/);
    expect(sh("cp -l .orchid/orchid.db docs/db")).toMatch(/hard-links/);
    expect(sh("cp -al .orchid docs/o")).toMatch(/hard-links/);
    expect(sh("cp --link orchid.config.json docs/c")).toMatch(/hard-links/);
    expect(sh("ln .orchid/orchid.db docs/db", "worker")).toBeDefined();
    // Plain copies and symlinks out of .orchid/ (followed by every path check) are fine; so are hard links of ordinary files.
    expect(sh("cp .orchid/plans/T1.md docs/p.md")).toBeUndefined();
    expect(sh("ln -s ../.orchid/orchid.db docs/db")).toBeUndefined();
    expect(sh("ln docs/a docs/b")).toBeUndefined();
    expect(sh("cp -l docs/a docs/b")).toBeUndefined();
  });
});

describe("a stored worktree that loops is skipped by lookups, not fatal (#117 review)", () => {
  function looped() {
    const repo = tempRepo();
    const loop = path.join(path.dirname(repo), "newdir");
    symlinkSync("newdir", loop);
    return { repo, loop };
  }

  it("reconcile skips the agent: not abandoned, no throw, others still handled", () => {
    const { repo, loop } = looped();
    const ledger = new Ledger(":memory:");
    const wt = addWorktree(repo, "wt-a");
    ledger.registerAgent({ role: "worker", id: "w-loop", worktree_path: loop, status: "running" });
    ledger.registerAgent({ role: "worker", id: "w-gone", worktree_path: path.join(path.dirname(repo), "gone"), status: "running" });
    ledger.registerAgent({ role: "worker", id: "w-ok", worktree_path: wt, status: "running" });
    const probe = new FakeSessionProbe();
    for (const id of ["w-loop", "w-gone", "w-ok"]) probe.set(id, "live");
    const r = reconcile(ledger, new GitWorktreeSource(repo), probe);
    expect(r.abandoned.map((a) => a.id)).toEqual(["w-gone"]);
    expect(ledger.listAgents().find((a) => a.id === "w-loop")?.status).toBe("running");
  });

  it("a dead agent whose stored worktree loops is still marked stalled", () => {
    const { repo, loop } = looped();
    const ledger = new Ledger(":memory:");
    ledger.registerAgent({ role: "worker", id: "w-loop", worktree_path: loop, status: "running" });
    const probe = new FakeSessionProbe();
    probe.set("w-loop", "dead");
    const r = reconcile(ledger, new GitWorktreeSource(repo), probe);
    expect(r.abandoned).toEqual([]);
    expect(r.stalled.map((a) => a.id)).toEqual(["w-loop"]);
  });

  it("streamWorktreeFor finds an unrelated stream past a looping one", () => {
    const { repo, loop } = looped();
    const ledger = new Ledger(":memory:");
    const wt = addWorktree(repo, "wt-b");
    ledger.addStream({ id: "bad", worktree: loop });
    ledger.addStream({ id: "good", worktree: wt });
    expect(streamWorktreeFor(ledger, path.join(wt), "bad")).toEqual({ worktree: wt, stream: "good" });
    expect(streamWorktreeFor(ledger, repo)).toBeUndefined();
  });

  it("the worktree list and placeKey survive a worktree folder turned into a loop", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-c");
    rmSync(wt, { recursive: true, force: true });
    symlinkSync(path.basename(wt), wt);
    expect(() => new GitWorktreeSource(repo).list()).not.toThrow();
    expect(placeKey(wt)).toBeUndefined();
    expect(() => normalizePath(wt)).toThrow(/symlink loop/);
  });
});

describe("no hard-linked copy of a folder holding protected files (#117 review)", () => {
  it("refuses cp -rl/-al of the checkout or .claude, allows an ordinary folder", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".orchid"), { recursive: true });
    writeFileSync(path.join(repo, ".orchid", "orchid.db"), "");
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    writeFileSync(path.join(repo, ".claude", "settings.json"), "{}");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    const sh = (cmd: string) => shellAuthorityProblem(cmd, { kind: "orchestrator", root: repo, cwd: repo });
    expect(sh("cp -rl ./ docs/snap")).toMatch(/hard-links/);
    expect(sh("cp -al . /tmp/snap")).toMatch(/hard-links/);
    expect(sh("cp -al .claude /tmp/snap")).toMatch(/hard-links/);
    expect(sh(`cp -al ${bashPath(path.dirname(repo))} /tmp/snap`)).toMatch(/hard-links/);
    expect(sh("cp -al src snap")).toBeUndefined();
  });
});

// #131: native Windows has no OS sandbox (#106), so the orchestrator's git aimed at the daemon's
// state is refused before it runs: a git target directory under a protected path is a write there.
describe("git aimed into a protected directory is a write there (#131)", () => {
  function project() {
    const repo = tempRepo();
    git(repo, "init", "-q", "--bare", path.join(repo, ".orchid", "backup.git"));
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    return repo;
  }
  const into = [
    "git -C .orchid/backup.git update-ref refs/tips/x HEAD",
    "git --git-dir=.orchid/backup.git update-ref refs/tips/x HEAD",
    "git --git-dir .orchid/backup.git update-ref refs/tips/x HEAD",
    "cd .orchid/backup.git && git update-ref refs/tips/x HEAD",
    "git --work-tree=.orchid/run checkout HEAD -- .",
    "git -C .git update-ref HEAD HEAD~1",
  ];

  it("refuses the orchestrator's git into the backup repo in restricted mode, without asking", () => {
    const repo = project();
    for (const command of into) {
      const d = decidePermission("Bash", { command }, { root: repo, cwd: repo, restricted: true }, DEFAULT_CONFIG);
      expect(d, command).toMatchObject({ allow: false, reason: expect.stringMatching(/protected|daemon's own state|\.git/) });
      expect("ask" in d && d.ask, command).toBeFalsy();
    }
  });

  it("refuses them with the sandbox too, and for a worker", () => {
    const repo = project();
    const wt = addWorktree(repo, "wt-git");
    for (const command of into) {
      expect(shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo }), command).toBeDefined();
      expect(shellAuthorityProblem(command.replace(/\.orchid|\.git(?= )/, `${bashPath(repo)}/$&`), { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeDefined();
    }
  });

  it("keeps ordinary git allowed: the checkout, a worktree, the checkout's own .git", () => {
    const repo = project();
    const wt = addWorktree(repo, "wt-ok");
    const asOrchestrator = (command: string, restricted = false) => decidePermission("Bash", { command }, { root: repo, cwd: repo, restricted }, DEFAULT_CONFIG);
    for (const command of ["git status", `git -C ${bashPath(wt)} status`, `git -C ${bashPath(wt)} log --oneline`, `cd ${bashPath(wt)} && git diff`, `git --git-dir=${bashPath(repo)}/.git --work-tree=${bashPath(repo)} status`, "git --git-dir=.git log -1", "git -C .orchid/plans status"]) {
      expect(asOrchestrator(command), command).toEqual({ allow: true });
    }
    expect(asOrchestrator(`git -C ${bashPath(wt)} log --oneline`, true)).toEqual({ allow: true });
    expect(decidePermission("Bash", { command: "git -C . commit -qm x" }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt }, DEFAULT_CONFIG)).toEqual({ allow: true });
  });
});

// #164: other ways git writes into a protected place, judged in the same shared git check.
describe("git writes the check judges as writes (#164)", () => {
  function project() {
    const repo = tempRepo();
    git(repo, "init", "-q", "--bare", path.join(repo, ".orchid", "backup.git"));
    mkdirSync(path.join(repo, ".orchid", "plans"), { recursive: true });
    mkdirSync(path.join(repo, "src"));
    const wt = addWorktree(repo, "wt-164");
    return { repo, wt };
  }
  /** Each class, written with `$R` for the main checkout so a worker in its worktree names the same place. */
  const classes: Record<string, string[]> = {
    "an option naming an output path": [
      "git log -1 --format=x --output=$R/.git/config",
      "git log -1 --format=x --output $R/.git/config",
      "git diff --output=$R/.orchid/orchid.db",
      "git archive -o $R/.orchid/backup.git/config HEAD",
      "git archive --output=$R/.claude/settings.json HEAD",
      "git format-patch -o $R/.orchid/backup.git HEAD",
      "git format-patch --output-directory=$R/.orchid/run HEAD",
      "git bundle create $R/.orchid/backup.git/packed-refs HEAD",
      "git fast-export --export-marks=$R/.git/config HEAD",
      "git merge-file $R/.claude/settings.json a b",
      "git clone . $R/.orchid/x",
      "git init $R/.orchid/y",
      "git init --separate-git-dir=$R/.orchid/z here",
      "git worktree add $R/.orchid/w",
      "git checkout-index -a --prefix=$R/.orchid/run/",
      "git checkout-index --prefix=$R/.cla ude/settings.json",
    ],
    "a local push or fetch target": [
      "git push $R/.orchid/backup.git +HEAD:refs/heads/main",
      "git push file://$R/.orchid/backup.git +HEAD:refs/heads/main",
      "git push --repo=$R/.orchid/backup.git HEAD",
      "git push --recurse-submodules no $R/.orchid/backup.git HEAD",
      "git fetch $R/.orchid/backup.git",
      "git remote add b $R/.orchid/backup.git",
      "git remote set-url origin file://$R/.orchid/backup.git",
      "git -c remote.origin.url=$R/.orchid/backup.git push origin HEAD",
      "git -c url.$R/.orchid/backup.git.insteadOf=https://example.com/x push https://example.com/x HEAD",
    ],
    "core.worktree like --work-tree": [
      "git -c core.worktree=$R/.orchid/run checkout HEAD -- .",
      "git -c core.workTree=$R/.orchid/run status",
      "git -c core.worktree=../.orchid/run status",
      "git --config-env=core.worktree=SOMEVAR status",
      "git config core.worktree $R/.orchid/run",
    ],
    "turning off the planted-repository guard": ["git -c safe.bareRepository=all status", "git config --global safe.bareRepository all"],
    // #164 review: git reads unique prefixes, bundled short flags and attached values; so does the check.
    "an option spelled as git also reads it": [
      "git clone --upload-p='touch x; git-upload-pack' . other",
      "git init --sepa=$R/.orchid/z here",
      "git init --sepa $R/.orchid/z here",
      "git init --temp=/tmp/t here",
      "git clone --temp=/tmp/t . other",
      "git clone -q --sepa=$R/.orchid/z . other",
      "git checkout-index -a --pre=$R/.orchid/run/",
      "git format-patch --output-d=$R/.orchid/run HEAD",
      "git archive --out=$R/.orchid/backup.git/config HEAD",
      "git diff --outp=$R/.orchid/orchid.db",
      "git clone -ccore.fsmonitor='touch x' . other",
      "git clone -csafe.directory=* . other",
      "git clone --conf=core.hooksPath=/tmp/h . other",
      "git worktree add --track $R/.orchid/w side",
      "git worktree add --track -b nb $R/.orchid/w main",
      "git archive -vo $R/.orchid/backup.git/config HEAD",
      "git format-patch -qo $R/.orchid/run HEAD",
      "git format-patch -qo$R/.orchid/run HEAD",
      "git push --rep=$R/.orchid/backup.git HEAD",
      "git config --ty bool alias.z '!sh'",
      "git config --fil=$R/.orchid/backup.git/config user.name x",
    ],
    "a submodule added into a protected place": ["git submodule add https://example.com/x.git $R/.orchid/sub", "git submodule add --ref-format files https://example.com/x.git $R/.orchid/sub"],
    // #164 review: git's own options read as git reads them, and places resolved where git resolves them.
    "git's own options as git reads them": [
      "git --attr-source HEAD -c core.fsmonitor=./planted status",
      "git --attr-source HEAD -C $R/.orchid/backup.git update-ref -d refs/heads/x",
      "git --attr-source=HEAD -C $R/.orchid/backup.git update-ref -d refs/heads/x",
      "git --bogus -C $R/.orchid/backup.git update-ref -d refs/heads/x",
      "git -ccore.fsmonitor=x status",
      "git --git-dir=../.orchid/backup.git -C src update-ref -d refs/heads/x",
      "git --work-tree=../.orchid/run -C src checkout HEAD -- .",
      "git -C $R/.orchid/backup.git --bare -C $R update-ref -d refs/heads/x",
      "git --shallow-file $R/.orchid/orchid.db fetch --depth 1 origin",
    ],
    "a word that is not a git command": ["git co HEAD -- orchid.config.json", "git HEAD status"],
    "a subcommand that runs a program": ["git remote-ext x 'touch y'"],
    "a template folder set by config": ["git clone -c init.templateDir=/tmp/t . other", "git -c init.templateDir=/tmp/t init here", "git config --global init.templateDir /tmp/t"],
    "a file:// URL as git reads it": [
      "git push file://localhost$R/.orchid/backup.git HEAD",
      "git push file://otherhost$R/.orchid/backup.git HEAD",
      "git push file://$R/%2Eorchid/backup.git HEAD",
      "git fetch file:///$R/.orchid/backup.git",
    ],
    "exporting git's variables": [
      "declare -x GIT_DIR=$R/.orchid/backup.git; git update-ref refs/x HEAD",
      "typeset -x GIT_CONFIG_COUNT=1",
      "declare -gx GIT_EXTERNAL_DIFF=x",
      "local -x GIT_DIR=x",
      "declare +x ORCHID_ROLE",
      "set -a; GIT_DIR=$R/.orchid/backup.git; git update-ref refs/x HEAD",
      "set -o allexport",
    ],
  };
  const all = Object.values(classes).flat();

  it("refuses each class for the orchestrator, restricted and not, without asking", () => {
    const { repo } = project();
    for (const raw of all) {
      // Written with forward slashes, as an agent in Git Bash must: an unquoted `\` is an escape there.
      const command = raw.replaceAll("$R", bashPath(repo));
      for (const restricted of [false, true]) {
        const d = decidePermission("Bash", { command }, { root: repo, cwd: repo, restricted }, DEFAULT_CONFIG);
        expect(d, `${restricted ? "restricted " : ""}${command}`).toMatchObject({ allow: false });
        expect("ask" in d && d.ask, command).toBeFalsy();
      }
      expect(shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo }), command).toBeDefined();
    }
  });

  it("refuses each class for a worker, restricted and not", () => {
    const { repo, wt } = project();
    for (const raw of all) {
      const command = raw.replaceAll("$R", bashPath(repo));
      for (const restricted of [false, true]) {
        const d = decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt, restricted }, DEFAULT_CONFIG);
        expect(d, `${restricted ? "restricted " : ""}${command}`).toMatchObject({ allow: false });
      }
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeDefined();
    }
  });

  it("keeps ordinary git allowed", () => {
    const { repo, wt } = project();
    const ordinary = ["git status", "git log --oneline -3", "git diff HEAD", "git commit -qm x", "git push origin HEAD", "git push -u origin HEAD", "git fetch origin", "git fetch origin main", `git -C ${bashPath(wt)} status`, `git -C "${wt}" status`, `git -C '${wt}' log -1`, "git --git-dir=.git log -1", "git log -1 --output=notes/log.txt", "git format-patch -o patches HEAD", "git archive -o out.tar HEAD", "git bundle create b.bundle HEAD", "git remote add up https://example.com/x.git", "git remote add up git@example.com:x.git", `git -c core.worktree=${bashPath(wt)} status`, `git -c "core.worktree=${wt}" status`, "git clone https://example.com/x.git other",
      // Spellings the review's fixes must still allow.
      "git clone --bran main --depth 1 https://example.com/x.git other", "git clone -c core.autocrlf=false https://example.com/x.git other", "git format-patch -qo patches HEAD", "git archive --format=tar --prefix=x/ -o out.tar HEAD", "git checkout-index -a --prefix=out/", "git push --force-with-lease origin HEAD", "git fetch --depth 1 origin main", "git log --stat -p -1", "git diff --output=notes/d.txt", "git config --type bool --get core.bare", "git push https://example.com/x.git HEAD",
      // Git's own options that point it nowhere new.
      "git --no-pager log -1", "git --attr-source HEAD log -1", "git --attr-source=HEAD status", "git --no-optional-locks --literal-pathspecs status", "git --version", "git version", "git -c core.autocrlf=false status"];
    const sh = (command: string, kind: "orchestrator" | "worker") => shellAuthorityProblem(command, kind === "worker" ? { kind, root: repo, worktree: wt, cwd: wt } : { kind, root: repo, cwd: repo });
    for (const command of ordinary) {
      expect(sh(command, "worker"), `worker: ${command}`).toBeUndefined();
      // The orchestrator writes no working tree in the main checkout.
      if (!["git commit -qm x", "git checkout-index -a --prefix=out/"].includes(command)) expect(sh(command, "orchestrator"), `orchestrator: ${command}`).toBeUndefined();
      expect(decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt }, DEFAULT_CONFIG), command).toEqual({ allow: true });
    }
    // Shell builtins that export nothing of git's or Orchid's (whether a role may run them is the permission list's call).
    for (const command of ["declare -x FOO=1", "typeset -r X=1", "set -euo pipefail", "set +a", "set -o pipefail"]) {
      expect(sh(command, "worker"), command).toBeUndefined();
      expect(sh(command, "orchestrator"), command).toBeUndefined();
    }
  });
  // #180: Windows resolves a drive-relative path (`C:x`) against that drive's own current folder,
  // which Orchid never sees; Git Bash turns an unquoted `C:\Users\x` into one, `C:Usersx`. A write
  // there is refused on every OS, since the same words mean that on Windows.
  it("refuses a git write to a drive-relative path, and an unquoted backslash path that becomes one", () => {
    const { repo, wt } = project();
    const unplaced = [
      "git diff --output=C:x/.orchid/orchid.db",
      "git diff --output=C:\\Users\\x\\.orchid\\orchid.db",
      "git log -1 --output C:orchid.db",
      "git archive -o C:out.tar HEAD",
      "git format-patch -o C:patches HEAD",
      "git format-patch --output-directory=C:\\x\\.orchid\\run HEAD",
      "git fast-export --export-marks=C:marks HEAD",
      "git -C C:x status",
      "git -C C:\\Users\\x\\repo update-ref -d refs/heads/x",
      "git --git-dir=C:x.git log -1",
      "git --work-tree=C:x status",
      "git --shallow-file C:shallow fetch --depth 1 origin",
      "git init C:y",
      "git clone . C:other",
      "git worktree add C:w",
      "git push C:\\x\\.orchid\\backup.git HEAD",
      "git checkout-index -a --prefix=C:out/",
      "git checkout HEAD -- C:x",
      "git bundle create C:b.bundle HEAD",
    ];
    for (const command of unplaced) {
      expect(shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo }), `orchestrator: ${command}`).toMatch(/drive-relative/);
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), `worker: ${command}`).toMatch(/drive-relative/);
      expect(decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt, restricted: true }, DEFAULT_CONFIG), command).toMatchObject({ allow: false });
    }
    // Redirects and writers, and a drive letter in lower case.
    for (const command of ["echo x > C:x", "echo x > c:x", "cp a C:x", "tee C:x", "git diff --output=c:x", "git -C c:x status", "git fetch c:x.git"]) {
      expect(shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo }), `orchestrator: ${command}`).toMatch(/drive-relative/);
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), `worker: ${command}`).toMatch(/drive-relative/);
    }
    // `a:b` is ssh to host a elsewhere, but Git for Windows reads drive A: refused, saying so.
    expect(shellAuthorityProblem("git push a:b HEAD", { kind: "worker", root: repo, worktree: wt, cwd: wt })).toMatch(/one-letter host as a drive/);
    // Quoted, the backslashes stay; a commit message is no path.
    for (const command of [`git diff --output="notes\\d.txt"`, "git commit -qm C:fix", "git log --grep=C:x -1"]) {
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeUndefined();
    }
  });
});

// #183 review: Git for Windows reads a file:// URL's host (connect.c): a host that starts with a
// drive is part of the path (`file://C:x` is C:x), any other is a network path (`\\host\...`).
// The whole URL is percent-decoded first. Judged on every OS, refused when unclear.
describe("a file:// URL as Git for Windows reads its host (#180)", () => {
  it("refuses a drive in the host, an encoded one, a network host and the same URLs from config or a remote", () => {
    const repo = tempRepo();
    git(repo, "init", "-q", "--bare", path.join(repo, ".orchid", "backup.git"));
    const wt = addWorktree(repo, "wt-url");
    // A drive as the host naming the main checkout's .orchid: on Windows the repo path has one; elsewhere git drops the host.
    const driveHost = process.platform === "win32" ? `file://${bashPath(repo)}` : `file://D:${repo}`;
    const commands = [
      "git push file://C:.orchid/backup.git HEAD",
      "git fetch file://C:.orchid/backup.git",
      "git push file://c:.orchid/backup.git HEAD",
      "git push file://C%3a.orchid/backup.git HEAD",
      "git push file://C%3A%2Eorchid/backup.git HEAD",
      `git push ${driveHost}/.orchid/backup.git HEAD`,
      `git fetch ${driveHost}/.orchid/backup.git`,
      "git push file://localhost/C$/Users/x/repo/.orchid/backup.git HEAD",
      "git push file://server/share/x.git HEAD",
      "git -c remote.o.url=file://C:.orchid/backup.git push o HEAD",
      `git -c remote.o.url=${driveHost}/.orchid/backup.git push o HEAD`,
      "git -c remote.o.url=file://localhost/C$/x.git push o HEAD",
      "git remote add up file://C:.orchid/backup.git",
      "git remote add up file://localhost/C$/x.git",
      `git remote set-url origin ${driveHost}/.orchid/backup.git`,
    ];
    for (const command of commands) {
      expect(shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo }), `orchestrator: ${command}`).toBeDefined();
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), `worker: ${command}`).toBeDefined();
      for (const restricted of [false, true]) {
        expect(decidePermission("Bash", { command }, { root: repo, cwd: repo, restricted }, DEFAULT_CONFIG), `orchestrator: ${command}`).toMatchObject({ allow: false });
        expect(decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt, restricted }, DEFAULT_CONFIG), `worker: ${command}`).toMatchObject({ allow: false });
      }
    }
    expect(shellAuthorityProblem("git push file://localhost/x.git HEAD", { kind: "worker", root: repo, worktree: wt, cwd: wt })).toMatch(/network path/);
    // An ordinary local URL elsewhere, and other schemes, stay allowed.
    const other = tempDir();
    for (const command of [`git fetch file://${bashPath(other)}/x.git`, "git push https://example.com/x.git HEAD", "git remote add up https://example.com/x.git"]) {
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeUndefined();
    }
  });
});

// #183 review: url.<base>.insteadOf and pushInsteadOf rewrite the URL git opens, so a word Orchid
// reads as https becomes a local path git works in (`url./.insteadOf=https://x/`). No agent sets
// them, wherever config is set; the fd:: transport is refused like ext::.
describe("git URL rewriting and the fd:: transport (#180)", () => {
  it("refuses insteadOf and pushInsteadOf wherever config is set, and fd::, for both roles", () => {
    const repo = tempRepo();
    git(repo, "init", "-q", "--bare", path.join(repo, ".orchid", "backup.git"));
    const wt = addWorktree(repo, "wt-rewrite");
    const R = bashPath(repo).replace(/^\//, "");
    const commands = [
      `git -c url.file:///.insteadOf=https://x/ push https://x/${R}/.orchid/backup.git HEAD`,
      `git -c url./.insteadOf=https://x/ push https://x/${R}/.orchid/backup.git HEAD`,
      `git -c url./.pushInsteadOf=https://x/ push https://x/${R}/.orchid/backup.git HEAD`,
      `git -c url./.insteadOf=https://x/ fetch https://x/${R}/.orchid/backup.git`,
      `git -c remote.o.url=https://x/${R}/.orchid/backup.git -c url./.insteadOf=https://x/ push o HEAD`,
      "git -c url.file://.insteadOf=https://x/ push https://x/C:.orchid/backup.git HEAD",
      "git -c URL./.INSTEADOF=https://x/ status",
      "git -curl./.insteadOf=https://x/ status",
      "git --config-env=url./.insteadOf=SOMEVAR status",
      "git config url./.insteadOf https://x/",
      "git config --add url./.insteadOf https://x/",
      "git config --global url./.insteadOf https://x/",
      "git config --system url./.pushInsteadOf https://x/",
      "git config set url./.pushInsteadOf https://x/",
      "git config --replace-all url./.insteadOf https://x/",
      "git config --rename-section foo url./",
      "git config --copy-section foo url./",
      "git config copy-section foo URL./",
      "git clone -c url./.insteadOf=https://x/ https://x/r other",
      "git clone --config url./.insteadOf=https://x/ https://x/r other",
      "git clone --conf=url./.insteadOf=https://x/ https://x/r other",
      "git push fd::3 HEAD",
      "git fetch fd::0,1",
      "git -c remote.o.url=fd::3 push o HEAD",
      "git remote add up fd::3",
    ];
    for (const command of commands) {
      expect(shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo }), `orchestrator: ${command}`).toBeDefined();
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), `worker: ${command}`).toBeDefined();
      for (const restricted of [false, true]) {
        expect(decidePermission("Bash", { command }, { root: repo, cwd: repo, restricted }, DEFAULT_CONFIG), `orchestrator: ${command}`).toMatchObject({ allow: false });
        expect(decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt, restricted }, DEFAULT_CONFIG), `worker: ${command}`).toMatchObject({ allow: false });
      }
    }
    // Git's variables set the same config; reading it stays allowed.
    expect(decidePermission("Bash", { command: "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url./.insteadOf GIT_CONFIG_VALUE_0=https://x/ git push https://x/r HEAD" }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt }, DEFAULT_CONFIG)).toMatchObject({ allow: false });
    for (const command of ["git config --get url.x.insteadOf", "git config --get-regexp url"]) {
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeUndefined();
    }
  });
});

// #164 review: git commands that rewrite tracked files without naming them. checkout-index -a and
// --stdin write every file, as `git restore .` does. apply and am write whatever paths a patch names,
// which Orchid cannot read the way git does (quoted names, mail encodings, a file swapped after the
// check): agents may only report on a patch, and go on with an am session git already holds.
describe("git writing every tracked file, or a patch's files (#164)", () => {
  function project() {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"));
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "orchid.config.json"), "{}\n");
    writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
    writeFileSync(path.join(repo, "src", "a.ts"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "files");
    const wt = addWorktree(repo, "wt-tree");
    writeFileSync(path.join(wt, "ok.patch"), "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n");
    writeFileSync(path.join(wt, "mail.mbox"), "From 0 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n");
    return { repo, wt };
  }

  it("refuses a worker's checkout-index -a or --stdin", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of ["git checkout-index -a -f", "git checkout-index -fa", "git checkout-index --al -f", "git checkout-index -a", "echo orchid.config.json | git checkout-index -f --stdin"]) {
      expect(work(command), command).toBeDefined();
    }
  });

  it("refuses git apply and git am that would write a patch's files, whatever the patch names", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of [
      "git apply ok.patch",
      "git apply --index ok.patch",
      "git apply --cached ok.patch",
      "git apply -R ok.patch",
      "git apply < ok.patch",
      "cat ok.patch | git apply",
      "git apply -",
      // A report mode with an option that applies anyway, or turns the report off again (git 2.55).
      "git apply --check --apply ok.patch",
      "git apply --stat --app ok.patch",
      "git apply --check --no-check ok.patch",
      "git apply --numstat --no-n ok.patch",
      "git apply --stat --index ok.patch",
      "git apply --check --cached ok.patch",
      "git apply --check -3 ok.patch",
      "git apply --check --3way ok.patch",
      "git apply --check --reject ok.patch",
      "git apply --check -N ok.patch",
      "git apply --summary --build-fake-ancestor=fa ok.patch",
      "git am mail.mbox",
      "git am < mail.mbox",
      "git am -3 mail.mbox",
      "git am --patch-format=stgit-series mail.mbox",
      "git am --retry",
      "git am --continue --directory=.claude",
      "git am",
    ]) {
      expect(work(command), command).toMatch(/git apply\/am can write any file a patch names; apply the change with the edit tools instead/);
    }
  });

  it("keeps patch reports, am's session steps and the everyday forms allowed for a worker", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    // What these write comes from commits: a protected change on a branch waits for the owner at landing.
    // am's session lives in .git/rebase-apply, which no agent may write, so going on with it applies
    // only what git put there.
    for (const command of [
      "git checkout-index -f -- src/a.ts",
      "git checkout-index -a --prefix=out/",
      "git apply --check ok.patch",
      "git apply --stat < ok.patch",
      "git apply --numstat --summary ok.patch",
      "git apply -R --check -p1 ok.patch",
      "git am --show-current-patch",
      "git am --show-current-patch=diff",
      "git am --abort",
      "git am --quit",
      "git am --continue",
      "git am --skip",
      "git am -r",
      "git merge main",
      "git reset --hard HEAD~1",
      "git stash pop",
      "git cherry-pick main",
      "git pull",
    ]) {
      expect(work(command), command).toBeUndefined();
    }
    // The session git keeps for am is under .git, in the worktree's own git folder too.
    for (const command of ["echo x > .git/rebase-apply/0001", `echo x > ${bashPath(path.join(repo, ".git", "worktrees", "wt-tree", "rebase-apply", "0001"))}`]) {
      expect(work(command), command).toMatch(/Agents do not edit \.git/);
    }
  });
});

describe("a .git folder under another spelling is .git where the file system folds names (#164)", () => {
  const as = (platform: NodeJS.Platform, run: () => void) => {
    const was = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, "platform", was);
    }
  };
  const scope = { kind: "worker" as const, root: "/nowhere/repo" };
  const variants = ["sub/.GIT/config", "sub/.Git/hooks/pre-commit", ".ORCHID/orchid.db", "sub/.Claude/Settings.json", "Orchid.Config.JSON"];
  const windowsOnly = ["sub/.git./config", "sub/.git /config", "sub/.git::$INDEX_ALLOCATION/config", "orchid.config.json::$DATA"];

  it("refuses them on Windows and macOS, by name, whatever the case", () => {
    for (const platform of ["win32", "darwin"] as const) {
      as(platform, () => {
        for (const rel of variants) expect(shellWriteProblem(rel, scope), `${platform} ${rel}`).toBeDefined();
      });
    }
  });

  it("refuses a trailing dot, space or NTFS stream name on Windows", () => {
    as("win32", () => {
      for (const rel of windowsOnly) expect(shellWriteProblem(rel, scope), rel).toBeDefined();
    });
  });

  it("keeps another case a distinct name on Linux, where git ignores it", () => {
    as("linux", () => {
      expect(shellWriteProblem("sub/.GIT/config", scope)).toBeUndefined();
    });
  });

  it("holds `.git.` and `.git ` as .git on Linux too: a .git file can name them (PR #283 review)", () => {
    as("linux", () => {
      for (const rel of ["sub/.git./config", "sub/.git /config", ".git  /HEAD"]) expect(shellWriteProblem(rel, scope), rel).toMatch(/Agents do not edit \.git/);
    });
  });
});

// #164 review: what git reads from the environment and its config to find programs, and git-lfs.
describe("git pointed at planted config or programs, and git lfs (#164)", () => {
  function project() {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), "{}\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "config");
    const wt = addWorktree(repo, "wt-env");
    return { repo, wt };
  }
  const as = (platform: NodeJS.Platform, run: () => void) => {
    const was = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, "platform", was);
    }
  };

  it("refuses git with a variable that points it at other config or another program", () => {
    const { repo, wt } = project();
    for (const kind of ["worker", "orchestrator"] as const) {
      const sh = (command: string) => shellAuthorityProblem(command, { kind, root: repo, worktree: kind === "worker" ? wt : undefined, cwd: kind === "worker" ? wt : repo });
      for (const command of [
        "HOME=$PWD/h git status",
        "XDG_CONFIG_HOME=$PWD/x git status",
        "PATH=$PWD/bin:$PATH git fetch",
        "EDITOR=./evil git commit",
        "VISUAL=./evil git commit",
        "PAGER=./evil git log",
        "SSH_ASKPASS=./evil git push",
        "GIT_SSH_COMMAND=./evil git push",
        "GIT_SEQUENCE_EDITOR=./evil git rebase -i HEAD~1",
        "env HOME=$PWD/h git status",
        "env -C . PATH=$PWD/bin git status",
        "timeout 5 env EDITOR=./evil git commit",
        "sh -c 'HOME=h git status'",
        // A bare assignment changes a variable the shell already exports.
        "HOME=$PWD/h; git status",
        "PATH=$PWD/bin:$PATH && git fetch",
        "export HOME=$PWD/h; git status",
        "export PATH=$PWD/bin:$PATH && git status",
        "declare -x EDITOR=./evil; git commit",
        "git status; export PAGER=./evil",
      ]) {
        expect(sh(command), `${kind}: ${command}`).toMatch(/Run git without it|Leave them as they are|separate command|Run git directly/);
      }
      // Other programs keep their own variables.
      for (const command of ["PATH=/usr/local/bin:$PATH ls", "HOME=/tmp ls", "export EDITOR=vim; ls", "EDITOR=vim; echo x"]) expect(sh(command), `${kind}: ${command}`).toBeUndefined();
    }
  });

  // Every way bash assigns, unsets or exports a variable, with git on the line and without (#164 review).
  const assigns = [
    "declare PATH=$PWD/bin:$PATH",
    "declare -g HOME=$PWD/h",
    "typeset PATH=$PWD/bin:$PATH",
    "readonly PATH=$PWD/bin:$PATH",
    "local PATH=$PWD/bin",
    "export PATH=$PWD/bin:$PATH",
    "declare -n r=PATH; r=$PWD/bin",
    "printf -v PATH %s $PWD/bin",
    "printf -vPATH %s $PWD/bin",
    "read PATH <<< $PWD/bin",
    "read -r x HOME <<< 'a b'",
    "read -ra PATH <<< $PWD/bin",
    "read -a PATH <<< $PWD/bin",
    "IFS= read -d '' -r EDITOR <<< ./evil",
    "mapfile PATH <<< $PWD/bin",
    "mapfile -t PATH <<< $PWD/bin",
    "readarray -t HOME <<< $PWD/h",
    "let PATH=1",
    "let 'HOME = 1'",
    "((HOME=1))",
    "(( PATH = 1 ))",
    "((PATH++))",
    "echo $((HOME=1))",
    "echo $[HOME=1]",
    ": ${XDG_CONFIG_HOME:=$PWD/x}",
    "unset HOME",
    "unset -v PATH",
    "PATH[0]=$PWD/bin",
    "PATH+=:$PWD/bin",
    "for PATH in $PWD/bin; do :; done",
    "select PATH in $PWD/bin; do break; done",
    "getopts a: HOME",
    "function f { local PATH=$PWD/bin; }",
    "GIT_SSH_COMMAND=./evil",
    "declare GIT_SSH_COMMAND=./evil",
    "printf -v GIT_DIR %s x",
  ];

  it("refuses every assignment form of git's variables on a line that runs git, and allows it without git", () => {
    const { repo, wt } = project();
    for (const kind of ["worker", "orchestrator"] as const) {
      const sh = (command: string) => shellAuthorityProblem(command, { kind, root: repo, worktree: kind === "worker" ? wt : undefined, cwd: kind === "worker" ? wt : repo });
      for (const a of assigns) {
        expect(sh(`${a}; git fetch origin`), `${kind}: ${a}; git fetch origin`).toMatch(/Run git without it|Leave them as they are|separate command|Run git directly/);
        expect(sh(`${a}\ngit status`), `${kind}: ${a} (newline) git status`).toMatch(/Run git without it|Leave them as they are|separate command|Run git directly/);
      }
      expect(sh("function f { local PATH=$PWD/bin; git fetch origin; }; f"), kind).toMatch(/separate command/);
      for (const a of assigns.filter((x) => !/GIT_|unset/.test(x))) expect(sh(`${a}; npm test`), `${kind}: ${a}; npm test`).toBeUndefined();
      for (const command of ["PATH=x; npm test", "PATH=$PATH:./node_modules/.bin npm test", "GIT_FOO=1; npm test", "GIT_DIR=x npm test"]) {
        expect(sh(command), `${kind}: ${command}`).toBeUndefined();
      }
      // A line that runs git sets no variables at all (round 8), lowercase ones included.
      for (const command of ["declare -p PATH; git status", "read -r line <<< x; git status", "let n=1; git status", "(( n = 1 )); git status", "printf -v out %s x; git status", "for f in a b; do git status; done"]) {
        expect(sh(command), `${kind}: ${command}`).toBeDefined();
      }
    }
  });

  it("refuses config that runs a shell command or names a file git writes: imap.tunnel, trace2 targets", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of [
      "git -c imap.tunnel='sh -c x' imap-send",
      "git config imap.tunnel 'sh -c x'",
      "git -c trace2.eventTarget=.git/hooks/pre-commit status",
      "git -c trace2.normalTarget=/tmp/x status",
      "git -c trace2.perfTarget=af_unix:/tmp/s status",
      "git config --global trace2.eventTarget /tmp/x",
    ]) {
      expect(work(command), command).toMatch(/program|file/);
    }
  });

  it("judges credential-store --file as a file git writes", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    expect(work("git credential-store --file=orchid.config.json store")).toMatch(/protected file|writes/);
    expect(work("git credential-store --file .git/config store")).toBeDefined();
    expect(work("git credential-store --file=creds.txt get")).toBeUndefined();
  });

  it("reads variable names as Windows does: case-insensitively", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    as("win32", () => {
      for (const command of ["git_dir=x git status", "Git_Ssh_Command=x git push", "Path=$PWD/bin git status", "home=h git status", "export git_dir=x", "export Path=bin; git status"]) {
        expect(work(command), command).toBeDefined();
      }
    });
  });

  it("refuses config keys that name a program git runs or a file it writes", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of [
      "git -c submodule.x.update='!sh evil' submodule update",
      "git -c lfs.customtransfer.x.path=evil lfs pull",
      "git -c lfs.extension.x.clean=evil add .",
      "git -c lfs.standalonetransferagent=x lfs fetch",
      "git -c help.browser=evil help -w log",
      "git -c http.cookieFile=out fetch",
      "git -c http.https://x.cookiefile=out fetch",
      "git config submodule.x.update '!sh evil'",
    ]) {
      expect(work(command), command).toMatch(/program/);
    }
  });

  it("refuses git grep's pager in every spelling git reads", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of ["git grep -iOsh pat", "git grep --open=sh pat", "git grep -O pat", "git grep --open-files-in-pager pat"]) expect(work(command), command).toMatch(/runs a program/);
    expect(work("git grep -in pat")).toBeUndefined();
  });

  it("allows git lfs's reads, judges its tree writes like checkout, and refuses the rest", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    const orch = (command: string) => shellAuthorityProblem(command, { kind: "orchestrator", root: repo, cwd: repo });
    const reads = ["git lfs env", "git lfs ls-files", "git lfs status", "git lfs logs last", "git lfs version", "git lfs pointer --file=a.bin", "git lfs track", "git lfs lock a.bin", "git lfs locks", "git lfs unlock a.bin"];
    const writes = ["git lfs pull", "git lfs fetch origin", "git lfs checkout src", "git lfs track '*.psd'", "git lfs untrack '*.psd'"];
    for (const command of [...reads, ...writes]) expect(work(command), command).toBeUndefined();
    for (const command of reads) expect(orch(command), command).toBeUndefined();
    // They write the working tree (or .gitattributes): not in the owner's main checkout.
    for (const command of writes) expect(orch(command), command).toMatch(/main checkout/);
    expect(work("git lfs checkout orchid.config.json")).toMatch(/protected file/);
    expect(work(`git lfs fetch ${bashPath(path.join(repo, ".orchid", "backup.git"))}`)).toBeDefined();
    for (const command of ["git lfs install", "git lfs uninstall", "git lfs update --force", "git lfs migrate import --everything", "git lfs ext", "git lfs post-checkout a b 1", "git lfs pre-push origin", "git lfs filter-process", "git lfs smudge", "git lfs bogus", "git lfs", "git lfs --version"]) {
      expect(work(command), command).toMatch(/git lfs/);
    }
    // Other unknown subcommands and aliases stay refused.
    expect(work("git bogus")).toMatch(/not a git command/);
  });
});
