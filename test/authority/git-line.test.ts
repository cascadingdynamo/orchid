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
    expect(work("G=git; $G status")).toMatch(/named by a variable/);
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
        "export FOO=1 && git status",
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
