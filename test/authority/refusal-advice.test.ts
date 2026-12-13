import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem, worktreesRoot, type WorkState } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { workerTmpDir } from "../../src/authority/worker-tmp.js";
import { ADVICE } from "../../src/shell/write-target.js";
import { tempRepo } from "../helpers.js";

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
      ["if false; then D=$TMPDIR/x; fi; echo x > $D/PLACE/a.ts", "if false; then :; fi; D=$TMPDIR/x; echo x > $D/PLACE/a.ts"],
      ["for i in; do D=$TMPDIR/x; done; echo x > $D/PLACE/a.ts", "D=$TMPDIR/x; for i in; do :; done; echo x > $D/PLACE/a.ts"],
      ["while false; do D=$TMPDIR/x; done; echo x > $D/PLACE/a.ts", "D=$TMPDIR/x; while false; do :; done; echo x > $D/PLACE/a.ts"],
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

  it.skipIf(process.platform === "win32")("a refusal never rejects its own advice", () => {
    const { verdict, restricted } = setup();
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
    ];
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
          const refusal = verdict(line(how, name));
          if (refusal === undefined) continue;
          refusals++;
          const advised = keys.filter((k) => refusal.includes(ADVICE[k].say));
          if (!advised.length && !noPlace.some((r) => r.test(refusal))) wrong.push(`no advice (${seed}, ${writer}): ${refusal}`);
          for (const k of advised) {
            used.add(k);
            for (const form of [ADVICE[k].write(how, name), ...(beside(writer) && name === "my file.md" ? [`mv README.md R.md; ${ADVICE[k].write(how, name)}`] : [])]) {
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
          const form = ADVICE[k].write(how, name);
          const v = restricted(form);
          if (v !== undefined) wrong.push(`${k} (restricted, ${writer}, ${name}): ${form} -> ${v}`);
        }
      }
    expect(wrong).toEqual([]);
    expect(refusals).toBeGreaterThan(20);
    // Every advised form is one some refusal gives, so none is tested only in theory.
    expect([...used].sort()).toEqual([...keys].sort());
  });
});
