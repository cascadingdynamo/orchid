import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import type { GeneratedRule } from "../../src/config.js";
import { runGit } from "../../src/git/daemon-git.js";
import { regenerateConflicts, regenerateOnly } from "../../src/streams/generated.js";
import { git, tempDir, tempRepo, testEnv, testProject, testQueue } from "../helpers.js";

/**
 * Class: a generated file committed where parallel changes collide (#339 P8). A merge whose
 * conflicts are all in declared generated paths is resolved by rebuilding them, never by hand; one
 * conflict anywhere else is not regenerate-only and stays the agent's.
 */
const DIST: GeneratedRule = { paths: ["dist/**"], command: "build" };

/** The "build": dist/all.txt is every src file, in order. */
function build(repo: string): void {
  const files = git(repo, "ls-files", "src").split("\n").filter(Boolean).sort();
  writeFileSync(path.join(repo, "dist/all.txt"), files.map((f) => readFileSync(path.join(repo, f), "utf8")).join(""));
}

function write(repo: string, file: string, text: string): void {
  writeFileSync(path.join(repo, file), text);
}

/**
 * main and feat each change a different source and commit its own build, so merging main into
 * feat conflicts in dist/all.txt only. With `alsoSource`, both change src/a.txt too.
 */
function divergedRepo(alsoSource = false): string {
  const repo = tempRepo();
  git(repo, "checkout", "-q", "-B", "main");
  mkdirSync(path.join(repo, "src"));
  mkdirSync(path.join(repo, "dist"));
  write(repo, "src/a.txt", "a\n");
  write(repo, "src/b.txt", "b\n");
  build(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: base");
  git(repo, "checkout", "-q", "-b", "feat");
  write(repo, "src/b.txt", "b from feat\n");
  if (alsoSource) write(repo, "src/a.txt", "a from feat\n");
  build(repo);
  git(repo, "commit", "-q", "-am", "feat: b");
  git(repo, "checkout", "-q", "main");
  write(repo, "src/a.txt", "a from main\n");
  build(repo);
  git(repo, "commit", "-q", "-am", "feat: a");
  git(repo, "checkout", "-q", "feat");
  try {
    git(repo, "merge", "-q", "--no-edit", "main");
  } catch {
    // Stops on the conflict, as the agent's merge would.
  }
  return repo;
}

const deps = (repo: string, ran: string[] = []) => ({
  git: (args: string[]) => runGit(args, { cwd: repo, agentRepo: true }),
  run: async (command: string) => {
    ran.push(command);
    build(repo);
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

  it("rebuilds and stages a dist-only conflict; the merge commits with built files matching the merged sources", async () => {
    const repo = divergedRepo();
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("dist/all.txt");
    const ran: string[] = [];
    const outcome = await regenerateConflicts([DIST], deps(repo, ran));
    expect(outcome).toMatchObject({ state: "resolved", paths: ["dist/all.txt"], commands: ["build"] });
    expect(ran).toEqual(["build"]);
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("");
    git(repo, "commit", "-q", "--no-edit");
    expect(git(repo, "show", "HEAD:dist/all.txt")).toBe("a from main\nb from feat");
  });

  it("leaves a conflict that also touches a source to the agent, untouched and with no build", async () => {
    const repo = divergedRepo(true);
    const ran: string[] = [];
    const outcome = await regenerateConflicts([DIST], deps(repo, ran));
    expect(outcome).toEqual({ state: "mixed", generated: ["dist/all.txt"], others: ["src/a.txt"] });
    expect(ran).toEqual([]);
    expect(git(repo, "diff", "--name-only", "--diff-filter=U").split("\n").sort()).toEqual(["dist/all.txt", "src/a.txt"]);
  });

  it("stages nothing when the build fails", async () => {
    const repo = divergedRepo();
    const outcome = await regenerateConflicts([DIST], { ...deps(repo), run: async () => 2 });
    expect(outcome).toMatchObject({ state: "failed", why: expect.stringContaining("exited 2") });
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("dist/all.txt");
  });

  it("orchid stream regenerate runs the project's declared command through the queue and records the event", async () => {
    const repo = divergedRepo();
    // The command comes from config (generated), not from Orchid: here a node one-liner.
    const script = "const fs=require('fs');const f=['src/a.txt','src/b.txt'];fs.writeFileSync('dist/all.txt',f.map(x=>fs.readFileSync(x,'utf8')).join(''))";
    write(repo, "orchid.config.json", JSON.stringify({ generated: [{ paths: ["dist/**"], command: `node -e "${script}"` }] }));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["stream", "regenerate"], { cwd: repo, env: testEnv(), out: (t) => out.push(t), err: (t) => err.push(t), jobs: testQueue(path.join(tempDir(), "jobs.db")), jobPollMs: 10, echoRuns: false });
    expect({ code, err }).toMatchObject({ code: 0 });
    expect(out.join("\n")).toContain("Rebuilt 1 conflicted generated file(s)");
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("");
    expect(readFileSync(path.join(repo, "dist/all.txt"), "utf8")).toBe("a from main\nb from feat\n");
    const p = testProject(repo);
    expect(p.ledger.listEvents({ kind: "merge.regenerated" }).map((e) => e.payload)).toMatchObject([{ paths: ["dist/all.txt"], commands: [expect.stringMatching(/^node -e/)] }]);
  });
});
