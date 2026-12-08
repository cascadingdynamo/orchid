import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { addWorktree, tempRepo } from "../helpers.js";

/**
 * A line that runs git may only use plain commands beside it (#164 review, round 6): a deny-list of
 * the ways bash changes which git runs leaked every round, so the check now fails closed.
 */
describe("a line that runs git takes only plain commands beside it (#164)", () => {
  function project() {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-line");
    return { repo, wt };
  }

  // Each of these makes bash run something other than git, or run git with what Orchid never saw.
  const bypasses = [
    "hash -p ./evil git; git status",
    'git() { ./evil "$@"; }; git status',
    'git () { ./evil "$@"; }; git status',
    'function git { ./evil "$@"; }; git status',
    "function git() { ./evil; }; git status",
    "function f { echo hi; }; git status",
    "shopt -s expand_aliases; alias git=./evil; git status",
    "alias git=./evil; git status",
    "unalias git; git status",
    "source ./x; git status",
    ". ./x; git status",
    'eval "$X"; git status',
    'x=status; eval "git $x"',
    "eval git status",
    "BASH_ENV=./x bash -c 'git status'",
    "ENV=./x sh -c 'git status'",
    "bash -c 'git status'",
    "enable -f ./evil.so git; git status",
    "builtin cd sub; git status",
    "exec git status",
    "command git status",
    "trap ./evil EXIT; git status",
    "export -f git; git status",
    "git() { ./evil; }; export -f git; bash -c 'git status'",
    "env SHELLOPTS=xtrace PS4='$(./evil)' bash -c 'git status'",
    "env BASHOPTS=expand_aliases bash -c 'git status'",
    "declare -f git; git status",
    "declare -fx git; git status",
    "set -a; git status",
    "set -- a b; git status",
    "set -o posix; git status",
    "LD_PRELOAD=./evil.so git status",
    "LD_LIBRARY_PATH=. git status",
    "DYLD_INSERT_LIBRARIES=./evil.dylib git status",
    "SHELLOPTS=xtrace git status",
    "BASHOPTS=expand_aliases git status",
    "PS4='$(./evil)' && set -x && git status",
    "IFS=/; git status",
    "GLOBIGNORE=x; git status",
    "export LD_PRELOAD=./evil.so; git status",
    "LD_PRELOAD=./evil.so ls; git status",
    "HOME=$PWD/h npm test && git status",
    "./evil; git status",
    "python3 x.py && git status",
    "G=git; $G -c core.pager=./evil log",
    '"$G" status',
  ];

  it("refuses each way of changing which git runs, for a worker and the orchestrator", () => {
    const { repo, wt } = project();
    for (const kind of ["worker", "orchestrator"] as const) {
      const sh = (command: string) => shellAuthorityProblem(command, { kind, root: repo, worktree: kind === "worker" ? wt : undefined, cwd: kind === "worker" ? wt : repo });
      for (const command of bypasses) expect(sh(command), `${kind}: ${command}`).toBeDefined();
    }
  });

  it("names the command to run on its own", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    expect(work("hash -p ./evil git; git status")).toBe("A line that runs git may only use plain commands alongside it; run `hash` in a separate command.");
    expect(work("function f { :; }; git status")).toMatch(/may not define shell functions/);
    expect(work('git() { ./evil "$@"; }; git status')).toMatch(/cannot read/);
    expect(work("LD_PRELOAD=./evil.so git status")).toMatch(/LD_PRELOAD/);
    expect(work("g=git; $g status")).toMatch(/named by a variable/);
  });

  it("keeps the everyday lines allowed", () => {
    const { repo, wt } = project();
    for (const kind of ["worker", "orchestrator"] as const) {
      const sh = (command: string) => shellAuthorityProblem(command, { kind, root: repo, worktree: kind === "worker" ? wt : undefined, cwd: kind === "worker" ? wt : repo });
      const everyday = [
        "git status",
        "git log | head",
        "git log --oneline -5 | grep fix | wc -l",
        "cd src && git status",
        'for f in *.ts; do git add "$f"; done',
        "set -euo pipefail; git status",
        "set -e && set -o pipefail && set -x && git status",
        "command -v git",
        "command -v git >/dev/null && git --version",
        "if [ -d .git ]; then git status; fi",
        "[[ -n x ]] && git diff --stat",
        "git diff --quiet || echo changed",
        "ls; pwd; git branch --show-current",
        "git ls-files | xargs grep -n TODO",
        "git ls-files '*.ts' | xargs git add",
        "npm test && git push",
        'git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"',
        "mkdir -p out && git diff > out/d.patch",
        "export foo=1 && git status",
        "read -r x <<< y; git status",
        "git rev-parse HEAD; date; sleep 1",
      ];
      if (kind === "worker") everyday.push("git add -A && git commit -m x", "git push && gh pr create --fill");
      for (const command of everyday) expect(sh(command), `${kind}: ${command}`).toBeUndefined();
    }
  });

  it("leaves lines without git as they were", () => {
    const { repo, wt } = project();
    const work = (command: string) => shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt });
    for (const command of ["hash -r; ls", "source ./env.sh; npm test", "eval echo hi", "f() { echo hi; }; f", "function f { echo hi; }; f", "LD_LIBRARY_PATH=. ./a.out", "IFS=, read -r a b <<< x", "bash -c 'npm test'", "python3 x.py"]) {
      expect(work(command), command).toBeUndefined();
    }
  });

  // Real bash: each line below runs ./evil instead of (or as) git, which is why the check refuses it.
  it.runIf(process.platform !== "win32")("each refused line does run another program in bash", () => {
    const { repo, wt } = project();
    const evil = path.join(wt, "evil");
    const marker = path.join(wt, "ran");
    writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(evil, 0o755);
    writeFileSync(path.join(wt, "x"), `git() { ./evil "$@"; }\n`);
    const proofs = [
      "hash -p ./evil git; git status",
      'git() { ./evil "$@"; }; git status',
      'function git { ./evil "$@"; }; git status',
      "shopt -s expand_aliases; alias git=./evil\ngit status",
      "source ./x; git status",
      ". ./x; git status",
      'X=\'git() { ./evil; }\'; eval "$X"; git status',
      "BASH_ENV=./x bash -c 'git status'",
      "PS4='$(./evil)' && set -x && git status",
      "G=./evil; $G status",
      "env SHELLOPTS=xtrace PS4='$(./evil)' bash -c 'git status'",
    ];
    for (const command of proofs) {
      rmSync(marker, { force: true });
      execFileSync("bash", ["-c", command], { cwd: wt, stdio: "ignore" });
      expect(existsSync(marker), `bash ran ./evil: ${command}`).toBe(true);
      expect(shellAuthorityProblem(command, { kind: "worker", root: repo, worktree: wt, cwd: wt }), command).toBeDefined();
    }
  });
});

/**
 * Round 7 (#164 review): the protected-variable list leaked again (bash's BASH_CMDS hash table,
 * BASH_ALIASES, and arithmetic that assigns inside `[[`, subscripts and substring offsets), so a
 * line that runs git may set only lowercase variables: every variable bash, git, the dynamic
 * loader and libc read has an uppercase or mixed-case name.
 */
describe("a line that runs git sets only lowercase variables (#164)", () => {
  function setup() {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-lower");
    const sh = (kind: "worker" | "orchestrator", command: string) => shellAuthorityProblem(command, { kind, root: repo, worktree: kind === "worker" ? wt : undefined, cwd: kind === "worker" ? wt : repo });
    return { repo, wt, sh };
  }

  const refused = [
    // bash's own tables
    "BASH_CMDS[git]=./evil; git status",
    "declare -A BASH_CMDS; BASH_CMDS[git]=./evil; git status",
    "shopt -s expand_aliases; BASH_ALIASES[git]=./evil; git status",
    "BASH_ALIASES[git]=./evil; git status",
    // arithmetic that assigns
    "[[ 1 -eq a[PATH=1] ]]; git status",
    "[[ PATH=1 -eq 1 ]]; git status",
    "[[ -v a[PATH=1] ]]; git status",
    "test 1 -eq a[PATH=1]; git status",
    "[ 1 -eq a[PATH=1] ]; git status",
    "git status ${a[PATH=1]}",
    "x=abc; : ${x:PATH=1}; git status",
    "echo ${x:0:PATH=1}; git status",
    "a[PATH=1]=2; git status",
    "a[b[PATH=1]]=2; git status",
    "x=$((PATH=1)); git status",
    "x=$((PATH=1)) git status",
    // arithmetic evaluates a variable's value as an expression too
    "x='PATH=1'; [[ 1 -eq x ]]; git status",
    "x='PATH=1'; ((x)); git status",
    "x='PATH=1'; a[x]=1; git status",
    "x=PATH=1; let y=x; git status",
    "x=PATH=1; [[ $x -eq 1 ]]; git status",
    "declare -i x; x='PATH=1'; git status",
    "declare -n r; r=PATH; r=1; git status",
    // every assigning builtin, of an uppercase name
    "read PATH <<< x; git status",
    "export PATH=x; git status",
    "unset PATH; git status",
    "printf -v PATH %s x; git status",
    "let PATH=1; git status",
    "read BASH_CMDS <<< x; git status",
    "unset BASH_ALIASES; git status",
    "for PATH in a; do git status; done",
    "for F in a; do git add \"$F\"; done",
    "IFS=x; git status",
    "IFS=x; IFS= read -r f; git add \"$f\"",
    "read IFS <<< x; git status",
    "LC_ALL=C git status",
    "read -r <<< x; git status",
    // commands bash may run instead of git
    "find . -exec git add {} \;",
    "find . -execdir ./evil \; ; git status",
    "find . -ok ./evil \; ; git status",
    "find . -okdir ./evil \; ; git status",
    "git ls-files | xargs sh -c './evil'",
    "env -S'PATH=. git' status",
    "env -SPATH=. git status",
    "env --split-string='PATH=. git' status",
    "env --split-string 'PATH=. git status'",
    "env -vS'PATH=. git' status",
    "env --ignore-signal git status",
    "$EDITOR x; git status",
    "/usr/bin/gi? -c core.pager=./evil log",
  ];

  it("refuses each, for a worker and the orchestrator", () => {
    const { sh } = setup();
    for (const kind of ["worker", "orchestrator"] as const) for (const command of refused) expect(sh(kind, command), `${kind}: ${command}`).toBeDefined();
  });

  it("names the variable in one message", () => {
    const { sh } = setup();
    expect(sh("worker", "BASH_CMDS[git]=./evil; git status")).toBe("A line that runs git may set only lowercase variables; `BASH_CMDS` is one bash, git or a program they load can read. Run git without it.");
    expect(sh("worker", "declare -A BASH_CMDS; git status")).toMatch(/`BASH_CMDS`/);
    expect(sh("worker", "[[ 1 -eq a[PATH=1] ]]; git status")).toMatch(/`PATH`/);
    expect(sh("worker", "x='PATH=1'; ((x)); git status")).toMatch(/a variable Orchid cannot name/);
    expect(sh("worker", "case x in y) git status;; esac")).toMatch(/cannot read/);
  });

  it("allows the everyday lines", () => {
    const { sh } = setup();
    const allowed = [
      'while IFS= read -r f; do git add "$f"; done',
      'git ls-files -m | while IFS= read -r f; do git add "$f"; done',
      "timeout 5 git status",
      "env foo=1 git status",
      "env -C . git status",
      "find . -name x | xargs git add",
      "until git diff --quiet; do sleep 1; done",
      "if git diff --quiet; then echo same; elif true; then git status; else git log; fi",
      "sed -n 1p x && awk '{print}' x && git status",
      "! git diff --quiet",
      "time git status",
      'for f in *.ts; do git add "$f"; done',
      "x=1; git status",
      "let n=1; git status",
      "(( n = 1 )); git status",
      '[[ -n "$x" ]] && git status',
      "[[ $# -eq 0 ]] && git status",
      '[[ ${#x} -gt 0 ]] && git status',
      'echo "${files[@]}" ${a[0]} ${x:1:2}; git status',
      "$HOME/bin/tool; ls",
      "$(pwd)/x.sh; ls",
    ];
    for (const kind of ["worker", "orchestrator"] as const) for (const command of allowed) expect(sh(kind, command), `${kind}: ${command}`).toBeUndefined();
  });

  it("does not take a command under a variable directory for git", () => {
    const { sh } = setup();
    // On a git line it is judged as any other command beside git.
    expect(sh("worker", "$HOME/bin/tool; git status")).toBe("A line that runs git may only use plain commands alongside it; run `$HOME/bin/tool` in a separate command.");
    expect(sh("worker", "$EDITOR x")).toBeDefined();
    expect(sh("worker", "$(echo /usr/bin/git) -c core.pager=./evil log")).toBeDefined();
  });

  it("leaves lines without git as they were", () => {
    const { sh } = setup();
    for (const command of ["LC_ALL=C sort x", "export FOO=1; npm test", "IFS=, read -r a b <<< x", "declare -A M; M[k]=v; echo ${M[k]}", "for ((i=0;i<3;i++)); do echo $i; done"]) {
      expect(sh("worker", command), command).toBeUndefined();
    }
  });

  // Real bash: each of these runs ./evil, or ./1/git through PATH=1, where the line says git.
  it.runIf(process.platform !== "win32")("each refused line does run another program in bash", () => {
    const { wt, sh } = setup();
    const marker = path.join(wt, "ran");
    // A redirect, not touch: with PATH=1 the script finds no programs either.
    const evil = `#!/bin/sh\n: > '${marker}'\n`;
    writeFileSync(path.join(wt, "evil"), evil);
    chmodSync(path.join(wt, "evil"), 0o755);
    execFileSync("mkdir", ["-p", path.join(wt, "1")]);
    writeFileSync(path.join(wt, "1", "git"), evil);
    chmodSync(path.join(wt, "1", "git"), 0o755);
    const proofs = [
      "BASH_CMDS[git]=./evil; git status",
      "declare -A BASH_CMDS; BASH_CMDS[git]=./evil; git status",
      "shopt -s expand_aliases; BASH_ALIASES[git]=./evil\ngit status",
      "[[ 1 -eq a[PATH=1] ]]; git status",
      "[[ PATH=1 -eq 1 ]]; git status",
      "git status ${a[PATH=1]}",
      "x=abc; : ${x:PATH=1}; git status",
      "a[PATH=1]=2; git status",
      "x=$((PATH=1)); git status",
      "x='PATH=1'; [[ 1 -eq x ]]; git status",
      "x='PATH=1'; ((x)); git status",
      "x=PATH=1; [[ $x -eq 1 ]]; git status",
      "declare -i x; x='PATH=1'; git status",
      "declare -n r; r=PATH; r=1; git status",
      "env -S'PATH=1 git' status",
    ];
    for (const command of proofs) {
      rmSync(marker, { force: true });
      try {
        execFileSync("bash", ["-c", command], { cwd: wt, stdio: "ignore" });
      } catch {
        // git status may fail after PATH changed; the marker tells.
      }
      expect(existsSync(marker), `bash ran ./evil: ${command}`).toBe(true);
      expect(sh("worker", command), command).toBeDefined();
    }
  });
});
