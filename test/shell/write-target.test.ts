import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { namesText, UNKNOWN, walkCommands } from "../../src/shell/walk.js";
import { inSessionTmp, lineTargets, writeTarget, type Target } from "../../src/shell/write-target.js";

/**
 * The one write-target reader (#634, #665). These pin
 * what the reader follows and what it leaves unknown, and guard that no other module reads a
 * `$NAME/...` path word, `$TMPDIR` or a mktemp folder on its own again.
 */

const START = "/w/s1";
const OWN = "/t/own";

/** Where each redirect of `command` lands, in order, as the reader says with the line's targets. */
function targets(command: string): (Target | undefined)[] {
  const line = lineTargets(command, START, OWN);
  const out: (Target | undefined)[] = [];
  walkCommands(command, START, () => undefined, () => undefined, 0, (r, at) => void (r.op.startsWith(">") && out.push(writeTarget(r.target, at.dir, line))), undefined, { targets: line });
  return out;
}

describe("one write-target reader (#634)", () => {
  it("keeps the actual path of a $TMPDIR variable for disk checks and treats a plain mktemp name as fresh", () => {
    expect(targets('printf x > "$TMPDIR/a b/c.md"')).toEqual([{ paths: [path.join(OWN, "a b/c.md")], tmp: "own" }]);
    // Compared relative to OWN: a cd's folder is resolved, which on Windows adds a drive.
    const [inT] = targets('cd "$TMPDIR/t" && printf x > a.md');
    expect(inT?.paths.map((p) => path.relative(OWN, p))).toEqual([path.join("t", "a.md")]);
    expect(inT?.tmp).toBeUndefined();
    expect(targets('d=$(mktemp -d); printf x > "$d/x"')).toEqual([{ paths: [], tmp: "made" }]);
    expect(targets('R=$TMPDIR/fx; printf x > "$R/x"')).toEqual([{ paths: [path.join(OWN, "fx", "x")], tmp: "own" }]);
    // Never past the folder, never the folder itself.
    expect(targets('printf x > "$TMPDIR/../a.ts"')).toEqual([undefined]);
    expect(targets('printf x > "$TMPDIR/"')).toEqual([undefined]);
    // Literal path variables remain unknown, as do assignments made twice, by read, or to anything else.
    for (const line of ['f=sub; printf x > "$f/a"', 'd=$(mktemp -d); d=x; printf x > "$d/a"', 'read d < a; printf x > "$d/a"', 'd=$HOME; printf x > "$d/a"']) expect(targets(line), line).toEqual([undefined]);
  });

  it("requires an earlier, unconditional, unquoted NAME= whose expansion actually names scratch", () => {
    for (const line of [
      'printf x > "$d/a"; d=$(mktemp -d)',
      'false && d=$(mktemp -d); printf x > "$d/a"',
      'if false; then d=$TMPDIR/x; fi; printf x > "$d/a"',
      '(d=$TMPDIR/x); printf x > "$d/a"',
      'd=$TMPDIR/x & printf x > "$d/a"',
      `d='$TMPDIR/x'; printf x > "$d/a"`,
      `d='$(mktemp -d)'; printf x > "$d/a"`,
      '"d"=$TMPDIR/x; printf x > "$d/a"',
      'd=$TMPDIR/x; read d; printf x > "$d/a"',
      'd=$TMPDIR/x; export -p d=sub; printf x > "$d/a"',
      'd=$TMPDIR/x; getopts -- ab d; printf x > "$d/a"',
    ]) expect(targets(line), line).toEqual([undefined]);
    expect(targets('true && d="$(mktemp -d)" && printf x > "$d/a"')).toEqual([{ paths: [], tmp: "made" }]);
  });

  it("allows literal options, plain names and expanding values, refusing names bash can split or evaluate", () => {
    for (const name of ["declare", "export", "local", "typeset", "readonly"]) {
      const known = (assignment: string) => lineTargets(`d=$(mktemp -d); ${name} ${assignment}; cp README.md "$d/"`, START, OWN).tmpVars.has("d");
      for (const ok of ['x="$PWD"', "x=$(echo one)", "x=$v", "-- x=1"]) expect(known(ok), `${name} ${ok}`).toBe(true);
      for (const no of ['"x"=$v', "\\x=$v", "-$opt x=1", "$var=1", "x[n]=1"]) expect(known(no), `${name} ${no}`).toBe(false);
    }
    for (const option of ["n", "i", "a", "A", "I"]) expect(lineTargets(`d=$TMPDIR/x; declare -${option} x=1; echo x > "$d/a"`, START, OWN).tmpVars.size).toBe(0);
  });

  it("recognizes names after quote removal and traces only where the line can't assign PS4", () => {
    for (const spelling of ['P"S4"', "P\\S4", "P''S4", "$'PS\\x34'"]) expect(namesText(spelling)).toBe("PS4");
    expect(namesText("C''DPATH")).toBe("CDPATH");
    for (const trace of ["set -x", "set -euxo pipefail", "set -o xtrace"]) {
      const script = `${trace}; d=$(mktemp -d); cp a.ts "$d/x"`;
      expect(lineTargets(script, START, OWN).tmpVars.has("d"), trace).toBe(true);
      expect(lineTargets(`read P"S4" < a.ts; ${script}`, START, OWN).distrusts.map((d) => d.command)).toContain(trace);
    }
  });

  it("reads mixed quoting the way bash does", () => {
    // The name ends at a quoted letter: `"$TMP"'DIR/x'` is $TMP, then DIR/x.
    expect(targets(`printf x > "$TMP"'DIR/x'`)).toEqual([undefined]);
    expect(targets(`printf x > "$TMPDIR"'/x'`)).toEqual([{ paths: [path.join(OWN, "x")], tmp: "own" }]);
    // A sed script whose only expansion is $TMPDIR is read with a path in it, so it no longer makes $TMPDIR unknown.
    expect(lineTargets(`sed -n 's|a|'"$TMPDIR"'|p' -- x.py > "$TMPDIR/t"`, START).tmpdirKnown).toBe(true);
    expect(lineTargets(`sed -n 's|a|'"$X"'|p' -- x.py > "$TMPDIR/t"`, START).tmpdirKnown).toBe(false);
    expect(writeTarget({ text: "~/a", source: "~/a" }, START)).toEqual({ paths: [path.join(homedir(), "a")] });
    // `~+` is $PWD, which the line may set: not read. A U+0001 in a text-only word is a letter, not the glob mark (cut review 1).
    expect(writeTarget({ text: "~+/a", source: "~+/a" }, START)).toBeUndefined();
    expect(writeTarget({ text: "n\u0001.md" }, START)).toEqual({ paths: [`${START}${path.sep}n\u0001.md`] });
    // Text only, a glob may be bash's: never read as one name (cut review 1, `bash $TMPDIR/*`).
    expect(inSessionTmp("$TMPDIR/*", lineTargets("bash $TMPDIR/*", START, "/t/own"))).toBe(false);
  });

  it("names the command that stops Orchid trusting $TMPDIR, in walk order", () => {
    const cases: [string, string, number][] = [
      ['export PATH="$PWD/bin:$PATH"; printf x > "$TMPDIR/a"', "sets PATH", 0],
      // A bare assignment is no command the walk visits (-1): the next command is not blamed for it (cut review 1, A3).
      ['TMPDIR=src; printf x > "$TMPDIR/a"', "sets TMPDIR", -1],
      ['printf x > R.md; mv README.md R.md; printf x > "$TMPDIR/a"', "may make or move a link", 1],
      ['source x.sh; printf x > "$TMPDIR/a"', "may change what a command runs or where the shell is", 0],
      // A prefix is blamed as itself, not as the program it is set for.
      ['PATH=/x printf x > "$TMPDIR/a"', "sets PATH for `printf x`", 0],
    ];
    for (const [line, why] of cases) expect(lineTargets(line, START).distrusts.map((d) => d.why), line).toEqual([why]);
    expect(lineTargets('declare -i n=1; ulimit -n 9; printf x > "$TMPDIR/a"', START).distrusts.map((d) => d.command)).toEqual(["declare -i n=1"]);
    // Every cause on the line, in order (cut review 2: a refusal names them all).
    expect(lineTargets('ln -s a.ts sub/l; PATH=./bin:$PATH make > "$TMPDIR/x"', START).distrusts.map((d) => d.why)).toEqual(["may make or move a link", "sets PATH for `make`"]);
  });

  it("reads a word without its place (a script a shell runs) only by $TMPDIR or a variable main follows", () => {
    expect(inSessionTmp("$TMPDIR/run.sh", lineTargets('bash "$TMPDIR/run.sh"', START))).toBe(true);
    expect(inSessionTmp("$TMPDIR/run.sh", lineTargets('PATH=x; bash "$TMPDIR/run.sh"', START))).toBe(false);
    expect(inSessionTmp("$X/run.sh", lineTargets('bash "$X/run.sh"', START))).toBe(false);
    expect(writeTarget({ text: "$TMPDIR/x" }, UNKNOWN)).toBeUndefined();
  });
});

describe("no other module reads a write target on its own (#634)", () => {
  const root = path.join(import.meta.dirname, "..", "..");
  const sources = readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => path.posix.join("src", f.split(path.sep).join("/")));
  const lines = (f: string) => readFileSync(path.join(root, f), "utf8").split("\n").map((l, i) => ({ at: `${f}:${i + 1}`, l }));

  it("only write-target.ts reads a `$NAME/...` path word, $TMPDIR or a mktemp folder", () => {
    // A regex for a word that starts with a variable (`/^\$\{?(\w+)\}?.../`), for $TMPDIR, or for `$(mktemp)`.
    const reads = /\\\$\\\{\?\(\\w|\\\$\\\{\?TMPDIR|\\\$TMPDIR|\\\$\\\(mktemp/;
    const found = sources.filter((f) => f !== "src/shell/write-target.ts").flatMap((f) => lines(f).filter(({ l }) => reads.test(l)).map(({ at, l }) => `${at}: ${l.trim()}`));
    expect(found).toEqual([]);
  });

  it("every module that judges where a redirect lands reads it through writeTarget", () => {
    // A check of a write redirect (`WRITE_OPS.has(r.op)`, `WRITES.has(...)`, `r.op.includes(">")`, `r.op !== ">"`).
    const judges = /WRITE_OPS\.has\(|WRITES\.has\(|r\.op\.includes\(">"\)|r\.op !== ">"/;
    const files = sources.filter((f) => judges.test(readFileSync(path.join(root, f), "utf8")));
    expect(files.length).toBeGreaterThanOrEqual(5);
    // No exemption (#648 controller decision): once #665 widens following, a check outside the reader would silently not follow.
    for (const f of files) expect(readFileSync(path.join(root, f), "utf8"), f).toMatch(/\bwriteTarget\(/);
  });

  it("every fallback from a word's text to its glob source keeps a U+0001 in it a letter (textSource)", () => {
    // `x.source ?? x.text`, `sources[k] ?? text`: a text read as a glob source as it is, where globUnescape then drops a U+0001 (cut review 1).
    const fallback = /(?:source|sources\??\.?\[[^\]]*\])\s*\?\?\s*(?!textSource\(|sourceOf\(|globEscape\()[\w.]*\b(?:text|a|w|x|word)\b(?!\s*\(|\.source)/;
    const found = sources.flatMap((f) => lines(f).filter(({ l }) => fallback.test(l)).map(({ at, l }) => `${at}: ${l.trim()}`));
    expect(found).toEqual([]);
  });
});
