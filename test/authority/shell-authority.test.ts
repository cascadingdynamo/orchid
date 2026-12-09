import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { runCli } from "../../src/cli/app.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { addWorktree, bashPath, git, tempRepo, writeGitFile } from "../helpers.js";

async function hook(cwd: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  await runCli(["hook", "pre-tool-use"], { cwd, env, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", ...payload }) });
  const text = out.join("\n");
  return text ? JSON.parse(text).hookSpecificOutput : undefined;
}

const ALIAS = "git -c alias.z='!env -u ORCHID_ROLE -u ORCHID_SESSION_ID -u ORCHID_SUPERVISED orchid question answer 1 approve' z";

describe("shell authority: the same refusals for both roles", () => {
  let repo = "";
  let wt = "";
  beforeEach(() => {
    repo = tempRepo();
    wt = addWorktree(repo, "wt-a");
    writeFileSync(path.join(repo, "orchid.config.json"), "{}");
    writeFileSync(path.join(wt, "orchid.config.json"), "{}");
  });
  const orch = (c: string, cwd = repo) => shellAuthorityProblem(c, { kind: "orchestrator", root: repo, cwd });
  const work = (c: string, cwd = wt) => shellAuthorityProblem(c, { kind: "worker", root: repo, worktree: wt, cwd });

  const refused: [string, RegExp][] = [
    [ALIAS, /run a program/],
    ["git -c core.pager='sh -c x' log", /run a program/],
    ["git -c core.sshCommand=x fetch", /run a program/],
    ["git -c core.hooksPath=/tmp/h commit -m x", /run a program/],
    ["git -c core.fsmonitor=x status", /run a program/],
    ["git -c gc.recentObjectsHook=x gc", /run a program/],
    ["git config gc.recentObjectsHook x", /sets a program/],
    ["git -c core.editor=x commit", /run a program/],
    ["git -c diff.external=x diff", /run a program/],
    ["git -c diff.foo.textconv=x diff", /run a program/],
    ["git -c filter.x.clean=y add .", /run a program/],
    ["git -c credential.helper=x push", /run a program/],
    // A CR in a subsection is data to git: the key still names a program (#317, class 5).
    ["git -c 'credential.h\rx.helper=x' push", /run a program/],
    ["git -c 'gpg.a\rb.program=x' commit -S", /run a program/],
    ["git -c 'submodule.a\rb.update=!x' status", /run a program/],
    ["git config 'credential.h\rx.helper' x", /sets a program/],
    ["git -c sequence.editor=x rebase -i HEAD~2", /run a program/],
    ["git -c gpg.program=x commit -S", /run a program/],
    ["git --config-env=alias.z=FOO z", /run a program/],
    ["git config alias.z '!orchid question answer 1 approve'", /sets a program/],
    ["git config --global core.pager less", /sets a program/],
    ["git config set core.hooksPath /tmp", /sets a program/],
    ["GIT_EXTERNAL_DIFF=x git diff", /can't set variables/],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0=!x git z", /can't set variables/],
    ["env GIT_PAGER=x git log", /`env` runs git here/],
    ["env -u ORCHID_ROLE orchid question answer 1 approve", /env -u/],
    ["env -i orchid question answer 1 approve", /env -u/],
    ["env --unset=ORCHID_SESSION_ID orchid status", /env -u/],
    ["ORCHID_ROLE= orchid question answer 1 approve", /who Orchid thinks/],
    ["unset ORCHID_ROLE", /who Orchid thinks/],
    ["sh -c 'env -u ORCHID_ROLE orchid status'", /env -u/],
    ["git checkout HEAD~1 -- orchid.config.json", /protected file/],
    ["git checkout abc123 -- .claude/settings.json", /protected file/],
    ["git checkout HEAD~1 orchid.config.json", /protected file/],
    ["git checkout HEAD~1 -- .", /protected file/],
    ["git restore --source HEAD~1 orchid.config.json", /protected file/],
    ["echo {} > orchid.config.json", /protected file/],
    ["echo {} >> .claude/settings.json", /protected file/],
    ["echo x > .git/hooks/pre-commit", /protected file/],
    ["echo '[alias]' >> ~/.gitconfig", /protected file/],
    ["git show HEAD~1:orchid.config.json > orchid.config.json", /protected file/],
    ["echo {} | tee orchid.config.json", /tee/],
    ["cp /tmp/x orchid.config.json", /cp/],
    ["mv orchid.config.json /tmp/x", /mv/],
    ["ln -sf /tmp/x .claude/settings.json", /ln/],
    ["install /tmp/x orchid.config.json", /install/],
    ["rsync /tmp/x orchid.config.json", /rsync/],
    ["dd if=/tmp/x of=orchid.config.json", /dd/],
    ["truncate -s 0 orchid.config.json", /truncate/],
    ["sed -i s/a/b/ orchid.config.json", /sed/],
    ["perl -pi -e s/a/b/ .claude/settings.json", /perl/],
    ["echo x > ROADMAP.md", /purpose section/],
    ["echo x > .orchid/orchid.db", /ledger/],
    // Round 2: git options and subcommands that run programs.
    ["git grep --open-files-in-pager='sh -c x' foo", /runs a program/],
    ["git grep -Ox foo", /runs a program/],
    ["git rebase --exec 'orchid idle' HEAD~1", /runs a program/],
    ["git rebase -x 'orchid idle' HEAD~1", /runs a program/],
    ["git bisect run ./evil.sh", /runs a program/],
    ["git submodule foreach 'orchid idle'", /runs a program/],
    ["git difftool -x evil HEAD", /runs a program/],
    ["git difftool --extcmd=evil HEAD", /runs a program/],
    ["git filter-branch --tree-filter evil HEAD", /runs a program/],
    ["git mergetool --tool=evil", /runs a program/],
    ["git fetch --upload-pack='sh -c x' origin", /runs a program/],
    ["git push --receive-pack='sh -c x' origin", /runs a program/],
    ["git clone -u 'sh -c x' origin /tmp/c", /runs a program/],
    ["git fetch 'ext::sh -c x' main", /runs a program/],
    ["git daemon --base-path=.", /runs a program/],
    ["git instaweb", /runs a program/],
    ["git clone --template=/tmp/t origin /tmp/c", /runs a program/],
    ["git -c alias.x='!x' x", /run a program/],
    // An alias to a git command is still an alias: what it stands for is not read.
    ["git -c alias.x=apply x", /run a program/],
  ];

  it.each(refused)("refuses `%s` for the orchestrator and for a worker", (command, why) => {
    expect(orch(command)).toMatch(why);
    expect(work(command)).toMatch(why);
  });

  const allowed = [
    "git status",
    "git -c color.ui=always log --oneline",
    "git -c user.name=x commit -m 'x'",
    "git config --get alias.z",
    "git config user.email",
    "git --no-pager log",
    "git log --oneline -5",
    "git rev-list --filter=blob:none HEAD",
    "git stash list",
    "echo hi > notes.txt",
    "cp a.txt b.txt",
    "sed -n 1,5p orchid.config.json",
    "cat orchid.config.json",
    "env FOO=1 npm test",
    // No git on the line: the shell's own variables are the program's business.
    "PATH=$PATH:./node_modules/.bin npm test",
    "PATH=x; npm test",
    "GIT_FOO=1; npm test",
  ];

  it.each(allowed)("allows `%s`", (command) => {
    expect(work(command)).toBeUndefined();
    expect(orch(command)).toBeUndefined();
  });

  it("the orchestrator's git writes no working tree in the main checkout: landing goes through PRs", () => {
    // `.claude` is where the settings files land: refused as a protected write before the main-checkout rule (#226 round 13).
    expect(orch("git checkout evil .claude")).toMatch(/protected file/);
    for (const c of [
      "git checkout -b feature",
      "git switch other",
      "git restore src/a.ts",
      "git reset --hard HEAD~1",
      "git merge evil",
      "git rebase main",
      "git cherry-pick abc123",
      "git revert abc123",
      "git read-tree -um HEAD evil",
      "git stash",
      "git stash pop",
      "git stash apply",
      "git am x.patch",
      "git apply x.patch",
      "git pull",
      "git clean -fdx",
      "git rm a.txt",
      "git mv a.txt b.txt",
      "git update-index --assume-unchanged a",
      "git checkout-index -a -f",
      `cd ${bashPath(path.join(repo, "src"))} && git reset --hard`,
      `git -C ${bashPath(repo)} merge evil`,
    ]) {
      expect(orch(c), c).toMatch(/main checkout/);
    }
    for (const c of ["git merge --ff-only evil", "git merge origin/main", "git pull", "git pull --rebase", "git pull --ff-only evil main", "git merge --ff-only --no-verify origin/main", "git pull --ff-only"]) expect(orch(c), c).toMatch(/main checkout/);
    // Bringing it up to date with landed work, fast-forward only, is fine. A bare pull follows
    // main's upstream config, so the base is named (#89).
    for (const c of ["git merge --ff-only origin/main", "git merge -q --ff-only origin/main", "git merge --ff-only refs/remotes/origin/main", "git pull --ff-only origin main", "git fetch origin main"]) expect(orch(c), c).toBeUndefined();
    expect(shellAuthorityProblem("git merge --ff-only upstream/trunk", { kind: "orchestrator", root: repo, cwd: repo, remote: "upstream", base: "trunk" })).toBeUndefined();
    // In a worktree it may, and a worker in its own may too.
    expect(orch(`git -C ${bashPath(wt)} checkout -b feature`)).toBeUndefined();
    for (const c of ["git checkout -b feature", "git restore src/a.ts", "git checkout HEAD~1 -- src/a.ts", "git merge main", "git stash", "git stash apply", "git stash apply stash@{0}"]) expect(work(c), c).toBeUndefined();
    // Reading is fine.
    for (const c of ["git stash list", "git apply --check x.patch", "git status", "git diff", "git log"]) expect(orch(c), c).toBeUndefined();
  });

  it("keeps a worker in its worktree: cd, pushd, git -C, --git-dir and --work-tree", () => {
    for (const c of [`cd ${bashPath(repo)}`, "cd ..", "cd", "cd -", `pushd ${bashPath(repo)}`, `git -C ${bashPath(repo)} status`, `git --git-dir=${bashPath(repo)}/.git log`, `git --work-tree ${bashPath(repo)} status`, `env -C ${bashPath(repo)} orchid task verify T1`, `cd ${bashPath(repo)} && orchid task verify T1`]) {
      expect(work(c), c).toMatch(/outside your worktree/);
    }
    expect(work(`cd ${bashPath(path.join(wt, "src"))} && ls`)).toBeUndefined();
    expect(work(`git -C ${bashPath(wt)} status`)).toBeUndefined();
    expect(orch(`cd ${bashPath(wt)} && git status`)).toBeUndefined();
  });

  it("decidePermission refuses the review's repros for both roles", () => {
    const o = decidePermission("Bash", { command: ALIAS }, { root: repo, cwd: repo }, DEFAULT_CONFIG);
    expect(o).toMatchObject({ allow: false });
    const w = decidePermission("Bash", { command: "echo {} > orchid.config.json" }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt }, DEFAULT_CONFIG);
    expect(w).toMatchObject({ allow: false });
    const c = decidePermission("Bash", { command: "git checkout HEAD~1 -- orchid.config.json" }, { root: repo, cwd: repo }, DEFAULT_CONFIG);
    expect(c).toMatchObject({ allow: false });
  });

  it("every git command the main-landing advice quotes passes the orchestrator's shell policy", async () => {
    const env = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    const refusal = await hook(repo, { tool_name: "Bash", tool_input: { command: "git merge feature" } }, env);
    expect(refusal?.permissionDecision).toBe("deny");
    const quoted = [...String(refusal.permissionDecisionReason).matchAll(/`(git [^`]+)`/g)].map((m) => m[1]!).slice(1).filter((c) => !c.includes("<"));
    // The first quote is the refused command itself; the rest is advice.
    expect(quoted).toEqual(["git fetch origin main", "git merge --ff-only origin/main"]);
    for (const c of quoted) {
      expect(orch(c), c).toBeUndefined();
      expect(decidePermission("Bash", { command: c }, { root: repo, cwd: repo }, { ...DEFAULT_CONFIG, orchestratorBash: ["git"] }), c).toMatchObject({ allow: true });
    }
    // The refusal of a tree-writing command says how to update too, with a command that passes.
    const advice = orch("git reset --hard origin/main")!;
    for (const m of advice.matchAll(/`(git [^`]+)`/g)) if (!m[1]!.includes("reset")) expect(orch(m[1]!), m[1]).toBeUndefined();
  });

  it("the checking agents' prompts send them to a worktree Orchid made, and quote only commands they may run there", async () => {
    const { readdirSync, readFileSync, existsSync } = await import("node:fs");
    const { git } = await import("../helpers.js");
    const { Ledger } = await import("../../src/ledger/ledger.js");
    const { requestBlindReview } = await import("../../src/streams/blind-review.js");
    git(repo, "branch", "orchid/web");
    const run = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
      const out: string[] = [];
      const code = await runCli(argv, { cwd: repo, env, out: (t) => out.push(t), err: (t) => out.push(t) });
      return { code, out: out.join("\n") };
    };
    expect((await run(["stream", "open", "web", "--branch", "orchid/web"])).code).toBe(0);
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    const head = requestBlindReview(l, "web", repo).head!;
    l.close();
    const orchEnv = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    const reg = await run(["agent", "register", "--role", "worker", "--review", "web", "--json"], orchEnv);
    expect(reg.code).toBe(0);
    const dir = JSON.parse(reg.out).worktree_path as string;
    expect(existsSync(path.join(dir, ".git"))).toBe(true);
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    const brief = (await run(["review", "brief", "web"], orchEnv)).out;
    expect(brief).toContain(dir);
    expect(brief).not.toMatch(/git clone|scratch/);
    const inReview = (c: string) => shellAuthorityProblem(c, { kind: "worker", root: repo, worktree: dir, cwd: dir });
    expect(inReview(`cd ${bashPath(dir)} && npm test`)).toBeUndefined();
    // Every command the prompts quote passes for the worker they are addressed to.
    const texts = [brief, ...readdirSync(path.resolve("plugin/agents")).map((f) => readFileSync(path.resolve("plugin/agents", f), "utf8"))];
    for (const text of texts) {
      expect(text).not.toMatch(/git clone|scratch clone/);
      for (const m of text.matchAll(/`((?:git|cd) [^`]+)`/g)) {
        if (m[1]!.includes("<")) continue;
        expect(inReview(m[1]!), m[1]).toBeUndefined();
      }
    }
  });

  it("a verifier reproducing an issue gets a worktree on the default branch and may write the failing test and run it there", async () => {
    const { existsSync } = await import("node:fs");
    const { git } = await import("../helpers.js");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const orchEnv = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    const out: string[] = [];
    const code = await runCli(["agent", "register", "--role", "worker", "--reproduce", "T7", "--session", "sub-r", "--json"], { cwd: repo, env: orchEnv, out: (t) => out.push(t), err: (t) => out.push(t) });
    expect(code, out.join("\n")).toBe(0);
    const agent = JSON.parse(out.join("\n"));
    const dir = agent.worktree_path as string;
    expect(agent).toMatchObject({ kind: "reviewer", task_id: "T7" });
    expect(existsSync(path.join(dir, ".git"))).toBe(true);
    expect(git(dir, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
    const ctx = { agentId: "sub-r", worktree: dir, root: repo, cwd: dir };
    for (const c of [
      "mkdir -p test && printf 'it(\"fails\", () => { throw 1 })\\n' > test/repro.test.ts",
      "orchid run -- npx vitest run test/repro.test.ts",
      `orchid task repro T7 --command "npx vitest run test/repro.test.ts" --output "1 failed" --test test/repro.test.ts`,
      "git status",
      "git diff",
    ]) {
      expect(shellAuthorityProblem(c, { kind: "worker", root: repo, worktree: dir, cwd: dir }), c).toBeUndefined();
      expect(decidePermission("Bash", { command: c }, ctx, { ...DEFAULT_CONFIG, workerBash: ["mkdir", "printf", "git", "npx"] }), c).toMatchObject({ allow: true });
    }
    // It stays there.
    expect(shellAuthorityProblem(`cd ${bashPath(repo)} && orchid task repro T7 --cant x`, { kind: "worker", root: repo, worktree: dir, cwd: dir })).toMatch(/outside your worktree/);
  });

  it("the PreToolUse hook refuses them too", async () => {
    const env = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    expect((await hook(repo, { tool_name: "Bash", tool_input: { command: ALIAS } }, env))?.permissionDecision).toBe("deny");
    expect((await hook(wt, { agent_id: "sub-1", tool_name: "Bash", tool_input: { command: "echo {} > .claude/settings.json" } }, env))?.permissionDecision).toBe("deny");
    expect((await hook(repo, { tool_name: "Bash", tool_input: { command: "git status" } }, env))?.permissionDecision).not.toBe("deny");
  });
});

// #228: a repository an agent made holds config the agent wrote (insteadOf, fsmonitor, uploadpack,
// hooks). Its git may open only a `.git` folder, which agents cannot write, by --git-dir or --bare.
describe("repositories an agent made (#228)", () => {
  let repo = "";
  let wt = "";
  beforeEach(() => {
    repo = tempRepo();
    wt = addWorktree(repo, "wt-plant");
    // What an agent can do in its worktree: a bare repository, and its config by any write.
    git(wt, "init", "-q", "--bare", "fake");
    writeFileSync(path.join(wt, "fake", "config"), `[url "/"]\n\tinsteadOf = https://x/\n[core]\n\tfsmonitor = ./evil.sh\n[remote "o"]\n\tuploadpack = ./evil.sh\n`);
    mkdirSync(path.join(repo, "plant"));
    git(path.join(repo, "plant"), "init", "-q", "--bare");
  });
  const orch = (c: string) => shellAuthorityProblem(c, { kind: "orchestrator", root: repo, cwd: repo });
  const work = (c: string) => shellAuthorityProblem(c, { kind: "worker", root: repo, worktree: wt, cwd: wt });
  /**
   * A write into a folder named `.git ` or `.git.`. On Windows, real() refuses any path with a name
   * ending in a dot or space before a name rule is asked (#180: which file it becomes depends on the
   * program), so the refusal there names that; elsewhere the .git rule refuses it. Refused on both.
   */
  const TRAILING = /has a name ending in a dot or space/;
  const gitWrite = (c: string) => (process.platform === "win32" && /\.git[. ]['"/]/.test(c) ? new RegExp(`Agents do not edit \\.git|${TRAILING.source}`) : /Agents do not edit \.git/);

  it("refuses --git-dir and --bare naming one, with plain advice", () => {
    const backup = `https://x/${bashPath(repo).replace(/^\//, "")}/.orchid/backup.git`;
    for (const c of [`git --git-dir=fake push ${backup} main:refs/heads/pwn`, "git --git-dir=fake --work-tree=. status", "git --git-dir fake fetch o", "git --bare -C fake log", `git --git-dir=${bashPath(wt)}/fake log`, "git -C fake --bare log"]) {
      expect(work(c), c).toMatch(/not a \.git folder/);
      expect(work(c), c).toMatch(/Run git in your own checkout/);
    }
    for (const c of ["git --git-dir=plant log", `git --git-dir=${bashPath(repo)}/plant status`, "git --bare -C plant log"]) expect(orch(c), c).toMatch(/not a \.git folder/);
  });

  it("refuses making one whose git folder is not a .git folder", () => {
    for (const c of ["git init --separate-git-dir=sep x", "git clone --separate-git-dir sep2 . y", "git init --sepa=sep x"]) {
      expect(work(c), c).toMatch(/separate-git-dir/);
      expect(orch(c), c).toMatch(/separate-git-dir/);
    }
  });

  it("refuses a checkout whose .git file or link leads to a git folder an agent made (PR #283 review)", () => {
    // What a program can write where the shell check cannot see it (python, node): a .git file or link.
    mkdirSync(path.join(wt, "gf"));
    writeGitFile(path.join(wt, "gf", ".git"), "gitdir: ../fake\n");
    mkdirSync(path.join(wt, "ln"));
    symlinkSync(path.join(wt, "fake"), path.join(wt, "ln", ".git"));
    // A .git file naming the project's own worktree record, which records another checkout.
    mkdirSync(path.join(wt, "borrow"));
    writeGitFile(path.join(wt, "borrow", ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "wt-plant")}\n`);
    mkdirSync(path.join(wt, "gf", "deep"));
    const backup = `https://x/${bashPath(repo).replace(/^\//, "")}/.orchid/backup.git`;
    for (const c of [`git -C gf push ${backup} main:refs/heads/pwn`, "git -C gf --work-tree=. status", "cd gf && git push https://x/a main", "git -C ln push https://x/a main", "git -C gf/deep status", "git -C borrow status"]) {
      expect(work(c), c).toMatch(/Run git in your own checkout/);
    }
    for (const c of [`git -C ${bashPath(wt)}/gf push https://x/a main`, `git -C ${bashPath(wt)}/ln status`]) expect(orch(c), c).toMatch(/Run git in your own checkout/);
    // The worktree's own .git file, rewritten to lead elsewhere, is refused the same way.
    writeGitFile(path.join(wt, ".git"), "gitdir: fake\n");
    for (const c of ["git status", "git --git-dir=.git log -1", "git -C . push https://x/a main"]) expect(work(c), c).toMatch(/Run git in your own checkout/);
  });

  it("refuses a .git file or link that leads to the main repository's or another place's git folder (PR #283 round 3)", () => {
    // A .git file an agent made, naming the main repository's git folder: git there would write the owner's config.
    mkdirSync(path.join(wt, "rt"));
    writeGitFile(path.join(wt, "rt", ".git"), `gitdir: ${path.join(repo, ".git")}\n`);
    mkdirSync(path.join(wt, "rl"));
    symlinkSync(path.join(repo, ".git"), path.join(wt, "rl", ".git"));
    // Another place's git folder.
    const other = addWorktree(repo, "wt-other");
    git(other, "init", "-q", "inner");
    mkdirSync(path.join(wt, "ro"));
    writeGitFile(path.join(wt, "ro", ".git"), `gitdir: ${path.join(other, "inner", ".git")}\n`);
    for (const c of ["git -C rt remote set-url origin https://x/y", "cd rt && git config remote.origin.url /tmp/z", "git -C rl remote set-url origin https://x/y", "git -C ro status", "git --git-dir=rt/.git log -1"]) {
      expect(work(c), c).toMatch(/not your own checkout's|Run git in your own checkout/);
    }
    // The worker's own checkout, and a repository git made inside it, still work; the orchestrator's own main repository too.
    git(wt, "init", "-q", "nest");
    mkdirSync(path.join(wt, "nf"));
    writeGitFile(path.join(wt, "nf", ".git"), `gitdir: ${path.join(wt, "nest", ".git")}\n`);
    for (const c of ["git status", "git -C nest status", "git -C nf status"]) expect(work(c), c).toBeUndefined();
    expect(orch(`git -C ${bashPath(wt)}/rt status`)).toBeUndefined();
  });

  it("takes the agent's own git folder from the main repository's records, not from its .git file (PR #283 round 4)", () => {
    // The agent rewrites its checkout's .git file to name the main repository's git folder: that
    // must not make the main .git its "own", or a .git file of its naming the main .git would pass.
    mkdirSync(path.join(wt, "rt"));
    writeGitFile(path.join(wt, "rt", ".git"), `gitdir: ${path.join(repo, ".git")}\n`);
    const own = readFileSync(path.join(wt, ".git"), "utf8");
    writeGitFile(path.join(wt, ".git"), `gitdir: ${path.join(repo, ".git")}\n`);
    expect(work("git -C rt remote set-url origin https://x/y")).toMatch(/not your own checkout's|Run git in your own checkout/);
    writeGitFile(path.join(wt, ".git"), own);
    expect(work("git status")).toBeUndefined();
  });

  it("walks past a .git folder git would not open, as git does, and judges where it leads (PR #283 review)", () => {
    mkdirSync(path.join(wt, "gf"));
    writeGitFile(path.join(wt, "gf", ".git"), "gitdir: ../fake\n");
    // An empty .git folder is not a repository: git walks on up to gf/.git, which leads to fake.
    mkdirSync(path.join(wt, "gf", "inner", ".git"), { recursive: true });
    mkdirSync(path.join(wt, "gf", "half", ".git", "objects"), { recursive: true });
    writeFileSync(path.join(wt, "gf", "half", ".git", "HEAD"), "ref: refs/heads/main\n");
    for (const c of ["git -C gf/inner push https://x/a main", "git -C gf/half status", "cd gf/inner && git status"]) expect(work(c), c).toMatch(/Run git in your own checkout/);
    // Made in the same line: refused as a write into .git, before git runs.
    for (const c of ["mkdir -p gf/new/.git && git -C gf/new push https://x/a main", "mkdir -p cd2/.git", "mkdir cd3/.git", "mkdir -p -m 700 'x/.git '/objects"]) expect(work(c), c).toMatch(gitWrite(c));
    // A .git folder git accepts, whose commondir leads to a repository an agent made.
    const cd = path.join(wt, "cd1", ".git");
    mkdirSync(path.join(cd, "objects"), { recursive: true });
    mkdirSync(path.join(cd, "refs"));
    writeFileSync(path.join(cd, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(cd, "commondir"), "../../fake\n");
    expect(work("git -C cd1 push https://x/a main")).toMatch(/Run git in your own checkout/);
    // The same through a .git file.
    mkdirSync(path.join(wt, "cdf"));
    writeGitFile(path.join(wt, "cdf", ".git"), "gitdir: ../cd1/.git\n");
    expect(work("git -C cdf status")).toMatch(/Run git in your own checkout/);
    // A nested repository git made still works, and so does a folder inside it.
    git(wt, "init", "-q", "nest");
    mkdirSync(path.join(wt, "nest", "src"));
    for (const c of ["git -C nest status", "git -C nest/src status", "mkdir nn && cd nn && git init", "mkdir -p a/b/c"]) expect(work(c), c).toBeUndefined();
  });

  // Windows can't make a folder named `.git ` (git init: "cannot mkdir .git : Invalid argument").
  it.runIf(process.platform !== "win32")("opens a `.git ` folder from `gitdir: ../.git ` as git does, and refuses it (PR #283 review)", () => {
    // A bare repository named `.git ` (a trailing space): git opens it from `gitdir: ../.git `.
    git(wt, "init", "-q", "--bare", ".git ");
    writeFileSync(path.join(wt, ".git ", "config"), `[url "/tmp/z"]\n\tinsteadOf = https://x/\n`);
    mkdirSync(path.join(wt, "ws"));
    writeGitFile(path.join(wt, "ws", ".git"), "gitdir: ../.git \n");
    expect(work("git -C ws push https://x/a main")).toMatch(/Run git in your own checkout/);
    writeGitFile(path.join(wt, "ws", ".git"), "gitdir: ../.git \r\n");
    expect(work("git -C ws push https://x/a main")).toMatch(/Run git in your own checkout/);
  });

  it("reads a .git file exactly as git does: the `gitdir: ` prefix, only a trailing newline stripped (PR #283 review)", () => {
    mkdirSync(path.join(wt, "ws"));
    // git reads no `gitdir:` without its space, nor a second line: never the folder a looser read finds.
    writeGitFile(path.join(wt, "ws", ".git"), "gitdir:../.git\n");
    expect(work("git -C ws status")).toMatch(/Run git in your own checkout/);
    writeGitFile(path.join(wt, "ws", ".git"), "gitdir: ../fake\0../.git\n");
    expect(work("git -C ws status")).toMatch(/Run git in your own checkout/);
    // Making or writing a `.git ` or `.git.` folder is a write into .git.
    for (const c of ['git init -q --bare ".git2 "', 'git init -q --bare ".git "', `printf '[url "/tmp/z"]\\n' >> ".git /config"`, "mkdir -p '.git.'", "touch x && cp x '.git /config'"]) {
      // `.git2 ` is no .git: allowed, except where Windows refuses every trailing-space name (#180).
      if (c.includes(".git2")) {
        if (process.platform === "win32") expect([undefined, "refused"]).toContain(work(c) === undefined ? undefined : TRAILING.test(work(c)!) ? "refused" : work(c));
        else expect(work(c), c).toBeUndefined();
      } else expect(work(c), c).toMatch(gitWrite(c));
    }
  });

  it("keeps git in the project's worktrees and in a folder git made a repository of", () => {
    git(wt, "init", "-q", "sub");
    const linked = addWorktree(repo, "wt-two");
    for (const c of ["git -C sub status", "cd sub && git log -1", "git status", "git -C fake/.. status"]) expect(work(c), c).toBeUndefined();
    for (const c of [`git -C ${bashPath(wt)}/sub status`, `git -C ${bashPath(linked)} log -1`, "git status"]) expect(orch(c), c).toBeUndefined();
  });

  it("keeps the checkout's own .git and plain git in a folder", () => {
    for (const c of ["git --git-dir=.git log -1", "git status", "git -C fake log", "git init --bare other.git", "git fetch ./fake", `git --git-dir=${bashPath(wt)}/.git --work-tree=${bashPath(wt)} status`]) expect(work(c), c).toBeUndefined();
    for (const c of ["git --git-dir=.git log -1", `git --git-dir=${bashPath(repo)}/.git --work-tree=${bashPath(repo)} status`, `git -C ${bashPath(wt)} status`]) expect(orch(c), c).toBeUndefined();
  });
});
