import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialPath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission, pathInCommand, recursiveReader, type PermissionContext } from "../../src/supervisor/permissions.js";
import { readOnlyProblem } from "../../src/supervisor/readonly.js";
import { bashPath, shellWords, tempDir } from "../helpers.js";
import { globEscape } from "../../src/shell/glob.js";

/**
 * #226 round 5: what a read-only program reaches is judged as the program reads it. grep is
 * Claude Code's ugrep, which reads a folder operand without -r and recurses on -NUM; diff reads
 * the files two folders share; a bare file name after `cd` is a path; a recursive reader never
 * follows a link out of the folder it was given; find takes only the primaries Orchid lists.
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const judge = (p: string) => credentialPath(p, [], home);
/** Split like the shell for these tests: single quotes kept together. */
const words = (command: string) => command.match(/'[^']*'|\S+/g)!.map((w) => w.replace(/^'|'$/g, ""));
/** readOnlyProblem on a command's words, a '...' word quoted (its glob source all literal), as bash hands them over. */
const ro = (command: string) => {
  const raw = command.match(/'[^']*'|\S+/g)!;
  return readOnlyProblem(words(command), raw.map((w) => (/^'.*'$/s.test(w) ? globEscape(w.slice(1, -1)) : w)));
};

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

/** Refused for both roles in both modes, for whatever reason. */
function expectDenied(command: string, place: string) {
  for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG).allow, `${who}: ${command}`).toBe(false);
}

function expectAllowed(command: string, place: string) {
  for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG), `${who}: ${command}`).toEqual({ allow: true });
}

/** A worktree with a.md, b.md, src/ and docs/ in it. */
function worktree(): string {
  const place = tempDir();
  mkdirSync(path.join(place, "src"));
  mkdirSync(path.join(place, "docs"));
  writeFileSync(path.join(place, "a.md"), "a\n");
  writeFileSync(path.join(place, "b.md"), "b\n");
  return place;
}

describe("grep reads every folder it is given, as ugrep does (#226 round 5)", () => {
  it("counts grep as recursing with any options, also with none", () => {
    for (const w of [["grep", "x", "a"], ["grep", "-9", "x"], ["grep", "-n", "x"], ["egrep", "x"], ["fgrep", "x"]]) expect(recursiveReader(w), w.join(" ")).toBe(true);
  });

  it("refuses grep over a folder that holds credentials, with no recursion option", () => {
    const place = worktree();
    for (const command of ["grep SECRET ~", "grep -h . ~/.docker", "grep -9 SECRET ~", "grep -2 SECRET ~", `cd '${home}' && grep -2 SECRET`, `cd '${home}' && grep SECRET .`, `cd '${home}' && grep SECRET`]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectDenied(command, place);
    }
  });

  it("allows only grep options known to read: no -R, -S, --depth, -d, -D, --filter, --pager, -Q, -z or --from", () => {
    for (const command of [
      "grep -R x .",
      "grep -rS x .",
      "grep -S x .",
      "grep --dereference-recursive x .",
      "grep --dereference-files x .",
      "grep --depth=9 x .",
      "grep -d recurse x .",
      "grep -D read x .",
      "grep --filter='*:cat' x a.md",
      "grep --save-config=../../evil x a.md",
      "grep --pager=cat x a.md",
      "grep --view=cat x a.md",
      "grep ---../../.netrc x a.md",
      "grep -Q x",
      "grep -z x a.md",
      "grep -Z x a.md",
      "grep --from=list x",
      "grep --format=%f x a.md",
      "grep --recur x .",
    ]) expect(ro(command), command).toBeTruthy();
    for (const command of ["grep -rn foo src", "grep -rniE 'a|b' --include='*.ts' src", "grep -C3 -m 5 foo a.md", "grep -lv foo a.md", "grep --color=never -A2 -e foo -- -x", "grep -3 foo a.md", "grep -c --max-count=2 foo a.md", "egrep -o 'a+' a.md"]) {
      expect(ro(command), command).toBeUndefined();
    }
  });

  it("still runs grep in the worktree", () => {
    const place = worktree();
    for (const command of ["grep foo a.md", "grep -rn foo src", "grep -2 foo", "grep -h . docs", "grep -C3 foo a.md b.md"]) expectAllowed(command, place);
  });
});

describe("a folder given to any program that reads files is judged by everything in it (#226 round 5)", () => {
  it("refuses diff over folders that hold credentials, recursive or not", () => {
    const place = worktree();
    for (const command of ["diff ~ d", "diff ~/.docker d", "diff -q ~ d", "diff d ~", "diff --from-file=~/.docker a.md", "cmp ~/.docker a.md", "cat ~/.docker", "head ~/.ssh"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectDenied(command, place);
    }
    // Two files still compare, and ls still lists the home folder's names.
    for (const command of ["diff a.md b.md", "diff -u a.md b.md", "ls ~"]) expectAllowed(command, place);
  });
});

describe("a bare file name after cd is a path (#226 round 5)", () => {
  it("judges every operand from the folder the command runs in", () => {
    const place = worktree();
    for (const command of [
      `cd '${home}' && cat .netrc`,
      `cd '${home}' && cat .git-credentials`,
      `cd '${home}/.docker' && cat config.json`,
      `cd '${home}' && cd .docker && cat config.json`,
      `cd '${home}' && cd .ssh && cat id_rsa`,
      `cd '${home}' && jq . .docker/config.json`,
      `cd '${home}' && sort .netrc`,
    ]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectDenied(command, place);
    }
  });

  it.skipIf(!posix)("judges a bare name inside a symlinked folder", () => {
    const place = worktree();
    symlinkSync(home, path.join(place, "homelink"));
    for (const command of ["cd homelink && cat .netrc", "cd homelink/.docker && jq . config.json", "cd homelink && head .git-credentials"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectDenied(command, place);
    }
  });

  it("judges a value attached to a short option, and an option's value after =", () => {
    const place = worktree();
    const up = path.relative(place, home).split(path.sep).join("/");
    for (const command of [`grep -f${bashPath(home)}/.netrc a.md`, `grep -f${up}/.netrc a.md`, `grep -nf${up}/.ssh/id_rsa a.md`, `grep --file=${up}/.netrc a.md`, `sort -k1 -T${bashPath(home)}/.ssh a.md`]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
    }
    for (const command of [`grep -f${up}/.netrc a.md`, `grep --file=${up}/.netrc a.md`]) expectDenied(command, place);
  });

  it("treats a relative path from a folder Orchid cannot follow as reaching anywhere", () => {
    const place = worktree();
    for (const command of ["case x in x) cd ~ ;; esac; cat .netrc", "case x in x) cd ~ ;; esac; grep -2 x", "cd ~/* && cat x"]) expect(pathInCommand(command, place, judge), command).toBeDefined();
    // Absolute paths from there are still judged as they are.
    expect(pathInCommand("case x in x) cd ~ ;; esac; cat /etc/hostname", place, judge)).toBeUndefined();
  });
});

describe("a recursive reader never follows links out of its folder (#226 round 5)", () => {
  it("refuses every option that follows links, also abbreviated", () => {
    for (const command of [
      "rg -L x",
      "rg --follow x .",
      "rg -iL x .",
      "ls -RL .",
      "ls -L .",
      "ls --dereference -R .",
      "ls --deref -R .",
      "du -L .",
      "du -sL .",
      "du --dereference .",
      "du --deref .",
      "find -L . -name x",
      "find . -follow -name x",
      "grep -R x .",
    ]) expect(ro(command), command).toBeTruthy();
    for (const command of ["rg --no-follow x .", "ls -laR .", "ls -H x", "du -sh .", "du -D x", "find -H . -name x", "find -P . -name x"]) expect(ro(command), command).toBeUndefined();
  });

  it("judges a link-following read through a configured list (workerBash ls, skillBash grep and find) as reaching anywhere", () => {
    const place = worktree();
    for (const command of ["ls -RL .", "ls -RL", "ls -L src", "cat -v src && ls --deref -R"]) expectDenied(command, place);
    for (const command of ["grep -R x .", "grep -rS x", "find -L . -name x", "find . -follow"]) {
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, { ...ctx, skill: "s" }, DEFAULT_CONFIG).allow, `${who}: ${command}`).toBe(false);
    }
    // Without following, the configured ls and the skill's grep still run.
    expectAllowed("ls -laR src", place);
    for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command: "grep -rn x src" }, { ...ctx, skill: "s" }, DEFAULT_CONFIG), who).toEqual({ allow: true });
  });

  it.skipIf(!posix)("judges a folder diff compares as reaching anywhere, since diff follows the links in it, unless --no-dereference", () => {
    const place = worktree();
    for (const command of ["diff -r src docs", "diff src docs", "diff -rq . ../x"]) expectDenied(command, place);
    for (const command of ["diff -r --no-dereference src docs", "diff --no-dereference src docs", "diff a.md b.md"]) expectAllowed(command, place);
  });
});

describe("find takes only the primaries Orchid lists (#226 round 5)", () => {
  it("refuses every primary that writes, deletes, runs or reads a list of names, and any it does not know", () => {
    for (const command of [
      "find t -name victim -rm",
      "find t -delete",
      "find . -exec cat {} ;",
      "find . -execdir cat {} +",
      "find . -ok rm {} ;",
      "find . -okdir rm {} ;",
      "find . -fprint x",
      "find . -fprint0 x",
      "find . -fprintf x %p",
      "find . -fls x",
      "find . -files0-from x",
      "find -files0-from x",
      "find . -name x -o -unknown",
      "find . -D tree",
      "find . -exit",
      "find . -name",
      "find . -name x stray",
    ]) expect(ro(command), command).toBeTruthy();
    for (const command of [
      "find",
      "find .",
      "find src docs -name '*.ts' -type f",
      "find . -maxdepth 2 -mindepth 1 -iname '*.MD' -print",
      "find . ( -name a -o -name b ) -not -empty -print0",
      "find . ! -path './node_modules/*' -prune -o -type d -print",
      "find . -newer a.md -size +1k -mtime -2 -ls",
      "find . -newermt 2020-01-01 -printf %p\\n",
      "find -H -O3 . -xdev -regextype posix-extended -regex '.*\\.ts' -quit",
      "find . -samefile a.md -perm -u+x -user me -links 1",
    ]) expect(ro(command), command).toBeUndefined();
  });
});
