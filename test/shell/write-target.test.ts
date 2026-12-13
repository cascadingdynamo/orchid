import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assignedVariables, builtinArgs, namesText, UNKNOWN, walkCommands } from "../../src/shell/walk.js";
import { BASH_COMMANDS, lineTargets, steadyLine, writeTarget, type Target } from "../../src/shell/write-target.js";

/**
 * The one write-target reader (#634). Several checks used to read a redirect's, cp's or mv's target
 * each its own way, and none followed a variable the line had just set, so safe writes were refused,
 * some written exactly as a refusal advised. These pin what the reader follows and what it leaves
 * unknown, and guard that no other module reads a `$NAME/...` path word on its own again.
 */

const START = "/w/s1";
const OWN = "/t/own";

/** Where each redirect of `command` lands, in order, as the reader says (walked with its line's targets, as the checks walk). */
function targets(command: string, ownTmp: string | undefined = OWN): (Target | undefined)[] {
  const line = lineTargets(command, START, ownTmp || undefined);
  const out: (Target | undefined)[] = [];
  walkCommands(command, START, () => undefined, () => undefined, 0, (r, at) => void (r.op.startsWith(">") && out.push(writeTarget(r.target, at, line))), undefined, { targets: line });
  return out;
}
const paths = (command: string) => targets(command).map((t) => t?.paths);

describe("one write-target reader (#634)", () => {
  it("follows variables the line sets once before the word: under $TMPDIR, from mktemp, or a literal path", () => {
    expect(paths('R=$TMPDIR/fx && printf x > "$R/a.md"')).toEqual([[`${OWN}/fx/a.md`]]);
    expect(paths('R="$TMPDIR/my dir"; printf x > "$R/a b.md"')).toEqual([[`${OWN}/my dir/a b.md`]]);
    // A mktemp folder: its set reading (a name mktemp never makes), and where mktemp may have failed the empty one.
    expect(targets('d=$(mktemp -d); printf x > "$d/doc.md"')).toEqual([{ paths: [`${OWN}/tmp.d.XXXXXXXXXX/doc.md`, "/doc.md"], tmp: "fresh", emptied: ["/doc.md"] }]);
    expect(targets('d=$(mktemp -d) && printf x > "$d/doc.md"')).toEqual([{ paths: [`${OWN}/tmp.d.XXXXXXXXXX/doc.md`], tmp: "fresh" }]);
    // Without the worker's folder the set reading has no name: only the empty one is judged.
    expect(targets('d=$(mktemp -d); printf x > "$d/doc.md"', "")).toEqual([{ paths: ["/doc.md"], tmp: "fresh", emptied: ["/doc.md"] }]);
    expect(paths('f=sub/a.ts; printf x > "$f"')).toEqual([[`${START}/sub/a.ts`]]);
    expect(paths("R=$TMPDIR/fx && cd $R && printf x > a.md")).toEqual([[`${OWN}/fx/a.md`]]);
  });

  it("reads mixed quoting the way bash does", () => {
    expect(paths(`sed -n 's|a|'"$TMPDIR"'|p' -- x.py > "$TMPDIR/t_old.py"`)).toEqual([[`${OWN}/t_old.py`]]);
    expect(paths(`printf x > 'a'"$TMPDIR"'b'`)).toEqual([[`${START}/a${OWN}b`]]);
    // A `$` in single quotes is no variable: never read as the temp folder (a name holding `$` is left unknown).
    expect(targets(`printf x > '$TMPDIR/a'`)).toEqual([undefined]);
    expect(paths(`R='$TMPDIR/x'; printf x > "$R"`)).toEqual([undefined]);
  });

  it("judges a write after a cd that may have failed from every folder the shell may be in", () => {
    expect(paths('cd "$TMPDIR" && mkdir -p t && cd t\nprintf x > a/a.md')).toEqual([[`${START}/a/a.md`, `${OWN}/a/a.md`, `${OWN}/t/a/a.md`]]);
    // Moved again from there: from each of them (#648 review); through a place it can't know: unknown.
    expect(paths('cd "$TMPDIR"; cd t; printf x > a.md')).toEqual([[`${START}/a.md`, `${OWN}/a.md`, `${START}/t/a.md`, `${OWN}/t/a.md`]]);
    expect(paths('cd "$X"; printf x > a.md')).toEqual([undefined]);
    expect(paths("cd sub || cd other; printf x > a.md")).toEqual([undefined]);
  });

  it("counts an assignment only where it is certain to have run before the word (the cd rule, walk.ts PlaceRule)", () => {
    // [may not have run: unknown, the same shape where it surely ran: followed]
    const pairs: [string, string][] = [
      ['false && D=$TMPDIR/x; printf x > "$D/a"', 'false; D=$TMPDIR/x; printf x > "$D/a"'],
      ['true || D=$TMPDIR/x; printf x > "$D/a"', 'D=$TMPDIR/x || true; printf x > "$D/a"'],
      // A compound command isn't steady at all (#648 review 3), so these are unknown whatever they assign.
      ['if false; then D=$TMPDIR/x; fi; printf x > "$D/a"', 'false; D=$TMPDIR/x; printf x > "$D/a"'],
      ['for i in; do D=$TMPDIR/x; done; printf x > "$D/a"', 'D=$TMPDIR/x; printf x > "$D/a"'],
      ['while false; do D=$TMPDIR/x; done; printf x > "$D/a"', 'D=$TMPDIR/x; true; printf x > "$D/a"'],
      ['cd sub && D=$TMPDIR/x; printf x > "$D/a"', 'cd sub && D=$TMPDIR/x && printf x > "$D/a"'],
      // An assignment inside a group isn't steady (steadyLine): the group's redirect may fail and skip it.
      ['{ D=$TMPDIR/x; }; printf x > "$D/a"', 'D=$TMPDIR/x; : ; printf x > "$D/a"'],
      ['false && f=sub; printf x > "$f/a"', 'f=sub; printf x > "$f/a"'],
    ];
    for (const [unsure, sure] of pairs) {
      expect(targets(unsure), unsure).toEqual([undefined]);
      expect(targets(sure)[0]?.paths.length, sure).toBe(1);
    }
    // Inside the && chain that set it, it is known: what follows ran only where the assignment did.
    expect(paths('false && D=$TMPDIR/x && printf x > "$D/a"')).toEqual([[`${OWN}/x/a`]]);
  });

  it("never follows a bash special or a line that sets IFS", () => {
    for (const command of ['_=$TMPDIR/x; printf x > "$_/a"', 'PWD=$TMPDIR/x; printf x > "$PWD/a"', 'RANDOM=sub; printf x > "$RANDOM/a"', 'IFS=:; F=$TMPDIR/a; printf x > $F', 'IFS=: F=$TMPDIR/a; printf x > $F'])
      expect(targets(command)[0]?.paths ?? [], command).not.toContainEqual(expect.stringMatching(/^\/t\/own/));
    expect(paths('u=$TMPDIR/x; printf x > "$u/a"')).toEqual([[`${OWN}/x/a`]]);
  });

  it("reads a cd to a mktemp folder from each folder it may land in", () => {
    const fresh = `${OWN}/tmp.d.XXXXXXXXXX`;
    expect(paths('d=$(mktemp -d) && cd "$d" && printf x > a.txt')).toEqual([[`${fresh}/a.txt`]]);
    // mktemp may have failed: `cd ""` stays put; unquoted, `cd` with no folder goes home.
    expect(paths('d=$(mktemp -d); cd "$d"; printf x > a.txt')).toEqual([[`${START}/a.txt`, `${fresh}/a.txt`]]);
    expect(paths('d=$(mktemp -d); cd $d && printf x > a.txt')).toEqual([[`${fresh}/a.txt`, `${homedir()}/a.txt`]]);
  });

  it("keeps $TMPDIR the session's own past a link, copy or move that can't reach a path in it", () => {
    for (const command of ['mv a.ts b.ts; printf x > "$TMPDIR/w"', 'printf x > "$TMPDIR/w" && mv "$TMPDIR/w" a.ts', 'cp -r src "$TMPDIR/s"; printf x > "$TMPDIR/w"', 'ln -s a.ts b.ts; printf x > "$TMPDIR/w"'])
      expect(paths(command).at(-1), command).toEqual([`${OWN}/w`]);
    // At or under a name the line may make a link at, where it leads isn't there yet: unknown.
    for (const command of ['ln -s "$PWD" "$TMPDIR/w"; printf x > "$TMPDIR/w/a"', 'ln -s "$PWD/a.ts" "$TMPDIR/w"; printf x > "$TMPDIR/w"', 'mv nothere "$TMPDIR/w"; printf x > "$TMPDIR/w"', 'mv "$X" "$TMPDIR/w"; printf x > "$TMPDIR/w/a"'])
      expect(targets(command).at(-1), command).toBeUndefined();
  });

  it("leaves every other variable unknown, so the checks fail closed", () => {
    for (const command of [
      'printf x > "$f"',
      'printf x > "$R"; R=$TMPDIR/x',
      'R=$TMPDIR/x; R=src; printf x > "$R"',
      'read R < a; printf x > "$R"',
      'R+=x; printf x > "$R"',
      'for R in a b; do printf x > "$R"; done',
      'R=$HOME/x; printf x > "$R"',
      'R="a b"; printf x > $R',
      'R=$(pwd); printf x > "$R/a"',
      'printf x > "$TMPDIR/../a.ts"',
      'R=$TMPDIR/x; printf x > "$R/../../a.ts"',
      'printf x > "${R:-$TMPDIR}/a"',
    ])
      expect(targets(command), command).toEqual([undefined]);
    // Where the line may change what $TMPDIR is, or make a link, it is no longer the session's own.
    for (const command of ['TMPDIR=src; printf x > "$TMPDIR/a"', 'PATH=./bin; d=$(mktemp -d); printf x > "$d/a"', 'ln -s "$PWD" "$TMPDIR/w"; printf x > "$TMPDIR/w/a"', 'eval x; printf x > "$TMPDIR/a"', 'mktemp() { :; }; d=$(mktemp -d); printf x > "$d/a"'])
      expect(targets(command)[0]?.tmp, command).toBeUndefined();
    // Without the worker's folder from Orchid's records, a $TMPDIR path is the temp folder's, with no name to check.
    expect(targets('printf x > "$TMPDIR/a"', "")).toEqual([{ paths: [], tmp: "own" }]);
    expect(writeTarget({ text: "a.md" }, { dir: UNKNOWN })).toBeUndefined();
  });
});

describe("the steady-line grammar (#648 review 3)", () => {
  it("follows line-set variables only on a line made of what the grammar names", () => {
    const steady = [
      "D=$TMPDIR/x; cp a.ts \"$D/\"",
      "d=$(mktemp -d) && cd \"$d\" | cat || true",
      "set -euo pipefail; D=$TMPDIR/x; [[ -n $D ]] && cp a \"$D/\"",
      "set -e; set +u; set -o nounset; d=$(mktemp -d); test -d \"$d\" && [ -n \"$d\" ] && echo \"$d\" > \"$d/x\"",
      "x=$(mktemp) || exit 1; printf '%s' \"$x\" > \"$x\"; pwd; true; false; :",
      "f=$(git rev-parse HEAD); ts=$(date +%s); out=\"$TMPDIR/$ts\"; ! grep -q x a.ts",
      "FOO=bar npm test > \"$TMPDIR/log\"; echo \"$? $1 $@ ${#}\"",
      "cat <<E > \"$TMPDIR/x\"\n$HOME ${PWD} $(pwd)\nE",
      // Builtins that assign only the plain names they are given (the walk counts each), and compound commands with no assignment inside.
      "IFS= read -r l < a; printf x > \"$TMPDIR/x\"",
      "export FOO=1; d=$(mktemp -d); printf x > \"$d/a\"",
      "printf -v f %s x; declare -r g=1; local h; unset k; getopts ab o",
      "if [ -f a ]; then echo; fi; D=$TMPDIR/x",
      "for f in a b; do echo \"$f\"; done; D=$TMPDIR/x",
      "while IFS= read -r l; do echo \"$l\"; done | sort",
      "D=$TMPDIR/x && { [ -d \"$D\" ] || mkdir -p \"$D\"; } && printf x > \"$D/a\"",
      "case x in x) :;; esac; ( cd sub && ls )",
      // #648 review 4: a redirect that fails skips a body with no cd in it, which changes nothing the reader follows (SHOULD 7);
      // a `( )` body runs in a child shell either way.
      "while read l; do :; done < a",
      "{ :; } > x",
      "d=$(mktemp -d); { npm test; npm run lint; } > \"$d/all.log\"",
      "d=$(mktemp -d); ( cd src && ls ) > \"$d/ls\"",
      "d=$(mktemp -d); for f in a b; do wc -l \"$f\"; done > \"$d/out\"",
      // `time` and `command` read through to the command they run, judged by the same rule (MUST 2); a glob in `[` that can't be -v or -R (MUST 3).
      "d=$(mktemp -d); time npm test > \"$d/t.log\"",
      "command -v node >/dev/null && d=$(mktemp -d)",
      "d=$(mktemp -d); [ -f *.ts ] && echo yes > \"$d/has\"",
      // Assigning builtins with literal options and plain literal names; values may expand (round 4, variant B).
      "export FOO=\"$PWD\"; d=$(mktemp -d); printf x > \"$d/a\"",
      "read -r -p x a; read -rd '' b < a.ts; d=$(mktemp -d)",
      "declare -x X=1; local -r y=1; unset -v k; d=$(mktemp -d)",
      // Through `time -p`, printf -v assigns only the plain name it is given, which the walk counts (never followed after).
      "time -p printf -v f x",
    ];
    const unsteady = [
      // An assignment inside a compound command or a redirect on one (it may skip the body), arithmetic, select.
      "if true; then D=x; fi",
      "for i in a; do D=x; done",
      "while read l; do cd x; done < a",
      "{ D=/tmp; } < /nonexistent",
      "( D=/tmp ) > x",
      "{ cd x; } > y",
      "if true; then cd x; fi > y",
      "(( 1 ))",
      "select x in a; do :; done",
      // A bare assignment where it may not count, or to a name bash reads itself.
      "D=x | true",
      "D=x &",
      "D=x 2>/dev/null",
      "x=$(D=1; echo)",
      "IFS=:; F=x",
      "IFS=: F=x",
      "PATH=./bin:$PATH; d=$(mktemp -d)",
      "HOME=/tmp; D=x",
      "PS4=x; D=x",
      "POSIXLY_CORRECT=1; D=x",
      "e[x]=1",
      "BASH_CMDS[cat]=/bin/tee",
      // Builtins outside the steady set, behind a wrapper's options too (security review 3, class 1).
      "read IFS < a",
      "read 'e[x]' < a",
      "export HOME=/x",
      "declare -n x=y",
      "for IFS in a; do :; done",
      "time D=x",
      "time -p trap 'f=x' DEBUG",
      "IFS=/ time -p export Z",
      "command \"$c\" x",
      "[ -f -? ]",
      "[ * ]",
      // A word bash works out when it runs, in an assigning builtin's option or name (security review 4, class 1).
      "printf \"$(echo -v)\" d x",
      "printf $o d x",
      "export \"$n\"=x",
      "read -r \"$n\"",
      "declare -$o x=1",
      "command -p trap 'f=x' DEBUG",
      "builtin -- trap 'f=x' DEBUG",
      "command -p wait -p f",
      "let f=1",
      "declare -i y=x",
      "printf -v 'e[x]' %s x",
      "IFS=: export X",
      "trap 'rm -f x' EXIT",
      "trap 'd=' DEBUG; d=$(mktemp -d)",
      "function g { D=/tmp; }; echo $D",
      "g() { :; }",
      "alias cd=ls",
      "unalias cd",
      "eval x",
      "source x",
      ". x",
      "hash -p /bin/ls cd",
      "enable -n cd",
      "coproc f { :; }",
      "exec 3>x",
      "set -k",
      "set -x",
      "set -o xtrace",
      "set -o posix",
      "shopt -s expand_aliases",
      "CDPATH=x; cd y",
      "export CDPATH",
      "f=x; echo $f; ${f}x",
      // Words: operators, arithmetic, subscripts, indirection, `{name}` redirects (classes 2 to 4).
      ": \"${!n:=x}\"",
      ": \"${d:=x}\"",
      ": $((x))",
      ": $[x]",
      ": \"${e[x]}\"",
      ": \"${e:x}\"",
      ": \"${@:x}\"",
      "echo \"${PIPESTATUS[0]}\"",
      "[[ x -eq 0 ]]",
      "[[ -v e[x] ]]",
      "test -v x",
      "[ -v x ]",
      ": {f}>/dev/null",
      "true {f}>/dev/null",
      "cat <<E\n${f:=x}\nE",
      "echo $(trap 'x' DEBUG)",
    ];
    for (const line of steady) expect(steadyLine(line).unsteady, line).toBeUndefined();
    for (const line of unsteady) expect(steadyLine(line).unsteady, line).toBeDefined();
    // Every variable the line sets is then unknown, as before #634; $TMPDIR stays the session's own unless something unseen may change it.
    expect(paths('set -k; D=$TMPDIR/x; printf x > "$D/a"')).toEqual([undefined]);
    // An unsteady line relies on no variable it sets: `$TMPDIR` stays followed (a mktemp folder read as a path on it once made $TMPDIR unknown).
    expect(paths('time true; f=$(mktemp); ls "$f"; printf x > "$TMPDIR/a"')).toEqual([[`${OWN}/a`]]);
    // The $TMPDIR gate: every command on the line one that can't assign TMPDIR or change what a name runs, a loop's included.
    for (const head of [
      "IFS= read -r l < a",
      "export FOO=1",
      'while IFS= read -r l; do echo "$l"; done < a',
      "for f in a b; do echo; done",
      "time npm test",
      "time -p npm test",
      "command -v jq",
      "set -euxo pipefail",
      'echo "${PIPESTATUS[0]} ${x:-y} ${#x} ${x%.ts} ${y:=z}"',
      "trap 'x' EXIT",
      "pushd sub; popd",
      ": $((1 + 2))",
      "declare -r X=1; local y; unset z; getopts ab o",
      "[[ $x == *.ts ]] && test -f a",
      "printf '%s\\n' *.ts",
    ])
      expect(paths(`${head}; printf x > "$TMPDIR/a"`), head).toEqual([[`${OWN}/a`]]);
    for (const head of [
      "set -k",
      "trap 'x' DEBUG",
      "x='TMPDIR=1'; (( x ))",
      ": $((x))",
      ": {TMPDIR}>/dev/null",
      'n=TMPDIR; : "${!n:=/}"',
      'time -p export TMPDIR=/',
      'command -p export TMPDIR=/',
      "builtin -- trap 'x' DEBUG",
      "time -p trap 'x' DEBUG",
      "time -p source x",
      "read TMPDIR < a",
      "read -ra TMPDIR < a",
      "unset TMPDIR",
      "printf -v TMPDIR x",
      "for TMPDIR in a; do :; done",
      ': "${TMPDIR:=/}"',
      ': "${x:-${TMPDIR:=/}}"',
      "declare -n x=TMPDIR",
      "[[ x -eq 0 ]]",
      ': "${e[x]}"',
      "let x=1",
      "x='e[TMPDIR=1]'; read \"$x\" < a",
      "cat <<E\n${TMPDIR:=/}\nE",
      "BASH_CMDS[mktemp]=/bin/pwd",
      "PS4='$(cd /)'; set -x",
    ])
      expect(targets(`${head}; printf x > "$TMPDIR/a"`)[0]?.tmp, head).toBeUndefined();
    // An EXIT trap runs after the line's last command: it can't change $TMPDIR for any of them.
    expect(paths('trap \'x\' EXIT; printf x > "$TMPDIR/a"')).toEqual([[`${OWN}/a`]]);
    expect(targets('IFS=/; printf x > $TMPDIR/a')[0]?.tmp).toBeUndefined();
    expect(paths('IFS=/; printf x > "$TMPDIR/a"')).toEqual([[`${OWN}/a`]]);
    // An empty unquoted word drops out and shifts the words after it: a mktemp folder used so is never followed, unless surely filled.
    expect(steadyLine("cp x a.ts $d").bare).toEqual(new Set(["d"]));
    expect(steadyLine('cp x a.ts "$d"; cd $e').bare).toEqual(new Set());
  });

  it("classifies every bash builtin and reserved word, in one table (BASH_COMMANDS)", () => {
    // bash 5.3: `compgen -b` and `compgen -k`. A name in neither is a program, which can't change this shell.
    const builtins = ". : [ alias bg bind break builtin caller cd command compgen complete compopt continue declare dirs disown echo enable eval exec exit export false fc fg getopts hash help history jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return set shift shopt source suspend test times trap true type typeset ulimit umask unalias unset wait";
    const keywords = "if then else elif fi case esac for select while until do done in function time { } ! [[ ]] coproc";
    expect([...BASH_COMMANDS.keys()].sort()).toEqual([...builtins.split(" "), ...keywords.split(" ")].sort());
    // What a steady line may run, the $TMPDIR gate allows too.
    for (const [name, c] of BASH_COMMANDS) if (c.steady !== false) expect(c.tmpdir, name).not.toBe(false);
    // The steady set is the tiny one the grammar names.
    expect([...BASH_COMMANDS].filter(([, c]) => c.steady !== false).map(([n]) => n).sort()).toEqual(
      ["!", ":", "[", "[[", "cd", "echo", "exit", "false", "printf", "pwd", "set", "test", "true", "declare", "export", "getopts", "local", "read", "readonly", "typeset", "unset", "case", "do", "done", "elif", "else", "esac", "fi", "for", "if", "in", "then", "until", "while", "{", "}"].sort(),
    );
  });

  it("is written in one place: only lineTargets asks steadyLine", () => {
    const root = path.join(import.meta.dirname, "..", "..");
    const callers = readdirSync(path.join(root, "src"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"))
      .flatMap((f) => (readFileSync(path.join(root, "src", f), "utf8").match(/\bsteadyLine\(/g) ?? []).map(() => f.split(path.sep).join("/")));
    // Its definition and its one call, in lineTargets: every check reads steadiness through LineTargets.
    expect(callers).toEqual(["shell/write-target.ts", "shell/write-target.ts"]);
  });
});

describe("one option reader and names after quote removal (#648 review 4)", () => {
  it("reads an assigning builtin's options once: what assignedVariables counts is what steadyLine lets the reader follow", () => {
    // [the builtin's words, whether it assigns d]. Each sits on `d=/q; <words>; echo > "$d/x"`: d is followed exactly when nothing else assigns it.
    const table: [string, boolean][] = [
      // bash's setattr.def: export -p and readonly -p print only when given no operands; NAME=value still assigns (security review 4, class 2).
      ["export -p d=x", true],
      ["readonly -p d=x", true],
      ["export -pn d=x", true],
      ["export -p -- d=x", true],
      ["export -p", false],
      ["export -p o=x", false],
      // declare, typeset and local -p only print.
      ["declare -p d", false],
      ["declare d=1", true],
      ["local -r d", true],
      ["unset -v d", true],
      // getopts skips one `--` (class 3).
      ["getopts -- b d", true],
      ["getopts b d", true],
      ["getopts -- b o", false],
      ["printf -v d %s x", true],
      ["printf -v o %s x", false],
      ["read -r d", true],
      ["read -ra d", true],
      ["read -r -p x o", false],
    ];
    const wrong: string[] = [];
    for (const [words, assigns] of table) {
      const counted = assignedVariables(words.split(" ")).includes("d");
      const followed = lineTargets(`d=/q; ${words}; echo > "$d/x"`, "/w", "/t").vars.has("d");
      if (counted !== assigns) wrong.push(`assignedVariables: ${words} -> ${counted}`);
      if (followed === assigns) wrong.push(`followed: ${words} -> ${followed}`);
    }
    // Through `time -p` and `command`, the same reader judges the command they run.
    for (const words of ["time -p read d", "command read d", "command -p -- export -p d=x"]) if (lineTargets(`d=/q; ${words}; echo > "$d/x"`, "/w", "/t").vars.has("d")) wrong.push(`followed: ${words}`);
    expect(wrong).toEqual([]);
    expect(builtinArgs("getopts", ["--", "b", "d"])).toMatchObject({ operands: 1, dashdash: true });
    expect(builtinArgs("export", ["-p", "d=x"])).toMatchObject({ letters: "p", operands: 1, printOnly: false });
    expect(builtinArgs("declare", ["-p", "d"])).toMatchObject({ printOnly: true });
  });

  it("matches the names bash reads itself after quote removal: PS4, BASH_CMDS, BASH_ALIASES, CDPATH", () => {
    // Quotes, backslashes, `$'...'` and line continuations spell the same name to bash (security review 4, items 4 and 5).
    for (const line of ['declare P"S4"=x', "export P\\S4=x", "read -r P''S4", "declare $'P\\x534'=x", "declare P\\\nS4=x", 'printf -v BASH_"CMDS[cat]" x', "export BASH_'ALIASES'=x", "export C\"DPATH\"=x", "export $'CD\\x50ATH'=x"])
      expect(namesText(line), line).toMatch(/\bPS4\b|BASH_CMDS|BASH_ALIASES|CDPATH/);
    // A name split across words never joins: no false match.
    for (const line of ['echo "P" "S4"', "echo P S4", "PS=4", "_PS4=x"]) expect(namesText(line), line).not.toMatch(/\bPS4\b/);
    // The walk stops at a remap however it is spelled; the same line with another name walks on.
    const unsure = (c: string) => walkCommands(c, "/w", () => undefined, (why) => why, 0);
    for (const line of ['declare P"S4"=x; set -x; true', "declare $'PS\\x34'=x; set -x; true", 'printf -v BASH_"CMDS[cat]" /usr/bin/tee; cat a', "export BASH_\\ALIASES=x"]) expect(unsure(line), line).toBe("remaps");
    for (const line of ['declare Q"S4"=x; set -x; true', 'printf -v BASH_"VERSINFO2" x; cat a']) expect(unsure(line), line).toBeUndefined();
    // A quoted CDPATH makes the line unsteady and the walk read relative cds as CDPATH may send them.
    expect(steadyLine('export C"DPATH"=/x; d=$(mktemp -d)').unsteady?.cause).toBe("CDPATH named on it");
    expect(steadyLine('export CDP=/x; d=$(mktemp -d)').unsteady).toBeUndefined();
  });
});

describe("no other module reads a write target on its own (#634)", () => {
  const root = path.join(import.meta.dirname, "..", "..");
  const sources = readdirSync(path.join(root, "src"), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => path.posix.join("src", f.split(path.sep).join("/")));
  const lines = (f: string) => readFileSync(path.join(root, f), "utf8").split("\n").map((l, i) => ({ at: `${f}:${i + 1}`, l }));

  it("only write-target.ts reads a `$NAME/...` path word, $TMPDIR or a mktemp folder", () => {
    // A regex for a word that starts with a variable (`/^\$\{?(\w+)\}?.../`), for $TMPDIR, or for `$(mktemp)`.
    const reads = /\\\$\\\{\?\(\\w|\\\$\\\{\?TMPDIR|\\\$TMPDIR|\\\$\\\(mktemp/;
    const found = sources.filter((f) => f !== "src/shell/write-target.ts").flatMap((f) => lines(f).filter(({ l }) => reads.test(l)).map(({ at, l }) => `${at}: ${l.trim()}`));
    expect(found).toEqual([]);
  });

  it("every module that judges a redirect's target reads it through writeTarget", () => {
    // A check of a write redirect (`WRITE_OPS.has(r.op)`, `WRITES.has(...)`, `r.op.includes(">")`, `r.op !== ">"`).
    const judges = /WRITE_OPS\.has\(|WRITES\.has\(|r\.op\.includes\(">"\)|r\.op !== ">"/;
    const files = sources.filter((f) => judges.test(readFileSync(path.join(root, f), "utf8")));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) expect(readFileSync(path.join(root, f), "utf8"), f).toMatch(/\bwriteTarget\(/);
  });
});
