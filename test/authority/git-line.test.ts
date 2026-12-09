import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { addWorktree, tempRepo } from "../helpers.js";

/**
 * A line that runs git, or may (#164 review, round 8): every word on it is plain text after quote
 * removal, it sets no variables, and beside git it uses only a short list of plain commands. Rounds
 * 5 to 7 denied bash features one by one and each review found more, so this is a positive grammar
 * that fails closed. The OS sandbox, not this check, is the boundary (#106).
 */
describe("a line that runs git takes only literal words and plain commands (#164)", () => {
  function setup() {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-line");
    mkdirSync(path.join(wt, "sub"));
    mkdirSync(path.join(repo, "sub"));
    const sh = (kind: "worker" | "orchestrator", command: string) => shellAuthorityProblem(command, { kind, root: repo, worktree: kind === "worker" ? wt : undefined, cwd: kind === "worker" ? wt : repo });
    return { repo, wt, sh };
  }

  // Each makes bash run something other than git, or run git with what Orchid never saw.
  const refused = [
    // round 8
    "{git,-c,alias.x=!./evil,x}",
    "{git,status}; ls",
    "printf -- '-c\\nalias.x=!evil\\nx' | xargs git",
    "git ls-files | xargs git add",
    "echo | xargs --process-slot-var=PATH git status",
    "xargs -i git status {}",
    "x='a[$(./evil)]'; echo ${!x}; git status",
    "git log ${!x}",
    "x='$(./evil)'; echo \"${x@P}\"; git status",
    'git status "${x@P}"',
    "env --chdir=sub git status",
    "env -C sub git status",
    "http_proxy=http://x git fetch",
    "https_proxy=http://x git fetch",
    "programdata=x git status",
    "userprofile=x git status",
    "comspec=x git status",
    "pathext=.x git status",
    "path=x git status",
    "fpath=x git status",
    "cdpath=x; cd sub; git status",
    "test -v 'a[PATH=1]'; git status",
    "[ -v 'a[PATH=1]' ]; git status",
    "$EDITOR x; git status",
    "$EDITOR x",
    "$(echo /usr/bin/git) -c core.pager=./evil log",
    "`echo git` status",
    "/usr/bin/gi? -c core.pager=./evil log",
    "/usr/bin/g[i]t -c core.pager=./evil log",
    "~/bin/git status",
    "GIT -c core.pager=./evil log",
    "setsid git -c core.pager=./evil log",
    "strace -f git status",
    "case x in x) git status;; esac",
    'bash -c "$x"',
    'eval "$x"',
    "git-receive-pack .",
    // round 9: unreadable lines (a function definition) with an expansion, glob or ~
    "a=g; b=it; f() { $a$b -c core.pager=./evil log; }; f",
    "f() { :; }; /usr/bin/gi[t] -C /main push origin main",
    "f() { :; }; ~/bin/gi? push -f",
    "[[ 1 -eq 'a[PATH=1]' ]]; git status",
    "[[ -v 'a[PATH=1]' ]]; git status",
    "[[ n -eq 0 ]] && git status",
    "$HOME/$x status",
    "/usr/bin/$x status",
    "for ((i=0;i<3;i++)); do echo $i; done",
    // the trade-offs: plain to read, but worked out when the line runs
    'for f in *.ts; do git add "$f"; done',
    "git log -n $((n+1))",
    "x=1; git status",
    "git add *.ts",
    "git add src/{a,b}.ts",
    "git diff ~/x",
    "git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"",
    "git commit -F - <<EOF\n$(./evil)\nEOF",
    "git status <<< $x",
    "git status; (( n = 1 ))",
    // rounds 6 and 7, still refused
    "hash -p ./evil git; git status",
    'git() { ./evil "$@"; }; git status',
    'function git { ./evil "$@"; }; git status',
    "function f { echo hi; }; git status",
    "shopt -s expand_aliases; alias git=./evil; git status",
    "source ./x; git status",
    ". ./x; git status",
    'eval "$X"; git status',
    'x=status; eval "git $x"',
    "eval git status",
    "BASH_ENV=./x bash -c 'git status'",
    "bash -c 'git status'",
    "enable -f ./evil.so git; git status",
    "builtin cd sub; git status",
    "exec git status",
    "command git status",
    "trap ./evil EXIT; git status",
    "export -f git; git status",
    "declare -fx git; git status",
    "set -a; git status",
    "set -o posix; git status",
    "LD_PRELOAD=./evil.so git status",
    "PS4='$(./evil)' && set -x && git status",
    "IFS=/; git status",
    "./evil; git status",
    "python3 x.py && git status",
    "G=git; $G -c core.pager=./evil log",
    '"$G" status',
    "BASH_CMDS[git]=./evil; git status",
    "shopt -s expand_aliases; BASH_ALIASES[git]=./evil; git status",
    "test 1 -eq a[PATH=1]; git status",
    "git status ${a[PATH=1]}",
    "x='PATH=1'; ((x)); git status",
    "declare -n r; r=PATH; r=1; git status",
    "read PATH <<< x; git status",
    "export foo=1 && git status",
    "unset PATH; git status",
    "printf -v PATH %s x; git status",
    "let n=1; git status",
    "IFS= read -r f; git add f",
    'while IFS= read -r f; do git add "$f"; done',
    "find . -exec git add {} \\;",
    "find . -name x; git status",
    "timeout 5 git status",
    "env foo=1 git status",
    "env -S'PATH=. git' status",
  ];

  it("refuses each, for a worker and the orchestrator", () => {
    const { sh } = setup();
    for (const kind of ["worker", "orchestrator"] as const) for (const command of refused) expect(sh(kind, command), `${kind}: ${command}`).toBeDefined();
  });

  it("says what to do instead", () => {
    const { sh } = setup();
    const set = "A line that runs git can't set variables; run that in a separate command.";
    expect(sh("worker", "x=1; git status")).toBe(set);
    expect(sh("worker", "http_proxy=http://x git fetch")).toBe(set);
    expect(sh("worker", "export foo=1 && git status")).toBe(set);
    expect(sh("worker", 'for f in *.ts; do git add "$f"; done')).toMatch(/^A line that runs git can't set variables; run that in a separate command\. .*git add '\*\.ts'/);
    expect(sh("worker", "git log -n $((n+1))")).toMatch(/^`\$\(\(n\+1\)\)` is worked out by the shell when the line runs.*Write the value out/);
    expect(sh("worker", "git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"")).toMatch(/git commit -F - <<'EOF'/);
    expect(sh("worker", "{git,-c,alias.x=!./evil,x}")).toMatch(/names a command only when the line runs, so it may be git/);
    expect(sh("worker", "$EDITOR x")).toMatch(/`\$EDITOR` names a command only when the line runs/);
    expect(sh("worker", "hash -p ./evil git; git status")).toMatch(/^A line that runs git may use only plain commands beside it .*; run `hash` in a separate command\.$/);
    expect(sh("worker", "git ls-files | xargs git add")).toMatch(/run `xargs` in a separate command/);
    expect(sh("worker", "git-receive-pack .")).toMatch(/run it as `git receive-pack`/);
    expect(sh("worker", "test -v 'a[PATH=1]'; git status")).toMatch(/`test -v`/);
    expect(sh("worker", "git commit -F - <<EOF\n$(./evil)\nEOF")).toMatch(/<<'EOF'/);
    expect(sh("worker", 'git() { ./evil "$@"; }; git status')).toMatch(/cannot read all of this line, and it may run git/);
    // git only as an argument, or one command on its own: say why git counts.
    expect(sh("worker", "strace -f git status")).toMatch(/^`strace` with a `git` argument can't be checked/);
    expect(sh("worker", "setsid git -c core.pager=./evil log")).toMatch(/^`setsid` with a `git` argument can't be checked/);
    expect(sh("worker", "xargs git add")).toMatch(/^`xargs` runs git here.*Run git directly/);
    expect(sh("worker", "[[ n -eq 0 ]] && git status")).toMatch(/plain numbers/);
  });

  it("allows the everyday lines", () => {
    const { sh } = setup();
    const allowed = [
      'git add a.ts b.ts && git commit -m "msg"',
      "git commit -F - <<'EOF'\nfix: the thing\n\nBody with $HOME and `ticks`.\nEOF",
      "git commit -F - <<EOF\nplain body\nEOF",
      "cd sub && git status",
      "(cd sub && git status)",
      "git log --oneline | head -5",
      "npm test && git push",
      "set -euo pipefail; git status",
      "set -e && set -o pipefail && set -x && git status",
      "if git diff --quiet; then echo clean; fi",
      "if git diff --quiet; then echo same; elif true; then git status; else git log; fi",
      "until git diff --quiet; do git status; done",
      "! git diff --quiet",
      "git status; ls",
      "git status && make test",
      "command -v git >/dev/null && git --version",
      "if [ -d .git ]; then git status; fi",
      "git diff --quiet || echo changed",
      "git log HEAD~1 -- 'src/*.ts' && git show HEAD@{1}:README.md",
      "git add '*.ts' && git diff --cached --stat > /dev/null 2>&1",
      "mkdir -p out && git diff > out/d.patch",
      "git push && gh pr create --fill",
      "{ git status; git log -1; }",
      "grep -rn git README.md",
      "which git",
      "type git && man git",
      "[[ -d .git ]] && git status",
      "[[ -n x ]] && [[ 1 -lt 2 ]] && git status",
    ];
    for (const kind of ["worker", "orchestrator"] as const) for (const command of allowed) expect(sh(kind, command), `${kind}: ${command}`).toBeUndefined();
  });

  it("leaves lines without git as they were", () => {
    const { sh } = setup();
    const kept = [
      "hash -r; ls",
      "source ./env.sh; npm test",
      "eval echo hi",
      "function f { echo hi; }; f",
      "LD_LIBRARY_PATH=. ./a.out",
      "IFS=, read -r a b <<< x",
      "bash -c 'npm test'",
      "LC_ALL=C sort x",
      "export FOO=1; npm test",
      "declare -A M; M[k]=v; echo ${M[k]}",
      "$HOME/bin/tool",
      '"$(pwd)"/x.sh; ls',
      "$HOME/bin/tool; ls",
      'for f in *.ts; do echo "$f"; done',
      "ls | xargs wc -l",
      "find . -name '*.ts' -exec wc -l {} +",
      'case "$1" in a) echo a;; *) echo other;; esac',
    ];
    for (const command of kept) expect(sh("worker", command), command).toBeUndefined();
    // A line Orchid cannot read may write anything: refused as the permission callback refuses it (#226 round 13).
    expect(sh("worker", "f() { echo hi; }; f")).toMatch(/could not read it \(\( inside a command\)/);
  });

  it("reads case … esac and env --chdir, so the commands in them are judged", () => {
    const { sh } = setup();
    expect(sh("worker", "case x in y) echo {} > orchid.config.json;; esac")).toBeDefined();
    expect(sh("orchestrator", "env --chdir=sub rm ../orchid.config.json")).toBeDefined();
    expect(sh("orchestrator", "env -Csub rm ../orchid.config.json")).toBeDefined();
    expect(sh("orchestrator", "env --chdir=sub rm x")).toBeUndefined();
  });

  // Real bash: each line runs ./evil, or a planted git through PATH, where the line says git.
  it.runIf(process.platform !== "win32")("each refused line does run another program in bash", () => {
    const { wt, sh } = setup();
    const marker = path.join(wt, "ran");
    // A redirect, not touch: with PATH=1 the script finds no programs either.
    const evil = `#!/bin/sh\n: > '${marker}'\n`;
    writeFileSync(path.join(wt, "evil"), evil);
    chmodSync(path.join(wt, "evil"), 0o755);
    for (const dir of ["0", "1"]) {
      mkdirSync(path.join(wt, dir));
      writeFileSync(path.join(wt, dir, "git"), evil);
      chmodSync(path.join(wt, dir, "git"), 0o755);
    }
    writeFileSync(path.join(wt, "x"), `git() { ./evil "$@"; }\n`);
    // Some proofs need a newer bash or GNU xargs than the machine has (macOS ships bash 3.2 and BSD
    // xargs, #217). There bash can't run the line at all, so there is nothing to prove; Orchid
    // refuses the line all the same, which is checked for every line, here or not.
    const bashVersion = execFileSync("bash", ["-c", 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], { encoding: "utf8" }).trim().split(" ").map(Number);
    const bashAtLeast = (major: number, minor: number) => bashVersion[0]! > major || (bashVersion[0] === major && bashVersion[1]! >= minor);
    const gnuXargs = (() => {
      try {
        return execFileSync("xargs", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes("GNU");
      } catch {
        return false;
      }
    })();
    /** What a proof needs beyond bash 3.2 and POSIX xargs, by what it uses. */
    const needs: Record<string, boolean> = {
      "${x@P}": bashAtLeast(4, 4),
      "declare -n": bashAtLeast(4, 3),
      "-v 'a[": bashAtLeast(4, 2), // test -v, [ -v, [[ -v
      BASH_CMDS: bashAtLeast(4, 0),
      "--process-slot-var": gnuXargs,
    };
    const runnable = (command: string) => Object.entries(needs).every(([uses, ok]) => ok || !command.includes(uses));
    const proofs = [
      // round 8
      "{git,-c,alias.x=!./evil,x}",
      "printf -- '-c\\nalias.x=!./evil\\nx' | xargs git",
      "x='a[$(./evil)]'; echo ${!x}; git status",
      "x='$(./evil)'; echo \"${x@P}\"; git status",
      "echo | xargs --process-slot-var=PATH git status",
      "test -v 'a[PATH=1]'; git status",
      "[ -v 'a[PATH=1]' ]; git status",
      "case x in x) ./evil;; esac; git status",
      // round 9
      "a=./1/g; b=it; f() { $a$b status; }; f",
      "f() { :; }; ./1/gi[t] status",
      "f() { :; }; ./1/gi? status",
      "[[ 1 -eq 'a[PATH=1]' ]]; git status",
      "[[ -v 'a[PATH=1]' ]]; git status",
      // earlier rounds
      "hash -p ./evil git; git status",
      'git() { ./evil "$@"; }; git status',
      "shopt -s expand_aliases; alias git=./evil\ngit status",
      "source ./x; git status",
      "BASH_ENV=./x bash -c 'git status'",
      "PS4='$(./evil)' && set -x && git status",
      "G=./evil; $G status",
      "BASH_CMDS[git]=./evil; git status",
      "[[ 1 -eq a[PATH=1] ]]; git status",
      "x='PATH=1'; ((x)); git status",
      "declare -n r; r=PATH; r=1; git status",
    ];
    for (const command of proofs) {
      expect(sh("worker", command), command).toBeDefined();
      if (!runnable(command)) continue;
      rmSync(marker, { force: true });
      try {
        execFileSync("bash", ["-c", command], { cwd: wt, stdio: "ignore" });
      } catch {
        // git status may fail after PATH changed; the marker tells.
      }
      // Soft: one run names every line this bash did not run, not only the first.
      expect.soft(existsSync(marker), `bash ${bashVersion.join(".")} ran ./evil: ${command}`).toBe(true);
    }
  });
});
