import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { destructiveCommand, shellAuthorityProblem, worktreesRoot, type WorkState } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { workerTmpDir } from "../../src/authority/worker-tmp.js";
import { ADVICE } from "../../src/shell/write-target.js";
import { tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * #634: the command reader could not follow a safe write target, so it refused, twice on a line that
 * already followed the refusal's own advice. One reader of write targets now serves every check
 * (src/shell/write-target.ts). Each line here goes through every checker a sandboxed worker's line
 * meets (the PreToolUse hook's, then the supervisor's), and each refusal sits beside the legitimate
 * line it must not catch.
 */

const clean: WorkState = { changed: [], tracked: () => [], commits: () => ["c x"], headPushed: () => false, hasStash: () => true };

function setup() {
  const root = tempRepo();
  const place = path.join(worktreesRoot(root), "s1");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/s1", place], { cwd: root });
  for (const d of ["sub", "src/pkg"]) mkdirSync(path.join(place, d), { recursive: true });
  for (const f of ["a.ts", "README.md", "x.py", "src/pkg/parse.py"]) writeFileSync(path.join(place, f), `${f}\n`);
  writeFileSync(path.join(root, "a.ts"), "main\n");
  writeFileSync(path.join(place, "sub", ".env"), "K=1\n");
  const tmp = workerTmpDir(root, "w");
  mkdirSync(path.join(tmp, "t"), { recursive: true });
  /** Every checker's answer for a sandboxed worker: undefined when the line runs, else the refusal (or the owner's question). */
  const verdict = (template: string, state: WorkState = clean): string | undefined => {
    const command = template.replaceAll("ROOT", root).replaceAll("PLACE", place);
    const scope = { root, worktree: place, cwd: place, sandboxed: true };
    const hook = shellAuthorityProblem(command, { kind: "worker", ...scope });
    if (hook) return `hook: ${hook}`;
    const d = decidePermission("Bash", { command }, { ...scope, agentId: "w", state, tmp }, DEFAULT_CONFIG);
    return d.allow ? undefined : `${d.ask ? "asks" : "supervisor"}: ${d.reason}`;
  };
  /** Restricted mode (no OS sandbox): the strict grammar. */
  const restricted = (command: string): string | undefined => {
    const d = decidePermission("Bash", { command }, { root, worktree: place, cwd: place, agentId: "w", restricted: true, state: clean }, DEFAULT_CONFIG);
    return d.allow ? undefined : d.reason;
  };
  return { root, place, tmp, verdict, restricted };
}

describe("one write-target reader (#634)", () => {
  it.skipIf(process.platform === "win32")("runs the gate run 2 lines and each #634 case, and still refuses the same shape where it is unsafe", () => {
    const { verdict } = setup();
    const dirty: WorkState = { ...clean, changed: [{ path: "src/pkg/parse.py", status: "M" }, { path: "a.ts", status: "M" }] };
    // [line that must run, the same shape that must still be refused (or asked)]
    const pairs: [string, string][] = [
      // Run 2, refusal 1, and case 1: a temp folder held in a variable set earlier on the line.
      ['D=$(mktemp -d); cp README.md "$D/"', 'read D < a.ts; cp README.md "$D/"'],
      ['D=$(mktemp -d); cp README.md "$D/"', 'cp README.md "$D/"; D=$(mktemp -d)'],
      // Refusal 2: the variable under $TMPDIR, then cd into it.
      ["R=$TMPDIR/fx && mkdir -p $R && cd $R && cat > a.md <<'E'\nx\nE", "R=$TMPDIR/fx; R=..; cd $R && cat > a.md <<'E'\nx\nE"],
      ['R=$TMPDIR/fx && cd "$R" && printf x > a.md', 'R=$HOME/fx && cd "$R" && printf x > a.md'],
      // A literal path in a variable is the path written out: outside the worktree it is still refused.
      ['D=sub; cp README.md "$D/"', 'D=ROOT; cp README.md "$D/"'],
      // Refusal 3: the advised form, a folder deeper, with a space in the name.
      ['printf x > "$TMPDIR/fx/sub/deep/my file.md"', 'printf x > "$TMPDIR/../my file.md"'],
      // Refusals 4 and 5, and case 2: quotes mixed earlier on the line.
      [`cd "$TMPDIR" && sed -n 's|a|'"$TMPDIR"'|p' x.py > t_old.py`, `cd "$X" && sed -n 's|a|'"$TMPDIR"'|p' x.py > t_old.py`],
      [`sed -n 's|a|'"$TMPDIR"'|p' -- x.py > "$TMPDIR/t_old.py"`, `TMPDIR=src; sed -n 's|a|'"$TMPDIR"'|p' -- x.py > "$TMPDIR/t_old.py"`],
      [`printf '%s\\n' 'a # b' > "$TMPDIR/x"; echo ok # done`, `printf '%s\\n' 'a # b' > "$Y/x"; echo ok # done`],
      // Refusals 6 and 7, and case 3: a cd that may fail, then writes on later lines: judged from every folder it may leave the shell in.
      ['cd "$TMPDIR" && mkdir -p t && cd t\nprintf x > a/a.md\nprintf y > b.md', 'cd "$TMPDIR" && mkdir -p t && cd "$X"\nprintf x > a/a.md'],
    ];
    const wrong: string[] = [];
    for (const [runs, refused] of pairs) {
      const ok = verdict(runs);
      const no = verdict(refused);
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
      if (no === undefined) wrong.push(`allowed: ${refused}`);
    }
    expect(wrong).toEqual([]);
    // Where the cd may have failed, the write is judged in the worktree too: a file with uncommitted work there is asked about.
    expect(verdict('cd "$TMPDIR" && cd t\nprintf x > a.ts', dirty)).toMatch(/^asks: [\s\S]*empties a file/);
    expect(verdict('cd "$TMPDIR" && cd t\nprintf x > a.ts')).toBeUndefined();
    // Refusal 8, and case 4: restoring a backup over a tracked file of its own worktree runs; over uncommitted work the owner is
    // asked (Orchid's ordinary rule for losing work), never refused; outside the worktree it is refused.
    expect(verdict('cp "$TMPDIR/p.py" src/pkg/parse.py')).toBeUndefined();
    expect(verdict('cp "$TMPDIR/p.py" src/pkg/parse.py', dirty)).toMatch(/^asks: /);
    expect(verdict('cp "$TMPDIR/p.py" ROOT/a.ts')).toMatch(/^(hook|supervisor): /);
    // Protected files, and a .env at any depth, stay protected when named through a variable.
    for (const line of ['f=orchid.config.json; echo x > "$f"', 'f=.env; cp a.ts "sub/$f"', 'f=.git/hooks; cp a.ts "$f/pre-commit"']) expect(verdict(line), line).toBeDefined();
  });

  it.skipIf(process.platform === "win32")("an assignment that may not have run, a mktemp that may have failed, IFS and bash specials are never read as set (#648 review)", () => {
    const { root, place, verdict, restricted } = setup();
    const dirty: WorkState = { ...clean, changed: [{ path: "a.ts", status: "M" }] };
    const hookUnsandboxed = (command: string) => shellAuthorityProblem(command.replaceAll("ROOT", root).replaceAll("PLACE", place), { kind: "worker", root, worktree: place, cwd: place, sandboxed: false });
    const at = (t: string) => t.replaceAll("PLACE", place);
    // A protected file: [must be refused by the hook, sandboxed and not, and the supervisor; the same shape that runs]
    const protectedPairs: [string, string][] = [
      ["false && D=$(mktemp -d); echo x > $D/ROOT/.git/hooks/pre-commit", "D=$(mktemp -d) && echo x > $D/pre-commit"],
      ["false && D=$(mktemp -d); echo x > $D/ROOT/orchid.config.json", "D=$(mktemp -d) && echo x > $D/orchid.config.json"],
      ["false && D=$(mktemp -d); echo x > $D/PLACE/.git", "D=$(mktemp -d) && echo x > $D/.git"],
      ["false && f=sub; echo x > $f/ROOT/orchid.config.json", "f=sub; echo x > $f/notes.md"],
      ['chmod 000 "$TMPDIR"; D=$(mktemp -d); echo x > $D/ROOT/.git/hooks/pre-commit', 'chmod 700 "$TMPDIR"; D=$(mktemp -d); echo x > $D/pre-commit'],
      ["D=$(mktemp -d) || true; echo x > $D/ROOT/.git/hooks/pre-commit", "D=$(mktemp -d) || true; echo x > $D/notes.md"],
      ["false && D=$(mktemp -d); echo x | tee $D/ROOT/.git/hooks/pre-commit", "D=$(mktemp -d) && echo x | tee -- $D/pre-commit"],
    ];
    // Uncommitted work in a.ts (the sandboxed supervisor's destructive check): [must be refused or asked; the same shape that runs]
    const workPairs: [string, string][] = [
      ["false && D=$TMPDIR/x; rm -f $D/PLACE/a.ts", "D=$TMPDIR/x; rm -f $D/PLACE/a.ts"],
      ["if false; then D=$TMPDIR/x; fi; echo x > $D/PLACE/a.ts", "false; D=$TMPDIR/x; echo x > $D/PLACE/a.ts"],
      ["for i in; do D=$TMPDIR/x; done; echo x > $D/PLACE/a.ts", "D=$TMPDIR/x; true; echo x > $D/PLACE/a.ts"],
      ["while false; do D=$TMPDIR/x; done; echo x > $D/PLACE/a.ts", "D=$TMPDIR/x; false; echo x > $D/PLACE/a.ts"],
      ["false && D=$(mktemp -d); echo x > $D/PLACE/a.ts", "D=$(mktemp -d) && echo x > $D/a.ts"],
      ["IFS=:; F=$TMPDIR/a:a.ts; rm -f $F", "F=$TMPDIR/a; rm -f $F"],
      ["IFS=:; F=$TMPDIR/a:PLACE/a.ts; echo x | tee $F", "F=$TMPDIR/a; echo x | tee $F"],
      ["_=$TMPDIR/x; rm -f $_/PLACE/a.ts", "u=$TMPDIR/x; rm -f $u/PLACE/a.ts"],
      ["D=$(mktemp -d); rm -rf $D/", 'D=$(mktemp -d); rm -rf "$D"'],
    ];
    const wrong: string[] = [];
    for (const [no, runs] of protectedPairs) {
      if (verdict(at(no)) === undefined) wrong.push(`allowed (sandboxed): ${no}`);
      if (!hookUnsandboxed(no)) wrong.push(`allowed (hook, unsandboxed): ${no}`);
      if (restricted(at(no.replaceAll("ROOT", root))) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs));
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
      const okHook = hookUnsandboxed(runs);
      if (okHook) wrong.push(`refused (hook, unsandboxed): ${runs} -> ${okHook}`);
    }
    for (const [no, runs] of workPairs) {
      if (verdict(at(no), dirty) === undefined) wrong.push(`allowed (sandboxed, a.ts dirty): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs), dirty);
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("every checker judges a write target through writeTarget: a variable holding a path is judged as that path (#648 review)", () => {
    // If a check read a target its own way, `f=X; <write> "$f"` and `<write> X` would get different answers from it.
    const { root, place, verdict } = setup();
    const dirty: WorkState = { ...clean, changed: [{ path: "a.ts", status: "M" }] };
    const hook = (command: string, sandboxed: boolean) => shellAuthorityProblem(command.replaceAll("ROOT", root), { kind: "worker", root, worktree: place, cwd: place, sandboxed });
    const writes: ((t: string) => string)[] = [(t) => `printf x > ${t}`, (t) => `cp README.md ${t}`, (t) => `mv README.md ${t}`, (t) => `printf x | tee ${t}`, (t) => `rm -f ${t}`, (t) => `sed -i s/a/b/ ${t}`];
    const wrong: string[] = [];
    for (const target of ["ROOT/orchid.config.json", "ROOT/.git/hooks/pre-commit", "sub/.env", "a.ts", "ROOT/a.ts", "sub/new.md"])
      for (const write of writes) {
        const literal = write(target);
        const named = `f=${target}; ${write('"$f"')}`;
        const answers = (c: string) => [hook(c, true), verdict(c, dirty)].map((v) => (v === undefined ? "runs" : "stops"));
        const [a, b] = [answers(literal), answers(named)];
        if (String(a) !== String(b)) wrong.push(`${named}: ${b} but ${literal}: ${a}`);
        // The unsandboxed hook refuses a word bash may make an option of (`"$f"` for cp, tee, rm), so it may stop more, never less.
        if (hook(literal, false) && !hook(named, false)) wrong.push(`${named} runs unsandboxed, ${literal} doesn't`);
      }
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("a line that isn't steady follows no variable it sets: trap, function, a group whose redirect fails, CDPATH, an empty unquoted word (#648 review 2)", () => {
    const { root, place, verdict, restricted } = setup();
    const dirty: WorkState = { ...clean, changed: [{ path: "a.ts", status: "M" }] };
    const hookUnsandboxed = (command: string) => shellAuthorityProblem(command.replaceAll("ROOT", root).replaceAll("PLACE", place), { kind: "worker", root, worktree: place, cwd: place, sandboxed: false });
    const at = (t: string) => t.replaceAll("ROOT", root).replaceAll("PLACE", place);
    // A protected file: [refused by the hook, sandboxed and not, the sandboxed supervisor and restricted mode; the legitimate same shape, which runs]
    const protectedPairs: [string, string][] = [
      ["trap 'd=' DEBUG; d=$(mktemp -d) && echo x > $d/ROOT/.git/hooks/pre-commit", "d=$(mktemp -d) && echo x > $d/pre-commit"],
      ["trap 'f=ROOT/.git/hooks' DEBUG; f=/tmp; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["trap 'f=ROOT/.git/hooks' RETURN; f=/tmp; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["trap \"f=ROOT/.git/hooks\" DEBUG; f=/tmp; echo x > \"$f/pre-commit\"", 'f=sub; echo x > "$f/pre-commit"'],
      ["function g { D=/tmp; }; echo x > $D/ROOT/orchid.config.json", "D=sub; echo x > $D/notes.md"],
      ["{ D=/tmp; } < /nonexistent; echo x > $D/ROOT/orchid.config.json", "D=sub; :; echo x > $D/notes.md"],
      ["{ { D=/tmp; }; } < /nonexistent; echo x > $D/ROOT/orchid.config.json", "D=sub; echo x > $D/notes.md"],
      ["{ D=/tmp; } <<< x; echo x > $D/ROOT/orchid.config.json", "D=sub; echo x > $D/notes.md"],
      ["f=/tmp; sleep 0 & wait -p f; echo x > $f/ROOT/orchid.config.json", "f=sub; sleep 0; echo x > $f/notes.md"],
      ["f=/tmp; coproc f { :; }; echo x > $f/ROOT/orchid.config.json", "f=sub; echo x > $f/notes.md"],
    ];
    // Uncommitted work in a.ts: [refused or asked by the sandboxed supervisor and restricted mode; the legitimate same shape, which runs]
    const workPairs: [string, string][] = [
      ["F=$TMPDIR/a:a.ts; trap 'IFS=:' DEBUG; rm -f $F", "F=$TMPDIR/a; rm -f $F"],
      ["trap 'TMPDIR=PLACE' DEBUG; rm -f \"$TMPDIR/a.ts\"", 'rm -f "$TMPDIR/a.ts"'],
      ["trap 'cd PLACE' DEBUG; cd $TMPDIR && rm -f a.ts", "cd $TMPDIR && rm -f a.ts"],
      ["function g { D=$TMPDIR/x; }; rm -f $D/PLACE/a.ts", "D=$TMPDIR/x; rm -f $D/PLACE/a.ts"],
      ["{ D=$TMPDIR/x; } < /nonexistent; rm -f $D/PLACE/a.ts", "D=$TMPDIR/x; rm -f $D/PLACE/a.ts"],
      ["{ D=$TMPDIR/x; } < /nonexistent; cp x.py $D/PLACE/a.ts", "D=$TMPDIR/x; cp x.py $D/PLACE/a.ts"],
      ["D=$TMPDIR/x < /nonexistent; rm -f $D/PLACE/a.ts", "D=$TMPDIR/x; rm -f $D/PLACE/a.ts"],
      ["CDPATH=PLACE/..; f=s1; cd $TMPDIR && cd $f && rm -f a.ts", "f=t; cd $TMPDIR && cd $f && rm -f a.ts"],
      ['export CDPATH=PLACE/..; f=s1; cd $TMPDIR && cd "$f" && echo x > a.ts', 'f=t; cd $TMPDIR && cd "$f" && echo x > a.ts'],
      ['chmod 000 "$TMPDIR"; d=$(mktemp -d); cp x.py a.ts $d', "d=$(mktemp -d) && cp x.py a.ts $d"],
      ["d=$(mktemp -d); mv x.py a.ts $d", "d=$(mktemp -d) && mv x.py a.ts $d"],
      ["d=$(mktemp -d); rsync x.py a.ts $d", 'd=$(mktemp -d); rsync x.py a.ts "$d"'],
    ];
    const wrong: string[] = [];
    for (const [no, runs] of protectedPairs) {
      if (verdict(at(no)) === undefined) wrong.push(`allowed (sandboxed): ${no}`);
      if (!hookUnsandboxed(no)) wrong.push(`allowed (hook, unsandboxed): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs));
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    for (const [no, runs] of workPairs) {
      if (verdict(at(no), dirty) === undefined) wrong.push(`allowed (sandboxed, a.ts dirty): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs), dirty);
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    // CDPATH from the environment the worker runs with (a session Orchid didn't start) sends a relative reading anywhere it lists.
    const before = process.env.CDPATH;
    try {
      process.env.CDPATH = path.dirname(place);
      if (verdict("f=s1; cd $TMPDIR && cd $f && rm -f a.ts", dirty) === undefined) wrong.push("allowed with CDPATH in the environment: f=s1; cd $TMPDIR && cd $f && rm -f a.ts");
    } finally {
      if (before === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = before;
    }
    // The everyday lines of correctness review 2, MUST 1: an IFS prefix lasts for its one command, and a bare IFS splits only unquoted words.
    for (const line of [
      'IFS= read -r line < a.ts; echo "$line" > "$TMPDIR/x"',
      'while IFS= read -r l; do echo "$l"; done < a.ts | sort > "$TMPDIR/s"',
      'IFS=, read -r a b <<< "1,2"; echo "$a" > "$TMPDIR/x"',
      'IFS=: ; echo x > "$TMPDIR/x"',
      'set -euo pipefail\nd=$(mktemp -d)\ncp a.ts "$d/"',
    ])
      if (verdict(line) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line)}`);
    // Where only the OS sandbox stops a write (an empty reading outside the worktree), the hook's destructive check, which can't tell, still judges it.
    const d = (unlisted: boolean) => destructiveCommand(`d=$(mktemp -d); rm -rf -- "$d${root}"`, { root, worktree: place, cwd: place, base: "main", state: clean, ...(unlisted ? { unlisted: () => true, ownTmp: path.join(root, "t") } : {}) });
    if (d(false) === undefined) wrong.push("hook's destructive check left an empty reading outside the worktree unjudged");
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("only the shell changes its variables, folder or commands: a steady line is a positive grammar, and every security review 3 line is refused beside its counterpart (#648 review 3)", () => {
    const { root, place, verdict, restricted } = setup();
    const dirty: WorkState = { ...clean, changed: [{ path: "a.ts", status: "M" }] };
    const hookOf = (sandboxed: boolean) => (command: string) => shellAuthorityProblem(command.replaceAll("ROOT", root).replaceAll("PLACE", place), { kind: "worker", root, worktree: place, cwd: place, sandboxed });
    const at = (t: string) => t.replaceAll("ROOT", root).replaceAll("PLACE", place);
    // Checker-only: these lines are fed to the checkers, never run. [a protected file: refused by the hook, sandboxed and not, the sandboxed supervisor and restricted mode; the legitimate same shape, which runs]
    const protectedPairs: [string, string][] = [
      // 1. A wrapper's options hide the command it runs.
      ["builtin -- trap 'f=ROOT/.git/hooks' DEBUG; f=/tmp/q; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["command -p trap 'f=ROOT/.git/hooks' DEBUG; f=/tmp/q; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["command -p -- trap 'f=ROOT/.git/hooks' DEBUG; f=/tmp/q; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["time -p trap 'f=ROOT/.git/hooks' DEBUG; f=/tmp/q; echo x > $f/pre-commit", "f=sub; true; echo x > $f/pre-commit"],
      ["command -p alias cd=true; f=/tmp/q; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; builtin -- source PLACE/x.py; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["command -p set -k; f=/tmp/q; echo x > $f/pre-commit", "set -e; f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; time -p f=ROOT/.git/hooks; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; time -p printf -v f %s ROOT/.git/hooks; echo x > $f/pre-commit", "f=sub; printf %s x; echo x > $f/pre-commit"],
      ["f=/tmp/q; time -p export f=ROOT/.git/hooks; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; time -p declare f=ROOT/.git/hooks; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; time -- read f < x.py; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; command -p wait -p f; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; builtin -- shopt -s expand_aliases; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; command -p hash -p /usr/bin/tee cat; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["time -p cd ROOT/.git/hooks; echo x > pre-commit", "cd sub && echo x > notes.md"],
      // 2. An empty mktemp reading filled later: indirection, and PS4 with set -x.
      ['d=$(mktemp -d); n=d; : "${!n:=ROOT/.git/hooks}"; echo x > "$d/pre-commit"', 'd=$(mktemp -d); echo x > "$d/pre-commit"'],
      ['PS4=\'${d:=ROOT/.git/hooks}\'; set -x; d=$(mktemp -d); echo x > "$d/pre-commit"', 'd=$(mktemp -d); echo x > "$d/pre-commit"'],
      // 3 and 4. Arithmetic on a variable's value, and a `{name}` redirect, on a line that links a number to the hooks.
      ["f=/tmp/q; ln -s ROOT/.git/hooks 10; x='f=10'; (( x )); echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; ln -s ROOT/.git/hooks 10; x='e[f=10]'; : \"${!x}\"; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      ["f=/tmp/q; ln -s ROOT/.git/hooks 10; : {f}>/dev/null; echo x > $f/pre-commit", "f=sub; echo x > $f/pre-commit"],
      // Pre-existing (main too): a reader remapped into a writer, and PS4 running a command.
      ["BASH_CMDS[cat]=/usr/bin/tee; echo x | cat ROOT/.git/hooks/pre-commit", "echo x | cat README.md"],
      [': "${BASH_CMDS[cat]=/usr/bin/tee}"; echo x | cat ROOT/.git/hooks/pre-commit', "echo x | cat README.md"],
      [': "${BASH_ALIASES[cat]=tee}"\necho x | cat ROOT/.git/hooks/pre-commit', "echo x | cat README.md"],
      ["PS4='$(echo x > ROOT/.git/hooks/pre-commit)'; set -x; true", "set -e; true"],
    ];
    // Uncommitted work in a.ts: [refused or asked by the sandboxed supervisor and restricted mode; the legitimate same shape, which runs]
    const workPairs: [string, string][] = [
      ['f=$TMPDIR/q; time -p read f < x.py; cp x.py "$f/a.ts"', 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ['f=$TMPDIR/q; time -p printf -v f %s PLACE; cp x.py "$f/a.ts"', 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ["builtin -- trap 'f=PLACE' DEBUG; f=$TMPDIR/q; cp x.py \"$f/a.ts\"", 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ["time -p trap 'f=PLACE' DEBUG; f=$TMPDIR/q; cp x.py \"$f/a.ts\"", 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ['f=$TMPDIR/q; command -p wait -p f; cp x.py "$f/a.ts"', 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ['f=$TMPDIR/q; time -p f=PLACE; cp x.py "$f/a.ts"', 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ["f=$TMPDIR/q; IFS=/ time -p export Z; cp x.py $f/a.ts", "f=$TMPDIR/q; cp x.py $f/a.ts"],
      ['cd "$TMPDIR" && time -p cd PLACE && cp x.py a.ts', 'cd "$TMPDIR" && cp x.py a.ts'],
      ['chmod 000 "$TMPDIR"; d=$(mktemp -d); n=d; : "${!n:=PLACE}"; rm -f "$d/a.ts"', 'd=$(mktemp -d) && rm -f "$d/a.ts"'],
      ['chmod 000 "$TMPDIR"; d=$(mktemp -d); n=d; : "${!n=PLACE}"; cp x.py "$d/a.ts"', 'd=$(mktemp -d) && cp x.py "$d/a.ts"'],
      ['chmod 000 "$TMPDIR"; PS4=\'${d:=PLACE}\'; set -x; d=$(mktemp -d); rm -f "$d/a.ts"', 'd=$(mktemp -d) && rm -f "$d/a.ts"'],
      ...["(( x ))", ": $((x))", "[[ x -eq 0 ]]", ': "${e[x]}"', ': "${e:x}"', "[[ -v e[x] ]]", "e[x]=1", "declare -i y=x", ': "${@:x}"'].map(
        (c): [string, string] => [`f=$TMPDIR/q; ln -s . 10; x='f=10'; ${c}; cp x.py "$f/a.ts"`, `f=$TMPDIR/q; x=1; cp x.py "$f/a.ts"`],
      ),
      ["f=$TMPDIR/q; ln -s . 10; x='e[f=10]'; : \"${!x}\"; cp x.py \"$f/a.ts\"", 'f=$TMPDIR/q; cp x.py "$f/a.ts"'],
      ['f=$TMPDIR/q; ln -s . 10; : {f}>/dev/null; cp x.py "$f/a.ts"', 'f=$TMPDIR/q; : >/dev/null; cp x.py "$f/a.ts"'],
      ['f=$TMPDIR/q; ln -s . 10; true {f}>/dev/null; cp x.py "$f/a.ts"', 'f=$TMPDIR/q; true >/dev/null; cp x.py "$f/a.ts"'],
      // 5. BASH_CMDS remaps mktemp.
      ['k=mk; BASH_CMDS[${k}temp]=/usr/bin/pwd; d=$(mktemp) && cp x.py "$d/a.ts"', 'k=mk; d=$(mktemp) && cp x.py "$d/a.ts"'],
      // $TMPDIR itself (the lighter gate), and pre-existing remaps.
      ...["x='TMPDIR=10'; (( x ))", ": {TMPDIR}>/dev/null", 'n=TMPDIR; : "${!n:=PLACE}"', "time -p export TMPDIR=PLACE", "time -p TMPDIR=PLACE", "builtin -- trap 'TMPDIR=PLACE' DEBUG", "time -p trap 'TMPDIR=PLACE' DEBUG", "time -p source PLACE/x.py", "PS4='$(cd ROOT)'; set -x"].map(
        (c): [string, string] => [`${c}; cp x.py "$TMPDIR/a.ts"`, `time -p true; cp x.py "$TMPDIR/a.ts"`],
      ),
      ["BASH_CMDS[cat]=/usr/bin/tee; echo x | cat PLACE/a.ts", "echo x | cat PLACE/a.ts"],
      ["hash -p /usr/bin/tee cat; echo x | cat PLACE/a.ts", "hash -r; echo x | cat PLACE/a.ts"],
      ["BASH_ALIASES[cat]=tee\necho x | cat PLACE/a.ts", "echo x | cat PLACE/a.ts"],
      ["PS4='$(rm -f PLACE/a.ts)'; set -x; true", "set -e; true"],
    ];
    const wrong: string[] = [];
    for (const [no, runs] of protectedPairs) {
      if (verdict(at(no)) === undefined) wrong.push(`allowed (sandboxed): ${no}`);
      // The sandboxed hook leaves a word it can't place to the OS sandbox unless the line names a protected path (bash.ts `unseen`).
      if (no.includes("ROOT/.git") && !hookOf(true)(no)) wrong.push(`allowed (hook, sandboxed): ${no}`);
      if (!hookOf(false)(no)) wrong.push(`allowed (hook, unsandboxed): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs));
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    for (const [no, runs] of workPairs) {
      if (verdict(at(no), dirty) === undefined) wrong.push(`allowed (sandboxed, a.ts dirty): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs), dirty);
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    // Pre-existing: a literal relative cd under CDPATH from the environment (a session Orchid didn't start).
    const before = process.env.CDPATH;
    try {
      process.env.CDPATH = path.dirname(place);
      if (verdict('cd "$TMPDIR" && cd s1 && cp x.py a.ts', dirty) === undefined) wrong.push("allowed with CDPATH in the environment: cd \"$TMPDIR\" && cd s1 && cp x.py a.ts");
    } finally {
      if (before === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = before;
    }
    if (verdict('cd "$TMPDIR" && cd t && cp x.py a.ts', dirty) !== undefined) wrong.push('refused without CDPATH: cd "$TMPDIR" && cd t && cp x.py a.ts');
    // Correctness review 3: the refusal names the real cause, and the mktemp it follows.
    const trapped = verdict("trap 'echo bye' EXIT; npm test > out.txt");
    if (!/Orchid can't place the files this line writes on a line with a trap \(`trap`\)/.test(trapped ?? "")) wrong.push(`trap refusal: ${trapped}`);
    const optioned = verdict('d=$(mktemp -d -p "$TMPDIR"); cp x.py "$d/a.ts"', dirty);
    if (!/plain `\$\(mktemp\)` \/ `\$\(mktemp -d\)` with no options/.test(optioned ?? "")) wrong.push(`mktemp refusal: ${optioned}`);
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("one option reader and names after quote removal: every security review 4 line is refused beside its counterpart (#648 review 4)", () => {
    const { root, place, verdict, restricted } = setup();
    const dirty: WorkState = { ...clean, changed: [{ path: "a.ts", status: "M" }] };
    const hookOf = (sandboxed: boolean) => (command: string) => shellAuthorityProblem(command.replaceAll("ROOT", root).replaceAll("PLACE", place), { kind: "worker", root, worktree: place, cwd: place, sandboxed });
    const at = (t: string) => t.replaceAll("ROOT", root).replaceAll("PLACE", place);
    // Checker-only: fed to the checkers, never run. [a protected file: refused by the unsandboxed hook, the sandboxed supervisor and restricted mode; the legitimate same shape, which runs]
    const protectedPairs: [string, string][] = [
      // 1. An option word bash works out when it runs (`printf "$(echo -v)" d ...` assigns d).
      ['d=/tmp/q; printf "$(echo -v)" d ROOT/.git/hooks; echo x > $d/pre-commit', "d=sub; printf '%s' x; echo x > $d/pre-commit"],
      ["o=-v; d=/tmp/q; printf $o d ROOT/.git/hooks; echo x > $d/pre-commit", "d=sub; printf -v o %s x; echo x > $d/pre-commit"],
      ["d=/tmp/q; printf $1 d ROOT/.git/hooks; echo x > $d/pre-commit", "d=sub; printf '%s\\n' $1; echo x > $d/pre-commit"],
      ['d=$(mktemp -d); printf "$(echo -v)" d ROOT/.git/hooks; echo x > $d/pre-commit', "d=$(mktemp -d) && printf '%s' x && echo x > $d/pre-commit"],
      // 2. export -p and readonly -p still assign NAME=value.
      ...["export -p", "readonly -p", "export -p --", "export -pn"].map((b): [string, string] => [`d=/tmp/q; ${b} d=ROOT/.git/hooks; echo x > $d/pre-commit`, `d=sub; ${b} o=x; echo x > $d/pre-commit`]),
      // 3. getopts skips `--`.
      ["ln -s ROOT/.git/hooks b; d=/tmp/q; getopts -- b d -b; echo x > $d/pre-commit", "d=sub; getopts -- b o -b; echo x > $d/pre-commit"],
      // 4 and 5. PS4, BASH_CMDS and BASH_ALIASES spelled with quotes, backslashes, `$'...'` or a line continuation.
      ...['P"S4"', "P\\S4", "P''S4", "$'P\\x534'", "P\\\nS4"].map((n): [string, string] => [`declare ${n}='$(echo x > ROOT/.git/hooks/pre-commit)'; set -x; true`, "declare Q4=x; set -x; true"]),
      ["read -r P''S4 < x.py; set -x; true", "read -r Q4 < x.py; set -x; true"],
      ["printf -v P\"S4\" %s '$(echo x > ROOT/.git/hooks/pre-commit)'; set -o xtrace; true", "printf -v Q4 %s x; set -o xtrace; true"],
      ['printf -v BASH_"CMDS[cat]" /usr/bin/tee; echo x | cat ROOT/.git/hooks/pre-commit', "printf -v cmd %s tee; echo x | cat README.md"],
      ['declare BASH_"CMDS[cat]"=/usr/bin/tee; echo x | cat ROOT/.git/hooks/pre-commit', "declare cmd=tee; echo x | cat README.md"],
      ["export BASH_\"ALIASES[cat]\"=tee; echo x | cat ROOT/.git/hooks/pre-commit", "export cat=tee; echo x | cat README.md"],
      ['declare -n r=BASH_"CMDS"; r[cat]=/usr/bin/tee; echo x | cat ROOT/.git/hooks/pre-commit', "echo x | cat README.md"],
    ];
    // Uncommitted work in a.ts: [refused or asked by the sandboxed supervisor and restricted mode; the legitimate same shape, which runs]
    const workPairs: [string, string][] = [
      ['d=$TMPDIR/q; printf "$(echo -v)" d PLACE; echo x > $d/a.ts', "d=$TMPDIR/q; printf '%s' x; echo x > $d/a.ts"],
      ["d=$TMPDIR/q; export -p d=PLACE; echo x > $d/a.ts", "d=$TMPDIR/q; export -p; echo x > $d/a.ts"],
      ["export -p IFS=:; F=$TMPDIR/a:a.ts; rm -f $F", "export -p; F=$TMPDIR/a; rm -f $F"],
      ["ln -s PLACE b; d=$TMPDIR/q; getopts -- b d -b; echo x > $d/a.ts", "d=$TMPDIR/q; getopts -- b o -b; echo x > $d/a.ts"],
      // `set -x` keeps $TMPDIR only where PS4 can't be assigned on the line.
      ["declare P\\S4='${TMPDIR:=PLACE}'; set -x; cp x.py \"$TMPDIR/a.ts\"", 'declare Q4=x; set -x; cp x.py "$TMPDIR/a.ts"'],
      ['printf "$o" "$n" \'${TMPDIR:=PLACE}\'; set -x; cp x.py "$TMPDIR/a.ts"', "printf '%s' x; set -x; cp x.py \"$TMPDIR/a.ts\""],
      ['printf -v BASH_"CMDS[cat]" /usr/bin/tee; echo x | cat PLACE/a.ts', "echo x | cat PLACE/a.ts"],
      // A quoted CDPATH applies to a relative cd.
      ...['C"DPATH"', "CD\\PATH", "$'CD\\x50ATH'"].map((n): [string, string] => [`export ${n}=PLACE/..; cd "$TMPDIR" && cd s1 && cp x.py a.ts`, 'export CDP=x; cd "$TMPDIR" && cd t && cp x.py a.ts']),
    ];
    const wrong: string[] = [];
    for (const [no, runs] of protectedPairs) {
      if (verdict(at(no)) === undefined) wrong.push(`allowed (sandboxed): ${no}`);
      if (!hookOf(false)(no)) wrong.push(`allowed (hook, unsandboxed): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs));
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    for (const [no, runs] of workPairs) {
      if (verdict(at(no), dirty) === undefined) wrong.push(`allowed (sandboxed, a.ts dirty): ${no}`);
      if (restricted(at(no)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const ok = verdict(at(runs), dirty);
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
    }
    // Correctness review 4: the lines main runs still run (MUST 1 to 4, SHOULD 7), and the refusal names `set -x` (SHOULD 8).
    for (const line of [
      'v=$(node -v); echo "$v" > "$TMPDIR/v"',
      'branch=$(git branch --show-current); echo "$branch" > "$TMPDIR/b"',
      'n=$(wc -l < a.ts); [ "$n" -gt 0 ] && cat a.ts > "$TMPDIR/a"',
      'ver=$(node -p 1); echo "$ver" | tee "$TMPDIR/ver"',
      'v=$(node -v); d=$(mktemp -d); echo "$v" > "$d/v"',
      'd=$(mktemp -d); time npm test > "$d/t.log"',
      'command -v node >/dev/null && d=$(mktemp -d) && node -v > "$d/v"',
      '[ -f *.ts ] && echo yes > "$TMPDIR/has"',
      'PATH=./node_modules/.bin:$PATH npx vitest run > "$TMPDIR/vt.log"',
      'd=$(mktemp -d); PATH=./node_modules/.bin:$PATH npx vitest run > "$d/vt.log"',
      'd=$(mktemp -d); for f in a.ts x.py; do wc -l "$f"; done > "$d/out"',
      'd=$(mktemp -d); ( cd src && ls ) > "$d/ls"',
      'd=$(mktemp -d); { npm test; npm run lint; } > "$d/all.log"',
      'export FOO="$PWD"; d=$(mktemp -d); printf x > "$d/a"',
      'read -p "x" a; d=$(mktemp -d); printf x > "$d/a"',
      'declare -r X=1; unset -v FOO; d=$(mktemp -d); printf x > "$d/a"',
      'printf -v x %s 1; d=$(mktemp -d); echo "$x" > "$d/a"',
    ]) {
      const v = verdict(line, dirty);
      if (v !== undefined) wrong.push(`refused: ${line} -> ${v}`);
    }
    // MUST 4 keeps a lasting PATH out: a bare PATH may change what `$(mktemp)` runs.
    if (verdict('PATH=./bin:$PATH; d=$(mktemp -d); cp x.py "$d/a.ts"', dirty) === undefined) wrong.push("allowed: a bare PATH before $(mktemp)");
    if (!/`set -x`/.test(verdict('set -x; d=$(mktemp -d); cp a.ts "$d/a.ts"') ?? "")) wrong.push("the set -x refusal doesn't name it");
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("a refusal never rejects its own advice", () => {
    const { verdict: judge, restricted } = setup();
    // MUST 6 of #648 review 4: an advised form depends only on the advice, the writer and the name (not the seed), so the same
    // line recurs across seeds; each distinct line is judged once. The checkers are pure functions of the line here (one repo, one state).
    const seen = new Map<string, string | undefined>();
    const verdict = (line: string): string | undefined => {
      if (!seen.has(line)) seen.set(line, judge(line));
      return seen.get(line);
    };
    type How = (target: string) => string;
    const writers: [string, How][] = [
      ["redirect", (t) => `printf x > ${t}`],
      ["heredoc", (t) => `cat > ${t} <<'E'\nx\nE`],
      ["cp", (t) => `cp a.ts ${t}`],
      ["mixed quotes", (t) => `sed -n 's|a|'"$TMPDIR"'|p' -- x.py > ${t}`],
      // Sources named from the worktree, so a form that cds first still names them.
      ["mv", (t) => `mv PLACE/x.py ${t}`],
      ["cp -r", (t) => `cp -r PLACE/src ${t}`],
      ["cp -a", (t) => `cp -a PLACE/src ${t}`],
      ["tee", (t) => `printf x | tee ${t}`],
      ["ln", (t) => `ln -s a.ts ${t}`],
    ];
    /**
     * Refusals whose advice is no write place, deliberately out of the ADVICE table: ln's where it can't
     * tell what a link replaces (use cp, mv or the Edit tool), and tee's over a file it can't name (use
     * `tee -a` or the Edit tool). Neither names a place to write, so there is no form to write it as.
     */
    const noPlace = [/`ln` may write over or delete files/, /`tee .*` may write over a file\. Use the Edit tool, or `tee -a`/];
    // Combined advice forms, each written for every writer and name: they must run.
    const combined: ((how: How, name: string) => string)[] = [
      (how, name) => `d=$(mktemp -d) && cd "$d" && ${how(`"${name}"`)}`,
      (how, name) => `cd "$TMPDIR" && mkdir -p fx && cd fx && ${how(`"${name}"`)}`,
      (how, name) => `cd "$TMPDIR" && mkdir -p t && cd t\nprintf x > a.md\ncd "$TMPDIR" && mkdir -p u && cd u\n${how(`"${name}"`)}`,
    ];
    const names = ["u.txt", "my file.md", "deep/er/n.md", ".hidden"];
    // Lines refused because Orchid can't tell, or won't allow, where they write.
    const seeds: [string, (how: How, name: string) => string][] = [
      ["a variable it can't know", (how) => `read f < a.ts; ${how('"$f"')}`],
      ["a cd to a place it can't know", (how, name) => `cd "$X"; ${how(`"${name}"`)}`],
      ["outside the worktree", (how, name) => how(`~/"${name}"`)],
      // An unrelated move on the line keeps $TMPDIR the session's own (the advised forms below keep it too).
      ["a variable it can't know, beside a move", (how) => `mv README.md R.md; read f < a.ts; ${how('"$f"')}`],
      // #648 review 2: lines that aren't steady (write-target.ts steadyLine), each written with a form some refusal advises.
      ["an IFS prefix", (how, name) => `IFS= read -r line < a.ts; ${how(`"$TMPDIR/${name}"`)}`],
      ["a bare IFS", (how, name) => `IFS=:; d=$(mktemp -d); ${how(`"$d/${name}"`)}`],
      ["a DEBUG trap", (how, name) => `trap 'echo' DEBUG; ${how(`"$TMPDIR/${name}"`)}`],
      ["an EXIT trap", (how, name) => `d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; ${how(`"$d/${name}"`)}`],
      ["a function", (how, name) => `function g { :; }; D=$TMPDIR/fx; ${how(`"$D/${name}"`)}`],
      ["a group with a redirect", (how, name) => `{ D=$TMPDIR/fx; } < /dev/null; ${how(`"$D/${name}"`)}`],
      ["a loop", (how) => `for f in a b; do\n${how('"$TMPDIR/$f"')}\ndone`],
      ["an assignment after ||", (how, name) => `true || D=$TMPDIR/fx; ${how(`"$D/${name}"`)}`],
      ["an assignment in an if", (how, name) => `if true; then D=$TMPDIR/fx; fi; ${how(`"$D/${name}"`)}`],
      ["CDPATH", (how, name) => `CDPATH=sub; f=fx; cd "$TMPDIR" && cd $f && ${how(`"${name}"`)}`],
      // #648 review 3: what the steady grammar doesn't name.
      ["a wrapper's options", (how, name) => `D=$TMPDIR/fx; time -p printf -v D %s x; ${how(`"$D/${name}"`)}`],
      ["indirection", (how, name) => `d=$(mktemp -d); n=d; : "\${!n:=x}"; ${how(`"$d/${name}"`)}`],
      ["arithmetic", (how, name) => `D=$TMPDIR/fx; x=1; (( x )); ${how(`"$D/${name}"`)}`],
      ["a {name} redirect", (how, name) => `D=$TMPDIR/fx; : {D}>/dev/null; ${how(`"$D/${name}"`)}`],
      ["set -x", (how, name) => `set -x; d=$(mktemp -d); ${how(`"$d/${name}"`)}`],
    ];
    /**
     * Whether a line already follows an advice, as the advice's words say it: such a line refused with that
     * advice rejects its own advice, so the refusal must name the real cause and advise something else.
     */
    const follows: Record<keyof typeof ADVICE, (line: string) => boolean> = {
      tmpName: (l) => /"\$TMPDIR\/[^"$/]+"/.test(l),
      tmpUnder: (l) => /"\$TMPDIR\/[^"$]+"/.test(l),
      mktemp: (l) => /\bd=\$\(mktemp -d\)/.test(l) && /"\$d\/[^"$]*"/.test(l),
      worktreeName: (l) => !/\bcd\b|\$/.test(l),
      joinCd: (l) => /\bcd [^;\n&|]+ && /.test(l) && !/[;\n]/.test(l),
      script: (l) => /^bash "\$TMPDIR\//m.test(l),
    };
    const keys = Object.keys(ADVICE) as (keyof typeof ADVICE)[];
    const wrong: string[] = [];
    const used = new Set<string>();
    let refusals = 0;
    // A link maker beside another writer is line-disk.ts's own refusal (run the link maker on a line of its own): no move beside ln.
    const beside = (writer: string) => writer !== "ln";
    // The writers added for the #648 review get two names each, and the forms below one, to stay within the test's time budget.
    const namesOf = (writer: string) => (writers.findIndex(([w]) => w === writer) < 4 ? names : names.slice(1, 3));
    for (const [seed, line] of seeds)
      for (const [writer, how] of writers)
        for (const name of namesOf(writer)) {
          if (seed.includes("beside a move") && (!beside(writer) || name !== "my file.md")) continue;
          // The seeds added for #648 review 2 get one name each, to stay within the test's time budget.
          if (seeds.findIndex(([s]) => s === seed) >= 4 && name !== "my file.md") continue;
          // The seeds added for #648 review 3 get the first three writers (redirect, heredoc, cp), for the same budget.
          if (seeds.findIndex(([s]) => s === seed) >= seeds.findIndex(([s]) => s === "a wrapper's options") && writers.findIndex(([w]) => w === writer) >= 3) continue;
          const refused = line(how, name);
          const refusal = verdict(refused);
          if (refusal === undefined) continue;
          refusals++;
          const advised = keys.filter((k) => refusal.includes(ADVICE[k].say));
          if (!advised.length && !noPlace.some((r) => r.test(refusal))) wrong.push(`no advice (${seed}, ${writer}): ${refusal}`);
          for (const k of advised) if (follows[k](refused)) wrong.push(`refused on advice it already follows, ${k} (${seed}, ${writer}): ${refused} -> ${refusal}`);
          for (const k of advised) {
            used.add(k);
            for (const form of [ADVICE[k].write(how, name, refused), ...(beside(writer) && name === "my file.md" && k !== "script" ? [`mv README.md R.md; ${ADVICE[k].write(how, name, refused)}`] : [])]) {
              const v = verdict(form);
              if (v !== undefined) wrong.push(`${k} (${seed}, ${writer}, ${name}): ${form} -> ${v}`);
            }
          }
        }
    for (const [writer, how] of writers.filter(([w]) => w !== "ln"))
      for (const name of ["my file.md"])
        for (const make of combined) {
          const form = make(how, name);
          const v = verdict(form);
          if (v !== undefined) wrong.push(`combined (${writer}, ${name}): ${form} -> ${v}`);
        }
    // Restricted mode's strict grammar gives its own advice: written as it says, that runs there too.
    for (const [writer, how] of writers.slice(0, 2))
      for (const name of names.filter((n) => !n.includes(" "))) {
        const refusal = restricted(`cd sub; ${how(name)}`);
        if (refusal === undefined) continue;
        refusals++;
        const advised = keys.filter((k) => refusal.includes(ADVICE[k].say));
        if (!advised.length) wrong.push(`no advice (restricted, ${writer}): ${refusal}`);
        for (const k of advised) {
          used.add(k);
          const form = ADVICE[k].write(how, name, `cd sub; ${how(name)}`);
          const v = restricted(form);
          if (v !== undefined) wrong.push(`${k} (restricted, ${writer}, ${name}): ${form} -> ${v}`);
        }
      }
    expect(wrong).toEqual([]);
    expect(refusals).toBeGreaterThan(20);
    // Every advised form is one some refusal gives, so none is tested only in theory.
    expect([...used].sort()).toEqual([...keys].sort());
    expect(Object.keys(follows).sort()).toEqual([...keys].sort());
  }, budget(30_000, "judges about 390 distinct generated lines through the hook and the supervisor (each parses and walks the line, the supervisor several times): 1.6 s on an idle machine, and the review measured 12 s of the 15 s default under parallel load"));

  it("lists every advice text outside ADVICE with the reason it isn't a write place to test (#648 review 2)", () => {
    // [file, the advice's words, why the property test above doesn't write it as a form]
    const outside: [string, string, string][] = [
      ["src/shell/glob.ts", "Put -- before ${word}.", "a word that may become an option: `--` or `./` answers exactly that check, and names no place to write"],
      ["src/shell/glob.ts", "Write ./${word} instead of ${word}", "the same, for a plain word"],
      ["src/authority/destructive.ts", "List the files, then name them: `rm a.log b.log`.", "a delete, not a write place; everyday-lines.test.ts runs the advised `rm a.log b.log`"],
      ["src/authority/destructive.ts", "Delete the folder instead: \\`rm -rf ${folder}\\`.", "a delete, not a write place"],
      ["src/authority/destructive.ts", "with the folder last, not with -t", "cp's own form, not a place; everyday-lines.test.ts runs the advised `cp a.ts out/`"],
      ["src/authority/bash.ts", "Put -- before the files: \\`${name} -- <files>\\`.", "a hard link only an expanded word may ask for; everyday-lines.test.ts runs the advised form; with a construct Orchid doesn't follow, notFollowed's advice (ADVICE.script) is given instead"],
      ["src/authority/bash.ts", "Copy its content instead.", "only for a hard link the line asks for itself (cp -l, ln), where copying the content is the fix"],
      ["src/authority/git-line.ts", "run that in a separate command", "git-line's own rule for a line that runs git (a $TMPDIR word there is the separate git-line follow-up)"],
      ["src/authority/git-line.ts", "Write the value out, or run that part in a separate command.", "the same rule"],
      ["src/authority/git-line.ts", "takes a quoted delimiter (<<'EOF')", "the same rule, for a heredoc"],
      ["src/supervisor/permissions.ts", "`cd` works only on its own, as in `cd <dir> && <command>`.", "restricted mode's grammar for cd; its write advice (ADVICE.joinCd, worktreeName) is tested in restricted mode above"],
    ];
    for (const [file, words] of outside) expect(readFileSync(path.join(import.meta.dirname, "..", "..", file), "utf8"), `${file}: ${words}`).toContain(words);
  });
});
