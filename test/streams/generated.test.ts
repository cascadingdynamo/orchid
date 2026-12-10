import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import type { GeneratedRule } from "../../src/config.js";
import { runGit } from "../../src/git/daemon-git.js";
import { regenerateConflicts, regenerateOnly, restoreHint, type RegenerateDeps } from "../../src/streams/generated.js";
import { git, tempDir, tempRepo, testEnv, testProject, testQueue } from "../helpers.js";

/**
 * Class: a generated file committed where parallel changes collide (#339 P8). A merge whose
 * conflicts are all in declared generated paths is resolved by rebuilding them, never by hand; one
 * conflict anywhere else is not regenerate-only and stays the agent's.
 *
 * Every case runs in a real stream worktree inside the project's agent area
 * (`<root>-worktrees/<name>`), where Orchid's git runs only the subcommands checked for agents'
 * places: a resolution that works only in a plain checkout fails here.
 */
const DIST: GeneratedRule = { paths: ["dist/**"], command: "build" };

/** The "build": dist/all.txt is every src file, in order. */
function build(dir: string): void {
  const files = git(dir, "ls-files", "src").split("\n").filter(Boolean).sort();
  writeFileSync(path.join(dir, "dist/all.txt"), files.map((f) => readFileSync(path.join(dir, f), "utf8")).join(""));
}

function write(dir: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

interface Diverged {
  repo: string;
  /** The stream's worktree, in the agent area, with a merge of main stopped in it. */
  wt: string;
}

/**
 * main and the stream each change a different source and commit their own build, so merging main
 * into the stream conflicts in dist/all.txt. The hooks add more to each side before its commit.
 */
function diverged(o: { onFeat?: (wt: string) => void; onMain?: (repo: string) => void; base?: (repo: string) => void; cherryPick?: boolean; staged?: (dir: string, side: "base" | "feat" | "main") => void } = {}): Diverged {
  const repo = tempRepo();
  // Git writes these files out (merge, checkout --ours/--theirs/-m) and the tests read them back:
  // the repository's own line-ending settings make git write exactly the blob on every host, where
  // Git for Windows' default core.autocrlf=true would write CRLF (#465's class). Set here, not in
  // tempRepo: other suites rely on the host's real CRLF checkout to cover it (#320).
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.eol", "lf");
  git(repo, "checkout", "-q", "-B", "main");
  write(repo, "src/a.txt", "a\n");
  write(repo, "src/b.txt", "b\n");
  write(repo, "dist/all.txt", "");
  build(repo);
  o.base?.(repo);
  git(repo, "add", "-A");
  o.staged?.(repo, "base");
  git(repo, "commit", "-q", "-m", "chore: base");
  const wt = path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`, "s1");
  mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", "feat/s1", wt);
  write(wt, "src/b.txt", "b from feat\n");
  o.onFeat?.(wt);
  build(wt);
  git(wt, "add", "-A");
  o.staged?.(wt, "feat");
  git(wt, "commit", "-q", "-m", "feat: b");
  write(repo, "src/a.txt", "a from main\n");
  o.onMain?.(repo);
  build(repo);
  git(repo, "add", "-A");
  o.staged?.(repo, "main");
  git(repo, "commit", "-q", "-m", "feat: a");
  try {
    // Stops on the conflict, as the agent's own merge would.
    if (o.cherryPick) git(wt, "cherry-pick", "main");
    else git(wt, "merge", "-q", "--no-edit", "main");
  } catch {
    // expected
  }
  return { repo, wt };
}

const unmergedIn = (wt: string) => [...new Set(git(wt, "ls-files", "-u").split("\n").filter(Boolean).map((l) => l.split("\t")[1]!))].sort();

const deps = (wt: string, ran: string[] = [], rebuild: (wt: string) => void = build): RegenerateDeps => ({
  cwd: wt,
  git: (args, answers) => runGit(args, { cwd: wt, agentRepo: true, answers }),
  run: async (command) => {
    ran.push(command);
    rebuild(wt);
    return 0;
  },
});

describe("a conflict only in generated files is rebuilt, never resolved by hand (#339 P8)", () => {
  it.each([
    { conflicted: ["dist/a.js", "dist/b.js"], want: [DIST] },
    { conflicted: ["dist/a.js", "src/a.ts"], want: undefined },
    { conflicted: ["src/a.ts"], want: undefined },
    { conflicted: [], want: undefined },
    { conflicted: ["distx/a.js"], want: undefined },
  ])("regenerate-only for $conflicted", ({ conflicted, want }) => {
    expect(regenerateOnly(conflicted, [DIST])).toEqual(want);
  });

  it("names every rule a conflict needs, each once", () => {
    const docs: GeneratedRule = { paths: ["docs/generated/**"], command: "gen" };
    expect(regenerateOnly(["docs/generated/x.md", "dist/a.js", "dist/b.js"], [DIST, docs])).toEqual([DIST, docs]);
  });

  it("rebuilds and stages a dist-only conflict in a stream worktree; the merge commits with built files matching the merged sources", async () => {
    const { wt } = diverged();
    expect(unmergedIn(wt)).toEqual(["dist/all.txt"]);
    const ran: string[] = [];
    const outcome = await regenerateConflicts([DIST], deps(wt, ran));
    expect(outcome).toMatchObject({ state: "resolved", paths: ["dist/all.txt"], commands: ["build"] });
    expect(ran).toEqual(["build"]);
    expect(unmergedIn(wt)).toEqual([]);
    git(wt, "commit", "-q", "--no-edit");
    expect(git(wt, "show", "HEAD:dist/all.txt")).toBe("a from main\nb from feat");
  });

  it("leaves a conflict that also touches a source to the agent, untouched and with no build", async () => {
    const { wt } = diverged({ onFeat: (w) => write(w, "src/a.txt", "a from feat\n") });
    const before = readFileSync(path.join(wt, "dist/all.txt"), "utf8");
    const ran: string[] = [];
    const outcome = await regenerateConflicts([DIST], deps(wt, ran));
    expect(outcome).toEqual({ state: "mixed", generated: ["dist/all.txt"], others: ["src/a.txt"], links: [] });
    expect(ran).toEqual([]);
    expect(unmergedIn(wt)).toEqual(["dist/all.txt", "src/a.txt"]);
    expect(readFileSync(path.join(wt, "dist/all.txt"), "utf8")).toBe(before);
  });

  it("stages nothing when the build fails: the conflict stays in the index", async () => {
    const { wt } = diverged();
    const outcome = await regenerateConflicts([DIST], { ...deps(wt), run: async () => 2 });
    expect(outcome).toMatchObject({ state: "failed", why: expect.stringMatching(/exited 2\. Nothing was staged: dist\/all\.txt is still unmerged/) });
    expect(unmergedIn(wt)).toEqual(["dist/all.txt"]);
  });

  it.each([
    { stages: ["1", "2", "3"], hint: "`git checkout -m -- f` brings the conflict back" },
    { stages: ["1", "3"], hint: "this branch deleted f: `git checkout --theirs -- f` takes the base branch's copy, or `git rm -- f` keeps it deleted" },
    { stages: ["1", "2"], hint: "the base branch deleted f: `git checkout --ours -- f` takes this branch's copy, or `git rm -- f` keeps it deleted" },
  ])("after a failed build, says how to undo the removal for stages $stages", ({ stages, hint }) => {
    expect(restoreHint("f", stages)).toBe(hint);
  });

  it.each([
    { side: "this branch deleted", onFeat: (w: string) => git(w, "rm", "-q", "dist/old.txt"), onMain: (r: string) => write(r, "dist/old.txt", "old, changed\n"), back: ["checkout", "--theirs", "--", "dist/old.txt"] },
    { side: "the base branch deleted", onFeat: (w: string) => write(w, "dist/old.txt", "old, changed\n"), onMain: (r: string) => git(r, "rm", "-q", "dist/old.txt"), back: ["checkout", "--ours", "--", "dist/old.txt"] },
  ])("a failed build with a modify/delete conflict ($side) names commands that work", async ({ side, onFeat, onMain, back }) => {
    const { wt } = diverged({ base: (r) => write(r, "dist/old.txt", "old\n"), onFeat, onMain });
    const outcome = await regenerateConflicts([DIST], { ...deps(wt), run: async () => 1 });
    expect(outcome.state).toBe("failed");
    const why = outcome.state === "failed" ? outcome.why : "";
    expect(why).toContain("`git checkout -m -- dist/all.txt` brings the conflict back");
    expect(why).toContain(`${side} dist/old.txt: \`git ${back.join(" ")}\``);
    // Each named command does what it says in the stopped merge.
    git(wt, "checkout", "-m", "--", "dist/all.txt");
    git(wt, ...back);
    expect(readFileSync(path.join(wt, "dist/old.txt"), "utf8")).toBe("old, changed\n");
    expect(readFileSync(path.join(wt, "dist/all.txt"), "utf8")).toMatch(/^<<<<<<< /);
  });

  it("stages a conflicted file the build did not make again as deleted, never the branch's old copy", async () => {
    const { wt } = diverged();
    // A build that writes elsewhere: dist/all.txt is not made again.
    const outcome = await regenerateConflicts([DIST], deps(wt, [], (w) => write(w, "dist/other.txt", "x\n")));
    expect(outcome).toMatchObject({ state: "resolved", staged: ["dist/all.txt", "dist/other.txt"] });
    expect(git(wt, "ls-files", "dist")).toBe("dist/other.txt");
  });

  it("resolves a modify/delete conflict (no side on the branch) by what the build makes", async () => {
    const { wt } = diverged({
      base: (r) => write(r, "dist/old.txt", "old\n"),
      onFeat: (w) => git(w, "rm", "-q", "dist/old.txt"),
      onMain: (r) => write(r, "dist/old.txt", "old, changed on main\n"),
    });
    expect(unmergedIn(wt)).toEqual(["dist/all.txt", "dist/old.txt"]);
    const outcome = await regenerateConflicts([DIST], deps(wt));
    expect(outcome).toMatchObject({ state: "resolved", paths: ["dist/all.txt", "dist/old.txt"] });
    expect(unmergedIn(wt)).toEqual([]);
    expect(git(wt, "ls-files", "dist")).toBe("dist/all.txt");
    git(wt, "commit", "-q", "--no-edit");
    expect(git(wt, "show", "HEAD:dist/all.txt")).toBe("a from main\nb from feat");
  });

  it("refuses a submodule link conflict under generated paths: no build makes one", async () => {
    // A link written straight into the index, after each side's add, with a different commit on each side.
    const n = { base: "1", feat: "2", main: "3" };
    const { wt } = diverged({ staged: (dir, side) => git(dir, "update-index", "--add", "--cacheinfo", `160000,${n[side].repeat(40)},dist/sub`) });
    expect(unmergedIn(wt)).toContain("dist/sub");
    const ran: string[] = [];
    const outcome = await regenerateConflicts([DIST], deps(wt, ran));
    expect(outcome).toMatchObject({ state: "mixed", links: ["dist/sub"], others: [] });
    expect(ran).toEqual([]);
    expect(unmergedIn(wt)).toContain("dist/sub");
  });

  it("refuses conflicts that no merge left (a cherry-pick): nothing changes", async () => {
    const { wt } = diverged({ cherryPick: true });
    expect(unmergedIn(wt)).toEqual(["dist/all.txt"]);
    const ran: string[] = [];
    expect(await regenerateConflicts([DIST], deps(wt, ran))).toEqual({ state: "no-merge" });
    expect(ran).toEqual([]);
    expect(unmergedIn(wt)).toEqual(["dist/all.txt"]);
  });

  it("fails, never reports resolved, when the add leaves a path unmerged", async () => {
    const { wt } = diverged();
    const real = deps(wt);
    // An add that does nothing: the final check is what notices.
    const outcome = await regenerateConflicts([DIST], { ...real, git: (args, answers) => (args.includes("add") ? { ok: true, out: "", status: 0 } : real.git(args, answers)) });
    expect(outcome).toMatchObject({ state: "failed", why: "still unmerged after the rebuild: dist/all.txt" });
  });

  it("orchid stream regenerate, run in the stream worktree, runs the project's declared command through the queue and records the event", async () => {
    const { repo, wt } = diverged();
    // The command comes from the project's config (generated), not from Orchid: here a node one-liner.
    const script = "const fs=require('fs');const f=['src/a.txt','src/b.txt'];fs.writeFileSync('dist/all.txt',f.map(x=>fs.readFileSync(x,'utf8')).join(''))";
    // The build kind's default waits for 2.4 GB free: the test's own kind has no memory floor, so it never waits on the host's load.
    write(repo, "orchid.config.json", JSON.stringify({ generated: [{ paths: ["dist/**"], command: `node -e "${script}"` }], jobKinds: { build: { pool: "heavy", patterns: [] } } }));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["stream", "regenerate"], { cwd: wt, env: testEnv(), out: (t) => out.push(t), err: (t) => err.push(t), jobs: testQueue(path.join(tempDir(), "jobs.db")), jobPollMs: 10, echoRuns: false });
    expect({ code, err }).toMatchObject({ code: 0 });
    expect(out.join("\n")).toContain("Rebuilt 1 conflicted generated file with");
    expect(unmergedIn(wt)).toEqual([]);
    expect(git(wt, "show", ":dist/all.txt")).toBe("a from main\nb from feat");
    const p = testProject(repo);
    expect(p.ledger.listEvents({ kind: "merge.regenerated" }).map((e) => e.payload)).toMatchObject([{ paths: ["dist/all.txt"], commands: [expect.stringMatching(/^node -e/)] }]);
  });
});
