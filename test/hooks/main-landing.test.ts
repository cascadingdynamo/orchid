import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { homedir } from "node:os";
import { parseShell } from "../../src/shell/shell.js";
import { expandPath, windowsPath } from "../../src/shell/walk.js";
import { landsOnBase, runsStreamMerge, UNRESOLVED } from "../../src/streams/landing.js";
import { addWorktree, bashPath, git, tempDir, tempRepo } from "../helpers.js";

/** The pre-tool-use hook refuses local landings on main where streams land through PRs (#45). */

async function bash(repo: string, cwd: string, command: string, extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const code = await runCli(["hook", "pre-tool-use"], {
    cwd: repo,
    env: {},
    out: (t) => out.push(t),
    err: () => undefined,
    stdin: async () => JSON.stringify({ cwd, session_id: "s1", tool_name: "Bash", tool_input: { command }, ...extra }),
  });
  expect(code).toBe(0);
  const text = out.join("\n");
  const parsed = text ? (JSON.parse(text) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }) : {};
  return { decision: parsed.hookSpecificOutput?.permissionDecision, reason: parsed.hookSpecificOutput?.permissionDecisionReason ?? "" };
}

function repoWithCi(config: Record<string, unknown> = {}) {
  const repo = tempRepo();
  git(repo, "remote", "add", "origin", "https://github.com/me/app.git");
  mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" }, ...config }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ci");
  return repo;
}

describe("refusing local landings on main", () => {
  it("AC4: refuses git merge into main and git push to main in a repo with a remote and CI", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "parser");
    for (const [cwd, command] of [
      [repo, "git merge feat/parser"],
      [repo, "git merge --no-ff -m 'land it' feat/parser"],
      [wt, `cd ${bashPath(repo)} && git merge feat/parser`],
      [wt, `git -C ${bashPath(repo)} merge feat/parser`],
      [wt, "git push origin main"],
      [wt, "git push origin HEAD:main"],
      [wt, "git push -f origin feat/parser:refs/heads/main"],
      [repo, "git push"],
      [repo, "git push origin HEAD"],
      [wt, "git push --all origin"],
    ] as const) {
      const r = await bash(repo, cwd, command);
      expect(r.decision, command).toBe("deny");
      expect(r.reason).toContain("orchid stream pr <stream>");
      expect(r.reason).toContain("orchid stream merge <stream>");
    }
  });

  it("AC4: allows a stream's own merges and pushes, and bringing main up to date", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "parser");
    for (const [cwd, command] of [
      [wt, "git merge main"],
      [wt, "git push origin feat/parser"],
      [wt, "git push"],
      [repo, "git merge --ff-only origin/main"],
      [repo, "git merge --abort"],
      [repo, "git push origin --tags"],
      [repo, "git status"],
    ] as const) {
      expect((await bash(repo, cwd, command)).decision, command).toBeUndefined();
    }
  });

  it("AC4: allows them when the config switch is off, or with no remote and CI", async () => {
    const off = repoWithCi({ merge: { requirePr: false } });
    expect((await bash(off, off, "git merge feat/x")).decision).toBeUndefined();
    expect((await bash(off, off, "git push origin main")).decision).toBeUndefined();
    const local = tempRepo();
    expect((await bash(local, local, "git push origin main")).decision).toBeUndefined();
  });

  it("reads the branch a merge lands on from where it runs", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    expect(landsOnBase("git merge feat/x", repo, "main", "origin")).toBe("git merge feat/x");
    expect(landsOnBase("git merge main", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase(`npm test && cd ${bashPath(repo)} && git merge feat/x`, wt, "main", "origin")).toBe("git merge feat/x");
    expect(landsOnBase("git push origin --delete main", wt, "main", "origin")).toBe("git push origin --delete main");
    expect(landsOnBase("git push origin --delete feat/x", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase("git push origin v1:refs/heads/trunk", wt, "trunk", "origin")).toBe("git push origin v1:refs/heads/trunk");
  });

  it("AC4: refuses the other ways of moving main: pull, rebase, reset, cherry-pick, ref moves, @", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    git(wt, "commit", "-q", "--allow-empty", "-m", "work on x");
    for (const [cwd, command] of [
      [repo, "git pull . feat/x"],
      [repo, "git pull origin feat/x"],
      [repo, "git pull --ff-only origin feat/x"],
      [repo, "git rebase feat/x"],
      [repo, "git reset --hard feat/x"],
      [repo, "git cherry-pick abc123"],
      [repo, "git push origin @"],
      [wt, "git branch -f main feat/x"],
      [wt, "git update-ref refs/heads/main feat/x"],
      [wt, "git checkout -B main feat/x"],
      [wt, "git fetch . feat/x:main"],
      [wt, "git rebase feat/x main"],
      // #164 review: git's own options that take a value do not hide the subcommand.
      [repo, "git --attr-source HEAD reset --hard feat/x"],
      [repo, "git --namespace n cherry-pick abc123"],
      [wt, "git --shallow-file x update-ref refs/heads/main feat/x"],
      // A relative --git-dir is read from the last -C.
      [path.dirname(repo), `git --git-dir=../repo/.git -C ${path.basename(wt)} update-ref refs/heads/main feat/x`],
    ] as const) {
      expect(landsOnBase(command, cwd, "main", "origin"), command).toBeDefined();
    }
    for (const [cwd, command] of [
      [repo, "git reset --hard origin/main"],
      [repo, "git reset HEAD README.md"],
      [repo, "git rebase --abort"],
      [wt, "git pull"],
      [wt, "git rebase main"],
      [wt, "git fetch origin main:main"],
      [wt, "git branch -f other feat/x"],
    ] as const) {
      expect(landsOnBase(command, cwd, "main", "origin"), command).toBeUndefined();
    }
  });

  it("AC4: finds git inside wrappers, groups, sh -c, aliases and git's own options", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    git(repo, "config", "alias.m", "merge");
    const refused = [
      `orchid run build --task X -- git -C ${bashPath(repo)} merge feat/x`,
      "orchid run build --task X -- git push origin HEAD:main",
      "npm run orchid -- run build -- git push origin main",
      `sh -c "git -C ${bashPath(repo)} merge feat/x"`,
      `bash -lc 'cd ${bashPath(repo)} && git merge feat/x'`,
      `eval "git push origin main"`,
      `env git -C ${bashPath(repo)} merge feat/x`,
      "env -u ORCHID_ROLE FOO=1 git push origin main",
      "command git push origin main",
      "timeout 60 git push origin main",
      "nohup git push origin main",
      "/usr/bin/git push origin main",
      `(cd ${bashPath(repo)}; git merge feat/x)`,
      "{ git push origin main; }",
      "git \\\npush origin main",
      "git -c alias.p=push p origin HEAD:main",
      `GIT_DIR=${bashPath(repo)}/.git git merge feat/x`,
      `git --git-dir=${bashPath(repo)}/.git --work-tree=${bashPath(repo)} merge feat/x`,
      `git --work-tree ${bashPath(repo)} --git-dir ${bashPath(repo)}/.git merge feat/x`,
      `git -C ${bashPath(repo)} m feat/x`,
      "echo $(git push origin main)",
    ];
    for (const command of refused) expect(landsOnBase(command, wt, "main", "origin"), command).toBeDefined();
    for (const command of [`git commit -m "wip; git push origin main"`, `echo 'git push origin main'`, "git log --merges main", `printf "%s" "git merge x" | cat`]) {
      expect(landsOnBase(command, repo, "main", "origin"), command).toBeUndefined();
    }
  });

  it("AC4: lets everyday commands through (table)", () => {
    const repo = tempRepo();
    git(repo, "commit", "-q", "--allow-empty", "-m", "second");
    const wt = addWorktree(repo, "x");
    const allowed: [string, string][] = [
      [repo, "git pull"],
      [repo, "git pull --ff-only"],
      [repo, "git pull --ff-only origin main"],
      [repo, "git merge -X theirs origin/main"],
      [repo, "git merge --ff-only origin/main"],
      [repo, "git rebase origin/main"],
      [repo, "git reset --soft HEAD~1"],
      [repo, "git reset --hard HEAD~1"],
      [repo, "git reset --hard origin/main"],
      [repo, "git status"],
      [repo, "git log main"],
      [repo, "git diff main...HEAD"],
      [repo, "git fetch origin"],
      [repo, "git stash"],
      [repo, `git commit -m "wip; git push origin main"`],
      [repo, "git push origin --tags"],
      [repo, "git push origin v1.0.0"],
      [wt, "git rebase --onto origin/main main"],
      [wt, "git rebase -X ours main"],
      [wt, `git rebase --exec "npm test" main`],
      [wt, "git branch -f old main"],
      [wt, "git merge main"],
      [wt, "git merge -m 'sync main' main"],
      [wt, "git rebase origin/main"],
      [wt, "git cherry-pick abc123"],
      [wt, "git checkout -b other main"],
      [wt, "git switch -c other main"],
      [wt, "git fetch origin main:main"],
      [wt, "git push origin feat/x"],
      [wt, "git push -u origin HEAD"],
      [wt, "git push"],
      [wt, "git pull"],
      [wt, "orchid run test --task T -- npm test"],
    ];
    for (const [cwd, command] of allowed) expect(landsOnBase(command, cwd, "main", "origin"), command).toBeUndefined();
  });

  it("AC4: expands ~ and $HOME, and treats an unknown $VAR path as possibly main", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    expect(expandPath("/x", "~/a")).toBe(path.join(homedir(), "a"));
    expect(expandPath("/x", "~")).toBe(homedir());
    expect(expandPath("/x", "$HOME/a")).toBe(path.join(homedir(), "a"));
    expect(expandPath("/x", "${HOME}/a")).toBe(path.join(homedir(), "a"));
    expect(expandPath("/x", "b")).toBe(windowsPath("/x/b"));
    expect(landsOnBase("cd $SOMEWHERE && git merge feat/x", wt, "main", "origin")).toBeDefined();
    expect(landsOnBase(`git -C "$TOP" merge feat/x`, wt, "main", "origin")).toBeDefined();
    expect(landsOnBase("cd $SOMEWHERE && git status", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase(`git -C "$TOP" push origin feat/x`, wt, "main", "origin")).toBeUndefined();
  });

  it("AC4: reads push targets from -c, the remote's saved push config, and push.default=upstream", () => {
    const a = tempRepo();
    const wtA = addWorktree(a, "x");
    expect(landsOnBase("git -c remote.origin.push=HEAD:main push origin", wtA, "main", "origin")).toBeDefined();
    git(a, "config", "remote.origin.push", "refs/heads/feat/x:refs/heads/main");
    expect(landsOnBase("git push origin", wtA, "main", "origin")).toBeDefined();
    expect(landsOnBase("git push", wtA, "main", "origin")).toBeDefined();

    const b = tempRepo();
    const wtB = addWorktree(b, "x");
    git(b, "config", "push.default", "upstream");
    git(b, "config", "branch.feat/x.merge", "refs/heads/main");
    expect(landsOnBase("git push", wtB, "main", "origin")).toBeDefined();
    git(b, "config", "branch.feat/x.merge", "refs/heads/feat/x");
    expect(landsOnBase("git push", wtB, "main", "origin")).toBeUndefined();
  });

  it("AC4: walks $( ) and backticks inside double quotes", () => {
    const repo = tempRepo();
    expect(landsOnBase(`echo "$(git merge feat/x)"`, repo, "main", "origin")).toBe("git merge feat/x");
    expect(landsOnBase('echo "`git push origin main`"', repo, "main", "origin")).toBe("git push origin main");
    expect(landsOnBase(`echo "$(git status)"`, repo, "main", "origin")).toBeUndefined();
  });

  it("AC4: fails closed where nesting is too deep: a self-calling alias, or eval upon eval", async () => {
    const repo = tempRepo();
    git(repo, "config", "alias.x", "!git x");
    git(repo, "config", "alias.y", "y");
    const started = Date.now();
    expect(landsOnBase("git x", repo, "main", "origin")).toMatch(/nested too deep/);
    expect(landsOnBase("git y", repo, "main", "origin")).toMatch(/nested too deep/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(landsOnBase("eval eval eval eval eval eval eval git status", repo, "main", "origin")).toMatch(/nested too deep/);
    const prefix = "eval ".repeat(8) + "git push https://";
    const deep = prefix + "a".repeat(112 - prefix.length) + ":sensitivevalue@host/repo";
    expect(landsOnBase(deep, repo, "main", "origin")).toContain(":[redact");
    expect(landsOnBase("eval eval git status", repo, "main", "origin")).toBeUndefined();
    const ci = repoWithCi();
    git(ci, "config", "alias.x", "!git x");
    const r = await bash(ci, ci, "git x");
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("too deeply to check");
  });

  it("AC4: skips heredoc bodies: the commit-message form, at the top level and inside $( )", async () => {
    const repo = tempRepo();
    const body = [
      "fix(merge): refuse landings",
      "",
      "git push origin main is now refused by the hook.",
      "git merge feat/x too; don't (really) try it.",
      'It says "use orchid stream pr".',
      "1) an unbalanced paren",
    ].join("\n");
    const allowed = [
      `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`,
      `git commit -m "$(cat <<"EOF"\n${body}\nEOF\n)"`,
      `git commit -m "$(cat <<EOF\n${body}\nEOF\n)"`,
      `git commit -m "$(cat <<-EOF\n\t${body.split("\n").join("\n\t")}\n\tEOF\n)"`,
      `orchid run build --task X -- git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`,
      `git commit -F - <<'EOF'\n${body}\nEOF`,
      `cat > notes.txt <<EOF\n${body}\nEOF\ngit status`,
      `echo "$(cat <<'A'\ngit push origin main\nA\n)" "$(cat <<'B'\ngit merge feat/x\nB\n)"`,
    ];
    for (const command of allowed) expect(landsOnBase(command, repo, "main", "origin"), command).toBeUndefined();
    // What follows a heredoc is still read.
    expect(landsOnBase(`cat > notes.txt <<'EOF'\ngit status\nEOF\ngit push origin main`, repo, "main", "origin")).toBe("git push origin main");
    expect(landsOnBase(`git commit -m "$(cat <<'EOF'\nmsg\nEOF\n)" && git push origin main`, repo, "main", "origin")).toBe("git push origin main");
    expect(landsOnBase(`echo "$(cat <<'EOF'\nmsg\nEOF\n)$(git merge feat/x)"`, repo, "main", "origin")).toBe("git merge feat/x");
    const read = parseShell("cat <<'EOF'\ngit push\nEOF\necho done");
    expect(read.ok && read.script.list.pipelines.map((p) => (p.items[0] as { words: { text: string }[] }).words.map((w) => w.text))).toEqual([["cat"], ["echo", "done"]]);

    const ci = repoWithCi();
    expect((await bash(ci, ci, `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`)).decision).toBeUndefined();
  });

  it("AC4: checks only the project's repository and its worktrees, not scratch repos", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "parser");
    const scratch = tempRepo();
    expect((await bash(repo, wt, `cd ${bashPath(scratch)} && git merge feat/x`)).decision).toBeUndefined();
    expect((await bash(repo, repo, `git -C ${bashPath(scratch)} push origin main`)).decision).toBeUndefined();
    expect((await bash(repo, scratch, "git push origin main")).decision).toBeUndefined();
    expect((await bash(repo, scratch, `cd ${bashPath(repo)} && git merge feat/parser`)).decision).toBe("deny");
    expect((await bash(repo, scratch, `git -C ${bashPath(wt)} push origin HEAD:main`)).decision).toBe("deny");
  });

  it("AC4: on main, merging FETCH_HEAD is a sync only after fetching main's upstream branch; so is branch -f main origin/main", () => {
    const remote = path.join(tempDir(), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-q", "origin", "main");
    const wt = addWorktree(repo, "x");
    git(wt, "commit", "-q", "--allow-empty", "-m", "work");
    git(wt, "push", "-q", "origin", "feat/x");

    expect(landsOnBase("git fetch origin main && git merge FETCH_HEAD", repo, "main", "origin")).toBeUndefined();
    expect(landsOnBase("git fetch origin main; git merge --ff-only FETCH_HEAD", repo, "main", "origin")).toBeUndefined();
    expect(landsOnBase("git fetch origin feat/x && git merge FETCH_HEAD", repo, "main", "origin")).toBe("git merge FETCH_HEAD");
    expect(landsOnBase("git fetch origin && git merge FETCH_HEAD", repo, "main", "origin")).toBe("git merge FETCH_HEAD");
    // Without a fetch in the command, FETCH_HEAD's own record decides.
    git(repo, "fetch", "-q", "origin", "main");
    expect(landsOnBase("git merge FETCH_HEAD", repo, "main", "origin")).toBeUndefined();
    git(repo, "fetch", "-q", "origin", "feat/x");
    expect(landsOnBase("git merge FETCH_HEAD", repo, "main", "origin")).toBe("git merge FETCH_HEAD");

    expect(landsOnBase("git branch -f main origin/main", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase("git checkout -B main origin/main", wt, "main", "origin")).toBeUndefined();
    expect(landsOnBase("git branch -f main feat/x", wt, "main", "origin")).toBeDefined();
    expect(landsOnBase("git branch -f main", wt, "main", "origin")).toBeDefined();
  });

  it("#73: FETCH_HEAD from main's upstream counts however the remote URL is written (user@, ssh://, scp-style, https)", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", "https://github.com/owner/repo");
    const sha = git(repo, "rev-parse", "HEAD").trim();
    // git writes FETCH_HEAD's URL with user@ dropped and .git trimmed: an scp-style remote comes out as `github.com:owner/repo`.
    const forms = ["https://github.com/owner/repo", "https://github.com/owner/repo.git", "git@github.com:owner/repo.git", "github.com:owner/repo", "ssh://git@github.com/owner/repo.git", "ssh://github.com/owner/repo"];
    for (const remote of forms) {
      git(repo, "remote", "set-url", "origin", remote);
      for (const written of forms) {
        writeFileSync(path.join(repo, ".git", "FETCH_HEAD"), `${sha}\t\tbranch 'main' of ${written}\n`);
        expect(landsOnBase("git merge FETCH_HEAD", repo, "main", "origin"), `${remote} vs ${written}`).toBeUndefined();
      }
      // Another repository, owner or host, a local path that only looks like the URL
      // (`git fetch github.com/owner/repo main`), or plain http or git:// is not main's upstream.
      for (const other of ["github.com:owner/other", "git@github.com:someone/repo.git", "https://gitlab.com/owner/repo", "github.com/owner/repo", "./github.com/owner/repo", "http://github.com/owner/repo", "git://github.com/owner/repo"]) {
        writeFileSync(path.join(repo, ".git", "FETCH_HEAD"), `${sha}\t\tbranch 'main' of ${other}\n`);
        expect(landsOnBase("git merge FETCH_HEAD", repo, "main", "origin"), `${remote} vs ${other}`).toBe("git merge FETCH_HEAD");
      }
    }
    // A port belongs to the host: ssh://host:2222/o/r is not scp-style host:2222/o/r (path 2222/o/r).
    git(repo, "remote", "set-url", "origin", "ssh://git@GitHub.com:2222/owner/repo.git");
    const merge = (written: string) => {
      writeFileSync(path.join(repo, ".git", "FETCH_HEAD"), `${sha}\t\tbranch 'main' of ${written}\n`);
      return landsOnBase("git merge FETCH_HEAD", repo, "main", "origin");
    };
    expect(merge("ssh://github.com:2222/owner/repo")).toBeUndefined();
    expect(merge("github.com:2222/owner/repo")).toBe("git merge FETCH_HEAD");
    expect(merge("ssh://github.com/owner/repo")).toBe("git merge FETCH_HEAD");
    // A local remote is compared as written.
    git(repo, "remote", "set-url", "origin", "/srv/git/repo.git");
    expect(merge("/srv/git/repo")).toBeUndefined();
    expect(merge("srv/git/repo")).toBe("git merge FETCH_HEAD");
  });

  it("AC4: says when a directory could not be resolved, and suggests a literal path", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "parser");
    expect(landsOnBase(`cd "$(git rev-parse --show-toplevel)" && git merge feat/x`, wt, "main", "origin")).toContain(UNRESOLVED);
    const r = await bash(repo, wt, `cd "$(git rev-parse --show-toplevel)" && git merge feat/x`);
    expect(r.decision).toBe("deny");
    expect(r.reason).toContain("could not resolve");
    expect(r.reason).toContain("Use a literal path");
    expect((await bash(repo, wt, `cd "$(git rev-parse --show-toplevel)" && git status`)).decision).toBeUndefined();
  });

  it("reads commands as bash does before matching them, and fails closed on values it cannot know", async () => {
    const repo = repoWithCi();
    const wt = addWorktree(repo, "x");
    // Matched on parsed names, not on the raw text.
    expect((await bash(repo, repo, "gi''t merge feat/x")).decision).toBe("deny");
    expect((await bash(repo, wt, "g\\it push origin HEAD:main")).decision).toBe("deny");
    // Refs and branches named through expansions are unknown.
    for (const command of ["B=main; git push origin HEAD:$B", `git push origin "$(echo main)"`, "git push origin HEAD:ma{in,}", "for b in main; do git push origin $b; done", "$GIT push origin main"]) {
      expect(landsOnBase(command, wt, "main", "origin"), command).toContain("could not resolve");
    }
    const unknown = await bash(repo, wt, "B=main; git push origin HEAD:$B");
    expect(unknown.decision).toBe("deny");
    expect(unknown.reason).toContain("Write the branch or ref literally");
    // Where commands run: subshells keep their cd, cd - and pushd/popd come back.
    for (const command of ["(cd /tmp); git merge feat/x", "cd /tmp && cd - && git merge feat/x", "pushd /tmp; popd; git merge feat/x", "cd /tmp | cat; git merge feat/x"]) {
      expect(landsOnBase(command, repo, "main", "origin"), command).toBeDefined();
    }
    // Arithmetic is not a heredoc; wrappers that hide a ref write are seen through or refused.
    for (const command of ["echo $((1<<2))\ngit push origin main", "echo x | xargs git push", "flock /tmp/l git push origin main", "flock /tmp/l -c 'git push origin main'", "fish -c 'git push origin main'", "echo x | git update-ref --stdin", "watch git push origin main"]) {
      expect(landsOnBase(command, wt, "main", "origin"), command).toBeDefined();
    }
    // case ... esac is read: the merge in its arm is seen.
    const inCase = await bash(repo, repo, "case x in *) git merge feat/x;; esac");
    expect(inCase.decision).toBe("deny");
    expect(inCase.reason).toContain("would land work on main");
    // Everyday commands with expansions still pass.
    for (const command of ["B=feat; echo $B", `git log "$X"`, "cd /tmp && cd - && git status", `git commit -m "$(date)"`, "echo $((1<<2))", "case x in *) ls;; esac"]) {
      expect(landsOnBase(command, wt, "main", "origin"), command).toBeUndefined();
    }
  });

  it("refuses each way of landing on main (table, one row per guard rule)", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "x");
    const refused: [string, string, string][] = [
      ["top-level backticks", repo, "echo `git push origin main`"],
      ["sudo wrapper", wt, "sudo git push origin main"],
      ["switch -C onto main", wt, "git switch -C main x"],
      ["switch --force-create onto main", wt, "git switch --force-create main x"],
      ["branch -C copies onto main", wt, "git branch -C x main"],
      ["push --mirror", wt, "git push --mirror origin"],
      ["octopus merge on main with upstream first", repo, "git merge origin/main feat/x"],
      ["pull of main plus another branch", repo, "git pull origin main feat/x"],
    ];
    for (const [rule, cwd, command] of refused) expect(landsOnBase(command, cwd, "main", "origin"), rule).toBeDefined();

    // Push config: matching pushes every branch, a ":" refspec pushes matching branches too.
    const m = tempRepo();
    const wtM = addWorktree(m, "x");
    git(m, "config", "push.default", "matching");
    expect(landsOnBase("git push", wtM, "main", "origin"), "push.default=matching").toBeDefined();
    const c = tempRepo();
    const wtC = addWorktree(c, "x");
    git(c, "config", "remote.origin.push", ":");
    expect(landsOnBase("git push origin", wtC, "main", "origin"), "remote push refspec :").toBeDefined();
    // An empty FETCH_HEAD says nothing came from main's upstream.
    const e = tempRepo();
    writeFileSync(path.join(e, ".git", "FETCH_HEAD"), "");
    git(e, "remote", "add", "origin", "https://example.com/e.git");
    expect(landsOnBase("git merge FETCH_HEAD", e, "main", "origin"), "empty FETCH_HEAD").toBeDefined();

    // Nesting past the limit fails closed: a worker's deeply wrapped stream merge is refused.
    let deep = "orchid stream merge parser";
    for (let i = 0; i < 8; i++) deep = `sh -c ${JSON.stringify(deep)}`;
    expect(runsStreamMerge(deep, "/")).toBe(true);
    const ci = repoWithCi();
    expect((await bash(ci, ci, deep, { agent_id: "sub-1" })).decision).toBe("deny");
  });

  it("recognises orchid run through node and its built CLI", () => {
    expect(runsStreamMerge("node /opt/orchid/dist/cli.js stream merge s", "/")).toBe(true);
    expect(runsStreamMerge("node dist/cli/main.js stream merge s", "/")).toBe(true);
    expect(runsStreamMerge("node scripts/build.js stream merge s", "/")).toBe(false);
  });

  it("AC2: refuses orchid stream merge from a worker however it is wrapped", async () => {
    const repo = repoWithCi();
    const worker = await bash(repo, repo, "orchid run build --task X -- env -u ORCHID_ROLE orchid stream merge parser", { agent_id: "sub-1" });
    expect(worker.decision).toBe("deny");
    expect(worker.reason).toContain("workers do not merge streams");
    expect((await bash(repo, repo, `bash -c "npm run orchid -- stream merge parser"`, { agent_id: "sub-1" })).decision).toBe("deny");
    expect((await bash(repo, repo, `git commit -m "orchid stream merge docs"`, { agent_id: "sub-1" })).decision).toBeUndefined();
    expect((await bash(repo, repo, "orchid stream merge parser")).decision).toBeUndefined();
  });
});
