import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { branchCreditLines } from "../../src/attribution/attribution.js";
import { branchFiles } from "../../src/bugs/bugs.js";
import { addedLines } from "../../src/checks/checks.js";
import { loadConfig } from "../../src/config.js";
import { touchedWithoutDocs } from "../../src/docs/docs.js";
import { changes, commitAt, commits, isAncestor, mergeBase, setGateReadTimeout, trackedFiles } from "../../src/git/gate-read.js";
import { identityFindings } from "../../src/identity/identity.js";
import { changedPromiseDocs } from "../../src/ledger/selfcheck.js";
import { changedTests } from "../../src/ledger/spec.js";
import { commentFindings } from "../../src/maintenance/comments.js";
import { branchChanges } from "../../src/maintenance/diff.js";
import { modularityFindings } from "../../src/maintenance/modularity.js";
import { HealthReadError, touchedScopes } from "../../src/maintenance/ratchet.js";
import { runStandards } from "../../src/maintenance/standards.js";
import { changedAgainstBase, unknownChanges } from "../../src/streams/pre-merge.js";
import { fileUrl } from "./local-url.js";
import { dropObject, git, tempDir, tempRepo, testProject } from "../helpers.js";
import { gitState, readGitState } from "../../src/git/git-state.js";
import { checkMove } from "../../src/ledger/gates.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { landsOnBase } from "../../src/streams/landing.js";
import { gitIndex } from "../../src/archive/case-collision.js";
import { agentConfig, agentConfigValues, agentGitWhere } from "../../src/git/agent-git.js";

/**
 * Each way a git read fails makes each gate that reads git say it can't tell, never "nothing
 * changed" (#322, #307): a bad base ref (to a missing object, garbage, unreadable), a shallow
 * clone, a damaged object, git missing from PATH, a timeout, and a log that alone fails. Git reads
 * a garbage or unreadable ref as missing and a shallow clone's cut history as "no common
 * ancestor": an answer is taken only once Orchid has proven it (#322 review). An index.lock another git holds stops no read here: the gates still see
 * the branch's real changes. Each probe returns the gate's "can't tell" text, or undefined.
 */

const write = (repo: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};

/** Each test repository's branch head, read before a test takes git away. */
const heads = new Map<string, string>();
/** Each test repository's ledger, opened before a test takes git away. */
const ledgers = new Map<string, ReturnType<typeof testProject>["ledger"]>();

/** main with one commit; HEAD on a branch that adds code, a test and a doc in one commit. */
function branchRepo(): string {
  const repo = tempRepo();
  write(repo, "orchid.config.json", JSON.stringify({ standards: ["conventional-commits"], attribution: { claude: false, orchid: true }, merge: { base: "main" } }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "chore: config");
  git(repo, "checkout", "-q", "-b", "feat/x");
  write(repo, "src/a.ts", "export const a = 1;\n// TODO: later\n");
  write(repo, "test/a.test.ts", "it('AC-1', () => {});\n");
  write(repo, "docs/guide/a.md", "# A\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feat: a");
  heads.set(repo, git(repo, "rev-parse", "HEAD"));
  ledgers.set(repo, testProject(repo).ledger);
  return repo;
}

/** branchRepo's branch, cloned one commit deep: main and the branch each without history. */
function shallowRepo(): string {
  const from = branchRepo();
  const repo = path.join(tempDir(), "shallow");
  git(path.dirname(repo), "clone", "-q", "--depth", "1", "--no-single-branch", fileUrl(from), repo);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  git(repo, "checkout", "-q", "feat/x");
  git(repo, "branch", "-q", "main", "origin/main");
  heads.set(repo, git(repo, "rev-parse", "HEAD"));
  ledgers.set(repo, testProject(repo).ledger);
  return repo;
}

type Probe = (repo: string) => string | undefined;
const why = (r: { ok: boolean; why?: string }) => (r.ok ? undefined : r.why);

/** Every gate that reads what a branch changes, by the reader it decides on. */
const PROBES: Record<string, Probe> = {
  "regression test (bugs)": (repo) => branchFiles(repo, "main").problem,
  "self-check's changed docs": (repo) => changedPromiseDocs(repo, "main").problem,
  identity: (repo) => identityFindings(ledgers.get(repo)!, loadConfig(repo), repo, "main").problem,
  "docs touched": (repo) => touchedWithoutDocs(repo, [{ name: "a", code: ["src/**"], docs: ["docs/guide/a.md"] }], "main").find((f) => /can't tell/.test(f.message))?.message,
  acceptance: (repo) => {
    const r = changedTests(repo, "main");
    return r && !r.ok ? r.why : undefined;
  },
  ratchet: (repo) => {
    try {
      touchedScopes(repo, {}, "main");
      return undefined;
    } catch (err) {
      if (!(err instanceof HealthReadError)) throw err;
      return err.message;
    }
  },
  comments: (repo) => commentFindings(repo, 0.5, "main").find((f) => f.kind === "unreadable")?.message,
  modularity: (repo) => modularityFindings(repo, { areas: [], window: 3, decided: () => true, base: "main" }).find((f) => f.kind === "unreadable")?.message,
  attribution: (repo) => {
    const r = branchCreditLines(repo, { claude: false, orchid: true }, "main");
    return r.ok ? undefined : r.why;
  },
  "conventional commits": (repo) => runStandards(repo, loadConfig(repo)).find((f) => /can't check/.test(f.message))?.message,
  "orchid check": (repo) => addedLines(repo, "main").problem?.why,
  "pre-merge hold": (repo) => {
    const head = heads.get(repo)!;
    return unknownChanges(loadConfig(repo), head, changedAgainstBase(repo, loadConfig(repo), head))?.why;
  },
};

const restore: (() => void)[] = [];
afterEach(() => {
  for (const r of restore.splice(0)) r();
});

/** Run with PATH set to `dirs` alone (git's own folder kept out unless given). */
function withPath(dirs: string[]): void {
  const was = process.env.PATH;
  process.env.PATH = dirs.join(path.delimiter);
  restore.push(() => (process.env.PATH = was));
}

/** A `git` on PATH that stops on the subcommands named (sleeps, or fails with git's own words) and runs the real git otherwise. */
function fakeGit(behaviour: "sleep" | "fail", subcommands: string[]): string {
  const real = git(tempDir(), "--exec-path").trim();
  const dir = tempDir();
  const file = path.join(dir, "git");
  const act = behaviour === "sleep" ? "exec sleep 30" : `echo "fatal: bad object 1111111111111111111111111111111111111111" >&2; exit 128`;
  writeFileSync(
    file,
    `#!/bin/sh\nfor a in "$@"; do case "$a" in ${subcommands.join("|")}) ${act};; diff-tree|diff-index|log|merge-base|ls-files|ls-tree|rev-parse|rev-list|cat-file|config|for-each-ref|symbolic-ref) break;; esac; done\nexec "${path.join(real, "git")}" "$@"\n`,
  );
  chmodSync(file, 0o755);
  return dir;
}

describe("a failed git read makes every gate say it can't tell (#322, #307)", () => {
  it("reads a healthy branch: no gate says it can't tell, and the changes are seen", () => {
    const repo = branchRepo();
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toBeUndefined();
    expect(branchFiles(repo, "main").files?.sort()).toEqual(["docs/guide/a.md", "src/a.ts", "test/a.test.ts"]);
  });

  it("a base ref that names a missing object: every gate says why, none reads 'no base'", () => {
    const repo = branchRepo();
    writeFileSync(path.join(repo, ".git", "refs", "heads", "main"), `${"1".repeat(40)}\n`);
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git could not read|can't/);
    expect(mergeBase(repo, ["refs/heads/main"])).toMatchObject({ ok: false, kind: "error" });
  });

  it("a base ref holding garbage: git reads it as missing, and every gate says why, none reads 'no base'", () => {
    const repo = branchRepo();
    writeFileSync(path.join(repo, ".git", "refs", "heads", "main"), "not a commit\n");
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git could not read|can't/);
    expect(commitAt(repo, "refs/heads/main")).toMatchObject({ ok: false, why: expect.stringContaining("refs/heads/main") });
    expect(mergeBase(repo, ["refs/heads/main"]).ok).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a base ref git can't read: every gate says why, none reads 'no base'", () => {
    const repo = branchRepo();
    const ref = path.join(repo, ".git", "refs", "heads", "main");
    chmodSync(ref, 0o000);
    restore.push(() => chmodSync(ref, 0o644));
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git could not read|can't/);
    expect(commitAt(repo, "refs/heads/main").ok).toBe(false);
  });

  it("a base ref only in packed-refs that git can't read: not 'no base'", () => {
    const repo = branchRepo();
    rmSync(path.join(repo, ".git", "refs", "heads", "main"));
    writeFileSync(path.join(repo, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\nnot-a-sha refs/heads/main\n`);
    expect(commitAt(repo, "refs/heads/main").ok).toBe(false);
    expect(mergeBase(repo, ["refs/heads/main"]).ok).toBe(false);
  });

  it("a base ref that is a folder: not 'no base', and the reason says what is there", () => {
    const repo = branchRepo();
    rmSync(path.join(repo, ".git", "refs", "heads", "main"));
    mkdirSync(path.join(repo, ".git", "refs", "heads", "main", "x"), { recursive: true });
    expect(commitAt(repo, "refs/heads/main")).toMatchObject({ ok: false, why: expect.stringContaining("is a folder") });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a reftable repository whose tables git can't read: not 'no base'; readable, a truly absent ref still is", () => {
    const repo = path.join(tempDir(), "rt");
    git(path.dirname(repo), "init", "-q", "--ref-format=reftable", "-b", "main", repo);
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "T");
    git(repo, "commit", "-q", "--allow-empty", "-m", "chore: a");
    git(repo, "checkout", "-q", "-b", "feat/x");
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: b");
    expect(commitAt(repo, "refs/heads/nothing-here")).toEqual({ ok: true, out: undefined });
    const found = mergeBase(repo, ["refs/heads/main"]);
    expect(found.ok && found.out).toBeTruthy();
    const stack = path.join(repo, ".git", "reftable");
    const tables = readdirSync(stack).filter((f) => f.endsWith(".ref"));
    for (const t of tables) chmodSync(path.join(stack, t), 0o000);
    restore.push(() => tables.forEach((t) => chmodSync(path.join(stack, t), 0o644)));
    expect(commitAt(repo, "refs/heads/main")).toMatchObject({ ok: false, why: expect.stringContaining("ref table") });
    expect(mergeBase(repo, ["refs/heads/main"]).ok).toBe(false);
  });

  it("a base that is truly absent is still 'no base': nothing of it on disk", () => {
    const repo = branchRepo();
    expect(commitAt(repo, "refs/heads/nothing-here")).toEqual({ ok: true, out: undefined });
    expect(mergeBase(repo, ["refs/remotes/origin/main", "refs/heads/nothing-here"])).toEqual({ ok: true, out: undefined });
    expect(commitAt(repo, `${git(repo, "rev-list", "--max-parents=0", "HEAD")}^1`)).toEqual({ ok: true, out: undefined });
  });

  it("a shallow clone, where git sees no common ancestor: every gate says why, none reads 'no base'", () => {
    const repo = shallowRepo();
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/shallow clone/);
    expect(mergeBase(repo, ["refs/heads/main"])).toMatchObject({ ok: false, why: expect.stringContaining("shallow clone") });
    expect(isAncestor(repo, "HEAD", "main").ok).toBe(false);
  });

  it("a damaged object (the branch's own commit gone): every gate says why", () => {
    const repo = branchRepo();
    dropObject(repo, "HEAD");
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toBeDefined();
  });

  it("a damaged tree, where the branch point is still found and only the diff fails", () => {
    const repo = branchRepo();
    dropObject(repo, "HEAD^{tree}");
    // The log needs only commits: attribution and the commit standard still read it (covered by the log-only case below).
    // The gates that compare the branch's commit (not the checkout, which git reads from the index).
    for (const gate of ["regression test (bugs)", "self-check's changed docs", "identity", "docs touched", "pre-merge hold"]) expect(PROBES[gate]!(repo), gate).toBeDefined();
    expect(changes(repo, git(repo, "rev-parse", "main"), "HEAD").ok).toBe(false);
  });

  it("git missing from PATH: every gate says git isn't there", () => {
    const repo = branchRepo();
    expect(gitIndex(repo)).toContain("src/a.ts");
    withPath([tempDir()]);
    // The case-collision refusal can't check, so it stops, never "nothing tracked".
    expect(() => gitIndex(repo)).toThrow(/can't check for case-only name collisions/);
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git is not installed, or not on PATH/);
    expect(trackedFiles(repo)).toMatchObject({ ok: false, kind: "missing" });
  });

  it.skipIf(process.platform === "win32")("a git that never answers: every gate gives up at the timeout and says so", () => {
    const repo = branchRepo();
    withPath([fakeGit("sleep", ["merge-base", "diff-tree", "diff-index", "log", "ls-files"]), "/usr/bin", "/bin"]);
    restore.push(setGateReadTimeout(400));
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toMatch(/git took longer than/);
    expect(commits(repo, undefined, "HEAD")).toMatchObject({ ok: false, kind: "timeout" });
  });

  it.skipIf(process.platform === "win32")("a log that alone fails: attribution and the commit standard say so, never 'no credit lines' (#307)", () => {
    const repo = branchRepo();
    git(repo, "commit", "-q", "--allow-empty", "-m", "feat: b\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    heads.set(repo, git(repo, "rev-parse", "HEAD"));
    expect(branchCreditLines(repo, { claude: false, orchid: true }, "main")).toMatchObject({ ok: true, out: [{ switch: "claude" }] });
    withPath([fakeGit("fail", ["log"]), "/usr/bin", "/bin"]);
    expect(PROBES.attribution!(repo)).toMatch(/git could not read the commits this branch adds/);
    expect(PROBES["conventional commits"]!(repo)).toMatch(/can't check this branch's commit messages/);
  });

  it("a damaged index: git finds the commit but can't say whether the tree is clean, and the evidence gate refuses", () => {
    const repo = branchRepo();
    const index = readFileSync(path.join(repo, ".git", "index"));
    writeFileSync(path.join(repo, ".git", "index"), "not an index");
    const state = gitState(repo);
    const read = readGitState(repo);
    // The gate is judged on that answer; the index comes back so the other gates can read the checkout.
    writeFileSync(path.join(repo, ".git", "index"), index);
    expect(state).toMatchObject({ commit: heads.get(repo) });
    expect(state.clean).toBeUndefined();
    expect(state.problem).toMatch(/uncommitted changes/);
    expect(read).toMatchObject({ ok: false, why: expect.stringContaining("uncommitted changes") });
    const ledger = ledgers.get(repo)!;
    ledger.addTask({ id: "T9", title: "x", status: "verifying" });
    ledger.finishRun(ledger.startRun({ task_id: "T9", kind: "test", command: "npm test", cwd: repo, commit_sha: heads.get(repo)!, clean: true }).id, 0, 1);
    const ctx = { ledger, orchidDir: path.join(repo, ".orchid"), root: repo, config: DEFAULT_CONFIG, git: () => read };
    expect(checkMove(ctx, ledger.getTask("T9")!, "done")).toMatchObject({ ok: false, gate: "evidence", reason: expect.stringContaining("uncommitted changes") });
    // The same task, with git able to say the tree is clean, passes the evidence gate.
    expect(checkMove({ ...ctx, git: readGitState }, ledger.getTask("T9")!, "done").gate).not.toBe("evidence");
  });

  it("the landing check refuses a push in a repository whose git config it can't read, never reading it as 'not set'", () => {
    const repo = branchRepo();
    expect(landsOnBase("git push", repo, "main", "origin", { repo })).toBeUndefined();
    expect(agentConfig(agentGitWhere(repo, [], {}), "push.default")).toEqual({ ok: true, out: undefined });
    writeFileSync(path.join(repo, ".git", "config"), "[core\n\tbroken");
    expect(landsOnBase("git push", repo, "main", "origin", { repo })).toBeDefined();
    expect(agentConfig(agentGitWhere(repo, [], {}), "push.default")).toMatchObject({ ok: false, why: expect.stringContaining("push.default") });
    expect(agentConfigValues(agentGitWhere(repo, [], {}), "remote.origin.push").ok).toBe(false);
  });

  it("an index.lock another git holds stops no read: the gates still see the branch's changes", () => {
    const repo = branchRepo();
    write(repo, ".git/index.lock", "");
    for (const [gate, probe] of Object.entries(PROBES)) expect(probe(repo), gate).toBeUndefined();
    expect(branchFiles(repo, "main").files?.sort()).toEqual(["docs/guide/a.md", "src/a.ts", "test/a.test.ts"]);
    expect(changedTests(repo, "main")).toEqual({ ok: true, out: ["test/a.test.ts"] });
    rmSync(path.join(repo, ".git", "index.lock"));
  });
});
