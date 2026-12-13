import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem, worktreesRoot, type WorkState } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { workerTmpDir } from "../../src/authority/worker-tmp.js";
import { ADVICE } from "../../src/shell/write-target.js";
import { tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * #634: the command reader could not follow a safe write target, so it refused, twice on a line that
 * already followed the refusal's own advice. One reader of write targets now serves every check
 * (src/shell/write-target.ts), following what main followed (#648 scope cut; following more is #665).
 * Each line here goes through every checker a sandboxed worker's line meets (the PreToolUse hook's,
 * then the supervisor's), and each refusal sits beside the legitimate line it must not catch.
 */

const clean: WorkState = { changed: [], tracked: () => [], commits: () => ["c x"], headPushed: () => false, hasStash: () => true };

function setup() {
  const root = tempRepo();
  const place = path.join(worktreesRoot(root), "s1");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/s1", place], { cwd: root });
  for (const d of ["sub", "src/pkg"]) mkdirSync(path.join(place, d), { recursive: true });
  for (const f of ["a.ts", "README.md", "x.py", "src/pkg/parse.py"]) writeFileSync(path.join(place, f), `${f}\n`);
  writeFileSync(path.join(root, "a.ts"), "main\n");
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

const dirty: WorkState = { ...clean, changed: [{ path: "src/pkg/parse.py", status: "M" }, { path: "a.ts", status: "M" }] };

describe("one write-target reader (#634)", () => {
  it.skipIf(process.platform === "win32")("runs mixed quoting and a restored backup (#634 rows 2 and 4), and still refuses the same shape where it is unsafe", () => {
    const { verdict } = setup();
    // [line that must run, the same shape that must still be refused (or asked)]
    const pairs: [string, string][] = [
      // Row 2: quotes mixed earlier on the line; the advised target exactly.
      [`sed -n 's|a|'"$TMPDIR"'|p' -- x.py > "$TMPDIR/t_old.py"`, `TMPDIR=src; sed -n 's|a|'"$TMPDIR"'|p' -- x.py > "$TMPDIR/t_old.py"`],
      [`cd "$TMPDIR" && sed -n 's|a|'"$TMPDIR"'|p' x.py > t_old.py`, `cd "$X" && sed -n 's|a|'"$TMPDIR"'|p' x.py > t_old.py`],
      [`printf '%s\\n' 'a # b' > "$TMPDIR/x"; echo ok # done`, `printf '%s\\n' 'a # b' > "$Y/x"; echo ok # done`],
      // A quoted letter right after the name ends it where bash ends it: `"$TMP"'DIR/a.ts'` is `$TMP` then `DIR/a.ts`, not the temp folder.
      [`printf x > "$TMPDIR"'/x'`, `rm -f "$TMP"'DIR/a.ts'`],
      // The advised `"$TMPDIR/<name>"` with any name, at any depth; never past the folder.
      ['printf x > "$TMPDIR/fx/sub/deep/my file.md"', 'printf x > "$TMPDIR/../my file.md"'],
    ];
    const wrong: string[] = [];
    for (const [runs, refused] of pairs) {
      const ok = verdict(runs, dirty);
      if (ok !== undefined) wrong.push(`refused: ${runs} -> ${ok}`);
      if (verdict(refused, dirty) === undefined) wrong.push(`allowed: ${refused}`);
    }
    expect(wrong).toEqual([]);
    // Row 4: restoring a backup over a tracked file of its own worktree runs; over uncommitted work the owner is asked
    // (Orchid's ordinary rule for losing work), never refused; outside the worktree it is refused.
    expect(verdict('cp "$TMPDIR/p.py" src/pkg/parse.py')).toBeUndefined();
    expect(verdict('cp "$TMPDIR/p.py" src/pkg/parse.py', dirty)).toMatch(/^asks: [\s\S]*uncommitted/);
    expect(verdict('cp "$TMPDIR/p.py" ROOT/a.ts')).toMatch(/^(hook|supervisor): /);
  });

  it.skipIf(process.platform === "win32")("refuses #634 rows 1 and 3 as main does, with advice that runs when followed (following them is #665)", () => {
    const { verdict } = setup();
    // Row 1: a copy into a mktemp folder held in a variable. Main follows such a variable for a redirect only; so does the cut.
    const row1 = verdict('D=$(mktemp -d); cp README.md "$D/"');
    expect(row1).toMatch(/^supervisor: [\s\S]*`"\$TMPDIR\/<name>"`/);
    expect(row1).not.toContain("mktemp");
    expect(verdict('cp README.md "$TMPDIR/README.md"')).toBeUndefined();
    expect(verdict('D=$(mktemp -d); printf x > "$D/x"')).toBeUndefined();
    // Row 3: a cd into the scratch folder, then writes on later lines, where the cd may have failed.
    const row3 = verdict('cd "$TMPDIR" && mkdir -p t && cd t\nprintf x > a/a.md');
    expect(row3).toContain(ADVICE.joinCd.say);
    expect(verdict('cd "$TMPDIR" && mkdir -p t && cd t && printf x > a.md')).toBeUndefined();
    expect(verdict('printf x > "sub/a.md"')).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("names what stops Orchid trusting $TMPDIR, and lines main runs keep running (correctness review 5, MUST 2)", () => {
    const { verdict } = setup();
    // Main runs these, and so does the cut: nothing on them changes TMPDIR or PATH.
    for (const line of [
      'declare -i n=1; echo x > "$TMPDIR/x"',
      'sum=0; for n in 1 2 3; do sum=$((sum+n)); done; echo "$sum" > "$TMPDIR/sum"',
      'ulimit -n 4096; npm test > "$TMPDIR/ul.log" 2>&1',
      'count=0; count=$((count+1)); echo "$count" > "$TMPDIR/n"',
    ])
      expect(verdict(line, dirty), line).toBeUndefined();
    // A bare PATH may change what every later command is: the refusal says so, and the advised split runs.
    const why = verdict('export PATH="$PWD/node_modules/.bin:$PATH"; vitest run > "$TMPDIR/vt4.log"');
    expect(why).toContain("`export PATH=$PWD/node_modules/.bin:$PATH` sets PATH");
    expect(why).toContain(ADVICE.ownCommand.say);
    expect(verdict('vitest run > "$TMPDIR/vt4.log"')).toBeUndefined();
    // Where the writing command itself is the cause, moving it to its own command would change nothing: only the worktree is advised.
    const self = verdict('mv x.py "$TMPDIR/x.py"');
    expect(self).toContain("may make or move a link");
    expect(self).not.toContain(ADVICE.ownCommand.say);
    expect(verdict('mv x.py "sub/x.py"')).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("follows no variable the line sets beyond main's: security review 5's quoted-name declarations stay refused beside their counterparts", () => {
    const { root, place, verdict, restricted } = setup();
    const hookUnsandboxed = (command: string) => shellAuthorityProblem(command.replaceAll("ROOT", root).replaceAll("PLACE", place), { kind: "worker", root, worktree: place, cwd: place, sandboxed: false });
    const wrong: string[] = [];
    for (const builtin of ["export", "declare", "readonly", "local", "typeset"]) {
      const no = `d=sub; ${builtin} "x"=$(echo 1 d=ROOT/.git/hooks); echo x > $d/pre-commit`;
      if (verdict(no) === undefined) wrong.push(`allowed (sandboxed): ${no}`);
      if (!hookUnsandboxed(no)) wrong.push(`allowed (hook, unsandboxed): ${no}`);
      if (restricted(no.replaceAll("ROOT", root)) === undefined) wrong.push(`allowed (restricted): ${no}`);
      const runs = `${builtin} x=1; echo x > sub/pre-commit`;
      if (hookUnsandboxed(runs)) wrong.push(`refused (hook, unsandboxed): ${runs} -> ${hookUnsandboxed(runs)}`);
      if (verdict(runs) !== undefined) wrong.push(`refused: ${runs} -> ${verdict(runs)}`);
    }
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("a refusal never rejects its own advice", () => {
    const { verdict: judge, restricted } = setup();
    // An advised form depends only on the advice, the writer and the name, so the same line recurs across seeds: each distinct line is judged once.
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
      ["tee", (t) => `printf x | tee ${t}`],
      ["ln", (t) => `ln -s a.ts ${t}`],
    ];
    /**
     * Refusals whose advice is no write place, deliberately out of the ADVICE table: ln's where it can't
     * tell what a link replaces (use cp, mv or the Edit tool), and tee's over a file it can't name (use
     * `tee -a` or the Edit tool). Neither names a place to write, so there is no form to write it as. And
     * line-disk.ts's own refusal of a command beside a link maker: run the link maker on a line of its own.
     */
    const noPlace = [/`ln` may write over or delete files/, /`tee .*` may write over a file\. Use the Edit tool, or `tee -a`/, /Run the command that makes the link on a line of its own first\./];
    const names = ["u.txt", "my file.md", "deep/er/n.md"];
    // Lines refused because Orchid can't tell, or won't allow, where they write.
    const seeds: [string, (how: How, name: string) => string][] = [
      ["a variable it can't know", (how) => `read f < a.ts; ${how('"$f"')}`],
      ["a cd to a place it can't know", (how, name) => `cd "$X"; ${how(`"${name}"`)}`],
      ["outside the worktree", (how, name) => how(`~/"${name}"`)],
      // #634 rows 1 and 3, which the cut refuses as main does.
      ["row 1: a mktemp folder in a variable", (how) => `D=$(mktemp -d); ${how('"$D/"')}`],
      ["row 3: a cd that may have failed", (how, name) => `cd "$TMPDIR" && mkdir -p t && cd t\n${how(`"${name}"`)}`],
      // Correctness review 5, MUST 2: lines that write to "$TMPDIR/..." beside something that may stop Orchid trusting it.
      ["declare -i", (how, name) => `declare -i n=1; ${how(`"$TMPDIR/${name}"`)}`],
      ["arithmetic in a loop", (how, name) => `sum=0; for n in 1 2 3; do sum=$((sum+n)); done; ${how(`"$TMPDIR/${name}"`)}`],
      ["an arithmetic assignment", (how, name) => `count=0; count=$((count+1)); ${how(`"$TMPDIR/${name}"`)}`],
      ["ulimit", (how, name) => `ulimit -n 4096; ${how(`"$TMPDIR/${name}"`)}`],
      ["export PATH", (how, name) => `export PATH="$PWD/node_modules/.bin:$PATH"; ${how(`"$TMPDIR/${name}"`)}`],
      ["a move beside it", (how, name) => `mv README.md R.md; ${how(`"$TMPDIR/${name}"`)}`],
      ["a sed script Orchid can't read", (how, name) => `sed "s/$X/y/" x.py > o.txt; ${how(`"$TMPDIR/${name}"`)}`],
    ];
    /**
     * Whether a line already follows an advice, as the advice's words say it: such a line refused with that
     * advice rejects its own advice, so the refusal must name the real cause and advise something else.
     */
    const follows: Record<keyof typeof ADVICE, (line: string) => boolean> = {
      tmpName: (l) => /"\$TMPDIR\/[^"$/]+"/.test(l) && !/;/.test(l),
      tmpUnder: (l) => /"\$TMPDIR\/[^"$]+"/.test(l) && !/;/.test(l),
      worktreeName: (l) => !/\bcd\b|\$|~/.test(l),
      joinCd: (l) => /\bcd [^;\n&|]+ && /.test(l) && !/[;\n]/.test(l),
      ownCommand: (l) => /"\$TMPDIR\//.test(l) && !/;|&&/.test(l),
    };
    const keys = Object.keys(ADVICE) as (keyof typeof ADVICE)[];
    const wrong: string[] = [];
    const used = new Set<string>();
    let refusals = 0;
    for (const [seed, line] of seeds)
      for (const [writer, how] of writers)
        for (const name of names) {
          const refused = line(how, name);
          const refusal = verdict(refused);
          if (refusal === undefined) continue;
          refusals++;
          const advised = keys.filter((k) => refusal.includes(ADVICE[k].say));
          if (!advised.length && !noPlace.some((r) => r.test(refusal))) wrong.push(`no advice (${seed}, ${writer}): ${refusal}`);
          for (const k of advised) if (follows[k](refused)) wrong.push(`refused on advice it already follows, ${k} (${seed}, ${writer}): ${refused} -> ${refusal}`);
          for (const k of advised) {
            used.add(k);
            const form = ADVICE[k].write(how, name);
            const v = verdict(form);
            if (v !== undefined) wrong.push(`${k} (${seed}, ${writer}, ${name}): ${form} -> ${v}`);
          }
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
    expect(Object.keys(follows).sort()).toEqual([...keys].sort());
  }, budget(30_000, "judges a few hundred distinct generated lines through the hook and the supervisor (each parses and walks the line, the supervisor several times); about 2 s on an idle machine"));

  it("lists every advice text outside ADVICE with the reason it isn't a write place to test", () => {
    // [file, the advice's words, why the property test above doesn't write it as a form]
    const outside: [string, string, string][] = [
      ["src/shell/glob.ts", "Put -- before ${word}.", "a word that may become an option: `--` or `./` answers exactly that check, and names no place to write"],
      ["src/shell/glob.ts", "Write ./${word} instead of ${word}", "the same, for a plain word"],
      ["src/authority/destructive.ts", "List the files, then name them: `rm a.log b.log`.", "a delete, not a write place; everyday-lines.test.ts runs the advised `rm a.log b.log`"],
      ["src/authority/destructive.ts", "Delete the folder instead: \\`rm -rf ${folder}\\`.", "a delete, not a write place"],
      ["src/authority/destructive.ts", "with the folder last, not with -t", "cp's own form, not a place; everyday-lines.test.ts runs the advised `cp a.ts out/`"],
      ["src/authority/git-line.ts", "run that in a separate command", "git-line's own rule for a line that runs git (#649)"],
      ["src/supervisor/permissions.ts", "`cd` works only on its own, as in `cd <dir> && <command>`.", "restricted mode's grammar for cd; its write advice (ADVICE.joinCd, worktreeName) is tested in restricted mode above"],
    ];
    for (const [file, words] of outside) expect(readFileSync(path.join(import.meta.dirname, "..", "..", file), "utf8"), `${file}: ${words}`).toContain(words);
  });
});
