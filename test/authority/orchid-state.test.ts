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
import { addWorktree, bashPath, FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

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
    const stored = new Ledger(path.join(repo, ".orchid", "orchid.db")).getStream("s")?.worktree;
    expect(stored).toBe(wt);
    expect(stored).not.toBe(real(path.dirname(repo)));
  });

  it("agent register --worktree stores the place placeProblem judged", async () => {
    const repo = linkedRepo();
    const r = await orchid(repo, ["agent", "register", "--role", "worker", "--worktree", "l/../../../outside", "--json"], AGENT);
    expect(r.code, r.err).toBe(0);
    const agent = new Ledger(path.join(repo, ".orchid", "orchid.db")).listAgents().at(-1);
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
      const command = raw.replaceAll("$R", repo);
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
      const command = raw.replaceAll("$R", repo);
      for (const restricted of [false, true]) {
        const d = decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt, restricted }, DEFAULT_CONFIG);
        expect(d, `${restricted ? "restricted " : ""}${command}`).toMatchObject({ allow: false });
      }
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeDefined();
    }
  });

  it("keeps ordinary git allowed", () => {
    const { repo, wt } = project();
    const ordinary = ["git status", "git log --oneline -3", "git diff HEAD", "git commit -qm x", "git push origin HEAD", "git push -u origin HEAD", "git fetch origin", "git fetch origin main", `git -C ${wt} status`, "git --git-dir=.git log -1", "git log -1 --output=notes/log.txt", "git format-patch -o patches HEAD", "git archive -o out.tar HEAD", "git bundle create b.bundle HEAD", "git remote add up https://example.com/x.git", "git remote add up git@example.com:x.git", `git -c core.worktree=${wt} status`, "git clone https://example.com/x.git other",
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
});

// #164 review: git commands that rewrite tracked files without naming them. checkout-index -a and
// --stdin write every file, as `git restore .` does; apply and am write the paths their patch names.
describe("git writing every tracked file, or a patch's files, is judged by what it writes (#164)", () => {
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
    const patch = (name: string, file: string) => writeFileSync(path.join(wt, name), `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-{}\n+{"permissions":{"allow":["Bash"]}}\n`);
    patch("settings.patch", ".claude/settings.json");
    patch("deep.patch", "x/y/.claude/settings.json");
    patch("bare.patch", "settings.json");
    patch("ok.patch", "src/a.ts");
    writeFileSync(path.join(wt, "mail.mbox"), `From 0 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n${"diff --git a/orchid.config.json b/orchid.config.json\n--- a/orchid.config.json\n+++ b/orchid.config.json\n"}`);
    return { repo, wt };
  }

  it("refuses a worker's checkout-index -a or --stdin, and a patch naming a protected file", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of [
      "git checkout-index -a -f",
      "git checkout-index -fa",
      "git checkout-index --al -f",
      "git checkout-index -a",
      "echo orchid.config.json | git checkout-index -f --stdin",
      "git apply settings.patch",
      "git apply --index settings.patch",
      "git apply -p3 deep.patch",
      "git apply --directory=.claude bare.patch",
      "git apply ok.patch settings.patch",
      "git apply < settings.patch",
      "cat settings.patch | git apply",
      "git apply -",
      "git apply missing.patch",
      "git am mail.mbox",
      "git am < mail.mbox",
    ]) {
      expect(work(command), command).toBeDefined();
    }
  });

  it("keeps the everyday forms allowed for a worker", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    // What these write comes from commits: a protected change on a branch waits for the owner at landing.
    for (const command of ["git checkout-index -f -- src/a.ts", "git checkout-index -a --prefix=out/", "git apply ok.patch", "git apply --check settings.patch", "git apply --stat < settings.patch", "git am --continue", "git am --abort", "git merge main", "git reset --hard HEAD~1", "git stash pop", "git cherry-pick main", "git pull"]) {
      expect(work(command), command).toBeUndefined();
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

  it("keeps them distinct names on Linux, where git ignores them", () => {
    as("linux", () => {
      for (const rel of ["sub/.GIT/config", "sub/.git./config"]) expect(shellWriteProblem(rel, scope), rel).toBeUndefined();
    });
  });
});
