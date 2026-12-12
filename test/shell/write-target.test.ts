import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { UNKNOWN, walkCommands } from "../../src/shell/walk.js";
import { lineTargets, writeTarget, type Target } from "../../src/shell/write-target.js";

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
    expect(targets('d=$(mktemp -d); printf x > "$d/doc.md"')).toEqual([{ paths: [], tmp: "fresh" }]);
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
    // Moved again from there, or through a place it can't know: unknown.
    expect(paths('cd "$TMPDIR"; cd t; printf x > a.md')).toEqual([undefined]);
    expect(paths('cd "$X"; printf x > a.md')).toEqual([undefined]);
    expect(paths("cd sub || cd other; printf x > a.md")).toEqual([undefined]);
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
