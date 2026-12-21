import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { destructiveCommand, shellAuthorityProblem, worktreesRoot, type WorkState } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { workerTmpDir } from "../../src/authority/worker-tmp.js";
import { INSTRUCTIONS } from "../../src/shell/advice.js";
import { quote } from "../../src/sandbox/sandbox.js";
import { stubHome, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/** The causes a refusal names (advice.ts namedCauses): the text after "Orchid can't place it.", or "" for none. */
const causes = (refusal: string): string => /(?:empties|writes over|where Orchid cannot tell)\. ([\s\S]*)$/.exec(refusal)?.[1] ?? "";

/**
 * #634: the command reader could not follow a safe write target, so it refused, twice on a line that
 * already followed the refusal's own advice. One reader of write targets now serves every check
 * (src/shell/write-target.ts), including the scratch variables followed since #665.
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
  /** The unsandboxed hook alone (hookU). */
  const hook = (template: string): string | undefined => shellAuthorityProblem(template.replaceAll("ROOT", root).replaceAll("PLACE", place), { kind: "worker", root, worktree: place, cwd: place });
  return { root, place, tmp, verdict, restricted, hook };
}

const dirty: WorkState = { ...clean, changed: [{ path: "src/pkg/parse.py", status: "M" }, { path: "a.ts", status: "M" }] };

it("filesystem errors on command words return a decision from every checker (#678)", () => {
  const { root, place, tmp, hook, restricted } = setup();
  const scope = { root, worktree: place, cwd: place, sandboxed: true };
  const legal = "x".repeat(120);
  writeFileSync(path.join(place, legal), "hello");
  const words = [legal, "a.ts/x", ...[300, 1100, 5000].map(n => "x".repeat(n))];
  const loop = path.join(place, "loop");
  symlinkSync(loop, loop, process.platform === "win32" ? "junction" : "dir");
  words.push("loop/x");
  for (const word of words) {
    for (const command of [`cat ${word}`, `echo "${word}" > notes.md`, `cp a.ts ${word}`]) {
      const answers = [hook(command), shellAuthorityProblem(command, { kind: "worker", ...scope }), restricted(command)];
      const loss = destructiveCommand(command, { ...scope, base: "main", state: clean });
      for (const state of [clean, dirty]) {
        const d = decidePermission("Bash", { command }, { ...scope, agentId: "w", state, tmp }, DEFAULT_CONFIG);
        expect(typeof d.allow).toBe("boolean");
        answers.push(d.allow ? undefined : d.reason);
      }
      for (const reason of answers) if (reason !== undefined) expect(reason).toMatch(/\S/);
      if (word === legal && command.startsWith("cat ")) {
        expect(loss).toBeUndefined();
        expect(answers).toEqual(Array(5).fill(undefined));
      }
    }
  }
});

it("a failed disk check refuses the request without echoing the failed path (#678)", () => {
  const { root } = setup();
  const state = { ...clean, tracked: () => { throw Object.assign(new Error("unreadable-private-path"), { code: "EACCES" }); } };
  const command = "cp README.md a.ts";
  const d = destructiveCommand(command, { root, base: "main", state });
  expect(d).toMatchObject({ class: "never", problem: expect.stringContaining("could not finish checking") });
  expect(JSON.stringify(d)).not.toContain("unreadable-private-path");
  expect(destructiveCommand(command, { root, base: "main", state: clean })).toBeUndefined();
});

describe("one write-target reader (#634)", () => {
  it.skipIf(process.platform === "win32")("Perl advice keeps relative, absolute and home-based script paths pointing at the same file", () => {
    const { place, tmp, verdict, hook } = setup();
    const script = path.join(place, "report.pl");
    writeFileSync(script, 'print "report";');
    const run = (word: string, SCRIPT: string) =>
      execFileSync("bash", ["-c", `perl ${word} a.ts`], { cwd: place, env: { ...process.env, SCRIPT, tool: "report" }, encoding: "utf8" });
    const advice = verdict('perl $SCRIPT a.ts > "$TMPDIR/o.txt"');
    expect(advice).toContain("for a relative script path, put ./ at its start");
    expect(advice).toContain("For an absolute path, write out the full path in quotes");
    const relative = /put \.\/ at its start \(([^)]+)\)/.exec(advice!)![1]!;
    for (const [word, value] of [[relative, "report.pl"], [quote(script), script]] as const) {
      expect(verdict(`perl ${word} a.ts > "$TMPDIR/o.txt"`)).toBeUndefined();
      expect(run(word, value)).toBe("report");
    }

    const home = path.join(tmp, "Pat Lee's home");
    mkdirSync(path.join(home, "bin"), { recursive: true });
    writeFileSync(path.join(home, "bin/report.pl"), 'print "home report";');
    stubHome(home);
    try {
      const message = hook("perl ~/bin/$tool.pl a.ts");
      const word = /rest in double quotes \(([^)]+)\)/.exec(message!)![1]!;
      expect(hook(`perl ${word} a.ts`)).toBeUndefined();
      expect(verdict(`perl ${word} a.ts`)).toBeUndefined();
      expect(run(word, "")).toBe("home report");
    } finally {
      vi.unstubAllEnvs();
    }
  });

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

  it.skipIf(process.platform === "win32")("follows worker scratch copies and cds, checking the fallback if a cd fails (#634 rows 1 and 3, #665)", () => {
    const { verdict, tmp, root, hook, restricted } = setup();
    const cd = 'cd "$TMPDIR" && mkdir -p t && cd t';
    for (const line of [
      'D=$(mktemp -d); cp README.md "$D/"',
      'D=$(mktemp -d); printf x > "$D/x"',
      'D=$(mktemp -d) && cd "$D" && printf x > a.ts',
      `R=$TMPDIR/fx && mkdir -p $R && cd $R && cat > a.md <<'E'\nx\nE`,
      'R=$TMPDIR/fx && cd "$R" && printf x > a.md',
      'R=$TMPDIR/t; cp README.md "$R/"',
      'cd "$TMPDIR"; printf x > u.txt',
      `${cd}\nprintf x > a/a.md\nprintf y > b.md`,
      `${cd} && printf x > a.ts`,
    ]) {
      expect(verdict(line), line).toBeUndefined();
      expect(verdict(line, dirty), line).toBeUndefined();
      expect(hook(line), line).toBeDefined();
      expect(restricted(line), line).toBeDefined();
    }
    expect(verdict(`${cd}\nprintf x > a.ts`, dirty)).toMatch(/^asks: [\s\S]*uncommitted/);
    expect(verdict('D=$(mktemp -d); cp "$D/p.py" a.ts', dirty)).toMatch(/^asks: [\s\S]*uncommitted/);
    expect(verdict('D=sub; cp README.md "$D/"')).toBeDefined();
    expect(verdict('D=$(mktemp -d); cp -r src "$D/"')).toBeDefined();
    expect(verdict('D=$(mktemp -d) && cd "$D" && printf x > ../a.ts')).toBeDefined();
    expect(verdict('D=$(mktemp -d); read D < a.ts; cp README.md "$D/"')).toBeDefined();
    expect(verdict(`${cd}\nrm -f a.ts`, dirty)).toBeDefined();
    symlinkSync(root, path.join(tmp, "out"));
    symlinkSync(path.join(root, "a.ts"), path.join(tmp, "t", "a.ts"));
    expect(verdict('R=$TMPDIR/out; printf x > "$R/a.ts"')).toBeDefined();
    expect(verdict('R=$TMPDIR/t; cp a.ts "$R/"')).toBeDefined();
    expect(verdict('R=$TMPDIR/t; cd "$R" && printf x > a.ts')).toBeDefined();
    expect(verdict(`${cd}\nprintf x > a.ts`)).toBeDefined();
  });

  it.skipIf(process.platform === "win32")("keeps ordinary expansions and builtins beside scratch variables (#665, correctness review 5)", () => {
    const { verdict } = setup();
    const steps = [
      'echo "${X:-default} ${X%/*} ${#X} ${X/a/b} ${PIPESTATUS[0]}"', "echo $((2*3))", "x=$((1+1))",
      'echo "${X%$suffix}"', 'echo "${X:-$Y}"', 'echo "${X/a/$replace}"',
      "wait", 'wait "$pid"', "type -a node", "umask 077", "ulimit -n 4096", "kill %1", "jobs", "shift", "set +x", "set -x", "pushd .", "time -p printf -v f x",
    ];
    for (const prefix of ["d=$(mktemp -d)", "d=$TMPDIR/t"])
      for (const step of steps) {
        const line = `${prefix}; ${step}; printf x > "$d/n"`;
        expect(verdict(line, dirty), line).toBeUndefined();
        expect(verdict(`${prefix}; ${step}; cp a.ts "$d/"`, dirty), line).toBeUndefined();
      }
    expect(verdict('d=$(mktemp -d); npm run build > "$d/b.log" 2>&1 & pid=$!; npx vitest run > "$d/t.log" 2>&1; wait "$pid"')).toBeUndefined();
    for (const step of ['echo "${x:=v}"', 'echo "${!x}"', 'echo "${x:n}"', "i=$((i+1))", "[[ $n -gt 2 ]]", "declare -i n=1", "wait -p d", "jobs -x read d", 'read P"S4" < a.ts; set -x']) {
      const line = `d=$(mktemp -d); ${step}; printf x > "$d/n"`;
      expect(verdict(line, dirty), line).toBeDefined();
    }
  });

  it.skipIf(process.platform === "win32")("names what stops Orchid trusting $TMPDIR and gives advice that runs (correctness review 5, MUST 2)", () => {
    const { verdict } = setup();
    expect(verdict('ulimit -n 4096; npm test > "$TMPDIR/ul.log" 2>&1', dirty)).toBeUndefined();
    // A variable's value may itself assign when bash reads it again as arithmetic.
    for (const line of [
      'declare -i n=1; echo x > "$TMPDIR/x"',
      'sum=0; for n in 1 2 3; do sum=$((sum+n)); done; echo "$sum" > "$TMPDIR/sum"',
      'count=0; count=$((count+1)); echo "$count" > "$TMPDIR/n"',
      'd=$(mktemp -d); i=$((i+1)); echo "$i" > "$d/n"',
    ]) {
      const why = causes(verdict(line, dirty)!);
      expect(why, line).toContain(INSTRUCTIONS.keepState.say);
      expect(why, line).not.toContain(INSTRUCTIONS.nameOut.say);
      expect(verdict(line.split(" > ")[0]!, dirty), line).toBeUndefined();
      expect(verdict(line.replace(/"[^"]+"$/, "PLACE/n"), dirty), line).toBeUndefined();
    }
    // A bare PATH may change what every later command is: the refusal says so, and the advised split runs.
    const why = verdict('export PATH="$PWD/node_modules/.bin:$PATH"; vitest run > "$TMPDIR/vt4.log"');
    expect(why).toContain("`export PATH=$PWD/node_modules/.bin:$PATH` sets PATH");
    expect(causes(why!)).toContain(INSTRUCTIONS.keepState.say);
    expect(verdict('vitest run > "$TMPDIR/vt4.log"')).toBeUndefined();
    // Where the writing command itself is the cause, running it on its own changes nothing: the worktree is the instruction.
    const self = verdict('mv x.py "$TMPDIR/x.py"');
    expect(self).toContain("may make or move a link");
    expect(causes(self!)).toContain(INSTRUCTIONS.copyIn.say);
    expect(causes(self!)).not.toContain(INSTRUCTIONS.ownCommand.say);
    expect(verdict('mv x.py "sub/x.py"')).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("keeps review 5's quoted and escaped declaration names refused beside their counterparts", () => {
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
      for (const spelling of ['"x"', "\\x"]) {
        const line = `d=$(mktemp -d); ${builtin} ${spelling}=$v; cp README.md "$d/"`;
        if (verdict(line) === undefined) wrong.push(`allowed: ${line}`);
      }
      const scratch = `d=$(mktemp -d); ${builtin} x=$v; cp README.md "$d/"`;
      if (verdict(scratch) !== undefined) wrong.push(`refused: ${scratch} -> ${verdict(scratch)}`);
    }
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps the cut review's holes closed: a U+0001 in a name, an in-place backup that moves a link, a glob in a script's name", () => {
    const { root, place, verdict } = setup();
    writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    symlinkSync(path.join(root, ".git", "hooks", "pre-commit"), path.join(place, "hk"));
    writeFileSync(path.join(place, "n\u0001.md"), "work\n");
    writeFileSync(path.join(place, "n.md"), "work\n");
    const work: WorkState = { ...clean, changed: [{ path: "n\u0001.md", status: "A" }, { path: "n.md", status: "A" }] };
    // Item 1: a U+0001 in a name is a letter; the file holds work, as its plain-named counterpart does.
    for (const name of ["n\u0001.md", "n.md"]) {
      expect(verdict(`rm -f "${name}"`, work), name).toMatch(/^asks: /);
      expect(verdict(`printf x > "${name}"`, work), name).toMatch(/^asks: /);
      expect(verdict(`cp x.py ${name}`, work), name).toMatch(/^asks: /);
    }
    // Item 2: an in-place edit renames the file to its backup, so a link edited becomes a link at the backup's name, in every spelling.
    for (const edit of ["sed -i.bak s/a/a/ hk", "sed -i .bak s/a/a/ hk", "sed --in-place=.bak s/a/a/ hk", "sed -i'.bak' s/a/a/ hk", "perl -i.bak -pe 1 hk", "perl -pi.bak -e 1 hk"]) {
      expect(verdict(`${edit}; echo x > hk.bak`), edit).toMatch(/^hook: /);
      expect(verdict(`${edit.replace("hk", "x.py")}; echo x > sub/n.txt`), edit).toBeUndefined();
    }
    // A sed backup suffix holding `$TMPDIR` names a backup Orchid doesn't read: the temp folder is no longer known on that line.
    expect(verdict(`sed --in-place='$TMPDIR' s/a/b/ x.py; echo x > "$TMPDIR/a"`)).toMatch(/can't trust `\$TMPDIR`/);
    // Cut review 2, item 4: a backup that moves a plain file into the temp folder from outside counts too; one within it, or of a plain file in the worktree, doesn't.
    expect(verdict(`sed -i"$TMPDIR"/'*' s/a/a/ x.py; cp x.py "$TMPDIR/q"`)).toMatch(/can't trust `\$TMPDIR`/);
    expect(verdict(`sed -i.bak 's/a/b/' "$TMPDIR/p.py"; rm "$TMPDIR/p.py.bak"`)).toBeUndefined();
    expect(verdict(`cp a.ts "$TMPDIR/a.ts" && sed -i.bak 's/a/b/' "$TMPDIR/a.ts"`)).toBeUndefined();
    // Item 3: a glob in the name of a script a shell runs is bash's, not a name in the temp folder.
    expect(verdict("git commit -m x; bash $TMPDIR/*")).toBeDefined();
    expect(verdict('bash "$TMPDIR/run.sh"')).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("keeps cut review 2's holes closed beside the everyday lines main runs", () => {
    const { root, place, verdict } = setup();
    const hooks = path.join(root, ".git", "hooks");
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\n");
    symlinkSync(path.join(hooks, "pre-commit"), path.join(place, "hk"));
    for (const d of ["~", "src/pkg/~"]) {
      mkdirSync(path.join(place, d));
      writeFileSync(path.join(place, d, "w.md"), "work\n");
    }
    const work: WorkState = { ...clean, changed: [{ path: "~/w.md", status: "A" }, { path: "src/pkg/~/w.md", status: "A" }] };
    const wrong: string[] = [];
    // Item 1: a quoted or escaped leading `~` is a folder named ~ here: emptying a file with work in it asks, in every spelling.
    for (const line of ['echo x > "~/w.md"', "printf x > \\~/w.md", ": > '~/w.md'", 'echo x 2> "~/w.md"', 'echo x | tee "~/w.md"', 'cd src/pkg && echo x > "~/w.md"', "cd src/pkg && printf x > \\~/w.md", 'cd src/pkg && echo x | tee "~/w.md"'])
      // tee over a file it can't name is refused outright (as on main); every other spelling asks.
      if (!(line.includes("tee") ? /^(asks|supervisor): / : /^asks: /).test(verdict(line, work) ?? "")) wrong.push(`doesn't ask: ${line} -> ${verdict(line, work)}`);
    // Its counterpart: a new file under that name runs.
    if (verdict('printf x > "~/a"', work) !== undefined) wrong.push('refused: printf x > "~/a"');
    // Item 2: perl's digit-first bundles edit in place, so a backup of a link is a link at the backup's name.
    for (const edit of ["perl -0777pi -e 1 hk", "perl -0pi -e 1 hk", "perl -l0pi -e 1 hk", "perl -0777pi.bak -e 1 hk", "perl -0777pi'sub/*' -e 1 hk"]) {
      if (verdict(`${edit}; echo x > sub/n.txt`) === undefined) wrong.push(`allowed: ${edit}`);
      if (verdict(`${edit.replace("hk", "x.py")}; echo x > sub/n.txt`) !== undefined) wrong.push(`refused: ${edit.replace("hk", "x.py")}`);
    }
    // Cut review 3, hole 1: -F takes its pattern only from its own word, so a -i after it is in place.
    for (const edit of ["perl -F -i -e 1 hk", "perl -F -pi -e 1 hk", "perl -aF -i -e 1 hk", "perl -anF -i -e 1 hk", "perl '-F' -i -e 1 hk", "perl -F -i.bak -e 1 hk"])
      if (verdict(`${edit}; echo x > sub/n.txt`) === undefined) wrong.push(`allowed: ${edit}`);
    if (verdict("perl -F, -ane 1 x.py; echo x > sub/n.txt") !== undefined) wrong.push("refused: perl -F, -ane 1 x.py");
    // Item 3: sed's quoted short suffix is read as written; the #672 line is refused.
    for (const line of ["sed -i'sub/*' s/a/a/ hk; cp x.py sub/hk", "sed -i'*.bak' s/a/a/ hk; echo x > hk.bak", "sed -i.bak -f /dev/null hk; echo x > hk.bak"]) if (verdict(line) === undefined) wrong.push(`allowed: ${line}`);
    // Item 4: a backup of a plain file moves no link: these run, as on main.
    for (const line of ['sed -i.bak \'s/a/b/\' x.py; npm test > "$TMPDIR/t.log"', 'perl -i.bak -pe \'s/a/b/\' x.py; npm test > "$TMPDIR/t.log"', 'sed -i.orig \'s/a/b/\' a.ts && diff a.ts a.ts.orig > "$TMPDIR/d.txt"'])
      if (verdict(line) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line)}`);
    // Item 5: `~` past a word's start is a letter.
    for (const line of ["echo x > a.ts~", "cp a.ts a.ts~", "rm -f a.ts~", "echo x | tee notes~", "echo x > src/~tmp"]) if (verdict(line) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line)}`);
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("closes the hook's P4: a quoted ~ under a link the agent made is that link's folder (unsandboxed)", () => {
    const { root, place } = setup();
    symlinkSync(path.join(root, ".git", "hooks"), path.join(place, "sub", "~"));
    const hook = (command: string) => shellAuthorityProblem(command, { kind: "worker", root, worktree: place, cwd: place, sandboxed: false });
    // Cut review 3, P1: a quote anywhere in the prefix up to the first `/` keeps `~` a letter too.
    for (const line of ['cd sub && echo x > "~/pre-commit"', "cd sub && echo x > \\~/pre-commit", 'cd sub && cp x.py "~/pre-commit"', 'cd sub && echo x > ~"/pre-commit"', 'cd sub && echo x > ~""/pre-commit', "cd sub && echo x > ~''/pre-commit", "cd sub && echo x > ~\\/pre-commit", "cd sub && echo x > ~'/'pre-commit", 'cd sub && rm -f ~""/pre-commit', 'cd sub && cp x.py ~""'])
      expect(hook(line), line).toBeDefined();
    expect(hook('cd sub && echo x > "notes.md"')).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("each refusal names causes that are on the line, each with an instruction whose example runs in every mode", () => {
    const { verdict: judge, restricted, tmp: own, root, place } = setup();
    // A link in the worker's temp folder that leads out of it, into the main checkout.
    symlinkSync(root, path.join(own, "out"));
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
      ["rm", (t) => `rm -f ${t}`],
    ];
    /**
     * Refusals whose advice is no write place: ln's where it can't tell what a link replaces, tee's over a
     * file it can't name, line-disk.ts's refusal beside a link maker, the hook's hard-link refusal,
     * git-line's unreadable line, destructive.ts's runAlone and its delete advice. Each is as on main.
     */
    const noPlace = [/`ln` may write over or delete files/, /`tee .*` may write over a file\. Use the Edit tool, or `tee -a`/, /Run the command that makes the link on a line of its own first\./, /List the files, then name them/, /Delete the folder instead/, /Put that part in a script file, or write it as plain commands/, /runs after a command that moves files, so Orchid can't tell what it loses\. Run it as its own command\./, /hard-links .*; a hard link would let them\. Copy its content instead\./];
    // Two names (a space, and folders) cover what three did; CI time is budgeted (#336).
    const names = ["my file.md", "deep/er/n.md"];
    /** Lines refused because Orchid can't tell, or won't allow, where they write: what comes before the writer, its target, what comes after. */
    type Seed = { prefix?: string; target: string; suffix?: string };
    const tmp = (name: string) => `"$TMPDIR/${name}"`;
    const seeds: [string, (name: string) => Seed][] = [
      ["a variable it can't know", () => ({ prefix: "read f < a.ts; ", target: '"$f"' })],
      ["a cd to a place it can't know", (n) => ({ prefix: 'cd "$X"; ', target: `"${n}"` })],
      ["outside the worktree", (n) => ({ target: `~/"${n}"` })],
      // #634 rows 1 and 3. Which writes are possible depends on the writer and the cd's outcome.
      ["row 1: a mktemp folder in a variable", () => ({ prefix: "D=$(mktemp -d); ", target: '"$D/"' })],
      ["row 1 as written: a cd into a variable", (n) => ({ prefix: "R=$TMPDIR/fx && cd $R && ", target: `"${n}"` })],
      ["row 3: a cd that may have failed", (n) => ({ prefix: 'cd "$TMPDIR" && mkdir -p t && cd t\n', target: `"${n}"` })],
      // Correctness review 5, MUST 2: lines that write to "$TMPDIR/..." beside something that may stop Orchid trusting it.
      ["declare -i", (n) => ({ prefix: "declare -i n=1; ", target: tmp(n) })],
      ["arithmetic in a loop", (n) => ({ prefix: "sum=0; for n in 1 2 3; do sum=$((sum+n)); done; ", target: tmp(n) })],
      ["an arithmetic assignment", (n) => ({ prefix: "count=0; count=$((count+1)); ", target: tmp(n) })],
      ["ulimit", (n) => ({ prefix: "ulimit -n 4096; ", target: tmp(n) })],
      ["export PATH", (n) => ({ prefix: 'export PATH="$PWD/node_modules/.bin:$PATH"; ', target: tmp(n) })],
      ["a move beside it", (n) => ({ prefix: "mv README.md R.md; ", target: tmp(n) })],
      ["a sed script Orchid can't read", (n) => ({ prefix: 'sed "s/$X/y/" x.py > o.txt; ', target: tmp(n) })],
      // Cut review 1, item 4: what may change what commands run, TMPDIR set, a PATH prefix, and a cause beside a worktree name.
      ...["eval x=1; ", "source x.sh; ", ". x.sh; ", "alias ll=ls; ", "enable -n echo; "].flatMap((prefix): [string, (name: string) => Seed][] => [
        [prefix.trim(), (n) => ({ prefix, target: tmp(n) })],
        [`${prefix.trim()} beside a worktree name`, (n) => ({ prefix, target: `"sub/${n}"` })],
      ]),
      ["export TMPDIR", (n) => ({ prefix: "export TMPDIR=/var/x; ", target: tmp(n) })],
      ["declare TMPDIR", (n) => ({ prefix: "declare TMPDIR=/var/x; ", target: tmp(n) })],
      ["a PATH prefix", (n) => ({ prefix: "PATH=/x:$PATH ", target: tmp(n) })],
      ["a TMPDIR prefix", (n) => ({ prefix: "TMPDIR=/var/x ", target: tmp(n) })],
      // Cut review 2: two causes on one line, and the controller's everyday lines.
      ["two causes", (n) => ({ prefix: "ln -s a.ts sub/l; PATH=./bin:$PATH ", target: tmp(n) })],
      ["source then a command", (n) => ({ prefix: "source .venv/bin/activate && ", target: tmp(n) })],
      ["hash -r", (n) => ({ prefix: "hash -r; ", target: tmp(n) })],
      ["a cd into a name under $TMPDIR", (n) => ({ prefix: 'cd "$TMPDIR/$f" && ', target: `"${n}"` })],
      ["export PATH beside a cd", (n) => ({ prefix: "export PATH=/x:$PATH; cd sub; ", target: `"${n}"` })],
      // A3: a bare assignment is no command the walk visits; the writer after it isn't blamed.
      ["A3: a bare TMPDIR", (n) => ({ prefix: "TMPDIR=X; ", target: tmp(n) })],
      // Cut review 1, item 5: what in the target is unknown.
      ["a loop variable under $TMPDIR", () => ({ prefix: "for f in a b; do ", target: '"$TMPDIR/$f.log"', suffix: "; done" })],
      ["a loop variable under sub", () => ({ prefix: "for f in a b; do ", target: '"sub/$f.log"', suffix: "; done" })],
      ["a substitution", () => ({ target: '"$TMPDIR/$(date +%s).txt"' })],
      ["..", (n) => ({ target: `"$TMPDIR/a/../${n}"` })],
      ["a link out of the temp folder", (n) => ({ target: `"$TMPDIR/out/${n}"` })],
      // Cut review 4, MUST 4: the PR's own new refusals name their causes too.
      ["a literal folder named $TMPDIR", (n) => ({ target: `'$TMPDIR/${n}'` })],
      ["~+", (n) => ({ target: `~+/"${n}"` })],
      ["a ~ after an assignment's =", (n) => ({ target: `foo=~/"${n}"` })],
      ["a move out of the temp folder", (n) => ({ prefix: 'sort a.ts > "$TMPDIR/s.ts" && mv "$TMPDIR/s.ts" a.ts; ', target: tmp(n) })],
    ];
    const wrong: string[] = [];
    // Every instruction's example runs in every mode; the worktree-only ones in restricted mode too.
    for (const [key, { examples }] of Object.entries(INSTRUCTIONS))
      for (const example of examples) {
        const line = example.replaceAll("PLACE", place);
        for (const state of [clean, dirty]) if (judge(line, state) !== undefined) wrong.push(`${key}'s example is refused: ${line} -> ${judge(line, state)}`);
        if (["nameOutHere", "noDotDot", "joinCd", "cdOut", "notThroughCdHere"].includes(key) && restricted(line) !== undefined) wrong.push(`${key}'s example is refused in restricted mode: ${line}`);
      }
    const says = Object.values(INSTRUCTIONS).map((i) => i.say);
    const plain = (line: string) => line.replace(/["']/g, "");
    let refusals = 0;
    let named = 0;
    const checkCauses = (where: string, refused: string, refusal: string) => {
      const text = causes(refusal);
      if (!text) return false;
      named++;
      // Each part names a cause and its instruction; every word it quotes, the instructions' own aside, is on the line.
      let rest = text;
      for (const say of says) rest = rest.split(say).join("");
      if (rest === text) wrong.push(`no instruction (${where}): ${refusal}`);
      for (const [, quoted] of rest.matchAll(/`([^`]+)`/g)) if (quoted !== "$TMPDIR" && !plain(refused).includes(plain(quoted!).replace(/\.\.\.$/, ""))) wrong.push(`names \`${quoted}\`, which isn't on the line (${where}): ${refused} -> ${refusal}`);
      return true;
    };
    for (const [seed, make] of seeds)
      for (const [writer, how] of writers)
        for (const name of names) {
          const s = make(name);
          const refused = ((s.prefix ?? "") + how(s.target) + (s.suffix ?? "")).replaceAll("PLACE", place);
          const refusal = verdict(refused);
          if (refusal === undefined) continue;
          refusals++;
          // A refusal of a write names what is unknown, or says the place is outside, or is one of the noPlace kinds.
          if (!checkCauses(`${seed}, ${writer}, ${name}`, refused, refusal) && !/writes outside your worktree/.test(refusal) && !noPlace.some((r) => r.test(refusal))) wrong.push(`no cause (${seed}, ${writer}): ${refusal}`);
        }
    // Restricted mode refuses "$TMPDIR/…": no instruction there may lead to it (cut review 5, SHOULD 5).
    for (const [writer, how] of writers.slice(0, 2))
      for (const name of names.filter((n) => !n.includes(" ")))
        for (const refused of [`cd "$X"; ${how(name)}`, how(`'$TMPDIR/${name}'`), how(`'$HOME/${name}'`), how(`"$f/${name}"`), how(`~+/${name}`)]) {
          const refusal = restricted(refused);
          if (refusal === undefined) continue;
          refusals++;
          if (checkCauses(`restricted, ${writer}`, refused, refusal) && causes(refusal).includes('"$TMPDIR/')) wrong.push(`restricted offers "$TMPDIR/…": ${refused} -> ${refusal}`);
        }
    expect(wrong).toEqual([]);
    expect(refusals).toBeGreaterThan(20);
    expect(named).toBeGreaterThan(20);
  }, budget(30_000, "judges a few hundred distinct generated lines through the hook and the supervisor (each parses and walks the line, the supervisor several times); about 2 s on an idle machine"));

  it.skipIf(process.platform === "win32")("each instruction, followed on the line it is given for, runs or asks as the job would (cut review 4)", () => {
    const { verdict, restricted, hook, tmp: own, root } = setup();
    symlinkSync(root, path.join(own, "ol"));
    // [refused line, the instruction it must give, the line followed as told, what that must get clean and dirty]
    const cases: [string, keyof typeof INSTRUCTIONS, string, "runs" | "asks dirty"][] = [
      ["source .venv/bin/activate && pytest > py.log 2>&1", "fullPath", "source .venv/bin/activate && pytest > PLACE/py.log 2>&1", "runs"],
      ['source .venv/bin/activate && pytest > "$TMPDIR/py.log" 2>&1', "keepState", "source .venv/bin/activate && pytest", "runs"],
      ['source .venv/bin/activate && pytest > "$TMPDIR/py.log" 2>&1', "keepState", "source .venv/bin/activate && pytest > PLACE/py.log 2>&1", "runs"],
      ['PATH=./node_modules/.bin:$PATH vitest run > "$TMPDIR/vt.log"', "keepState", "PATH=./node_modules/.bin:$PATH vitest run > PLACE/vt.log", "runs"],
      ["alias ll='ls -l'; ll > ll.txt", "fullPath", "alias ll='ls -l'; ll > PLACE/ll.txt", "runs"],
      ['mv "$TMPDIR/p.py" src/pkg/parse.py', "copyOut", 'cp "$TMPDIR/p.py" src/pkg/parse.py && rm -f "$TMPDIR/p.py"', "asks dirty"],
      ['sort a.ts > "$TMPDIR/s.ts" && mv "$TMPDIR/s.ts" a.ts', "copyOut", 'sort a.ts > "$TMPDIR/s.ts" && cp "$TMPDIR/s.ts" a.ts && rm -f "$TMPDIR/s.ts"', "asks dirty"],
      ['mv x.py "$TMPDIR/x.py"', "copyIn", 'cp x.py "$TMPDIR/x.py" && rm -f x.py', "runs"],
      ['cp -s PLACE/a.ts "$TMPDIR/w6"; cp x.py "$TMPDIR/w6"', "noLinkMade", 'cp PLACE/a.ts "$TMPDIR/w6"; cp x.py "$TMPDIR/w6"', "runs"],
      ['cp a.ts "$TMPDIR/$f"', "nameOut", 'cp a.ts "$TMPDIR/x.ts"', "runs"],
      ['D=$(mktemp -d); cp -r src "$D/"', "nameOutHere", 'D=$(mktemp -d); cp -r src sub/copy', "runs"],
      ['R=$TMPDIR/ol; printf x > "$R/n.md"', "noLink", 'R=$TMPDIR/t; printf x > "$R/n.md"', "runs"],
      ['R=$TMPDIR/ol; cd "$R"; printf x > a.ts', "notThroughCd", 'printf x > "$TMPDIR/a.ts"', "runs"],
      ["cd sub; echo x > a.txt", "joinCd", "cd sub && echo x > a.txt", "runs"],
      ['cd "$TMPDIR/ol"; echo x > a.ts', "notThroughCd", 'echo x > "$TMPDIR/a.ts"', "runs"],
      ["echo x > '$TMPDIR/a.ts'", "quotedDollar", 'echo x > "$TMPDIR/a.ts"', "runs"],
      ["printf x > ~+/a", "nameOut", "printf x > sub/a", "runs"],
      ["cp x.py foo=~/a.ts", "nameOut", "cp x.py sub/a.ts", "runs"],
      // Cut review 5: a write that isn't a redirect, more than five causes, pushd +N, a move into the temp folder.
      ["source .venv/bin/activate && rm -f py.log && pytest", "alone", "rm -f py.log", "runs"],
      ['source .venv/bin/activate && cp "$TMPDIR/conf.py" src/pkg/conf.py', "alone", 'cp "$TMPDIR/conf.py" src/pkg/conf.py', "runs"],
      ['source a.sh; . b.sh; alias x=y; enable -n echo; export PATH=/x:$PATH; mv "$TMPDIR/p.py" sub/p.py; npm test > "$TMPDIR/t.log"', "copyOut", 'cp "$TMPDIR/p.py" sub/p.py && rm -f "$TMPDIR/p.py"', "runs"],
      ['mv a.ts b.ts; mv x.py y.py; hash -r; cp -r src s2; mv README.md R.md; ln -s q sub/q; echo x > "$TMPDIR/o.txt"', "noLinkMade", 'echo x > "$TMPDIR/o.txt"', "runs"],
      ["pushd +1; echo x > u.txt", "notThroughCd", "echo x > PLACE/u.txt", "runs"],
      ['mv x.py "$TMPDIR/w7"; echo x > "$TMPDIR/w7"', "copyIn", 'cp x.py "$TMPDIR/w7" && rm -f x.py', "runs"],
      ['mv a.ts "$TMPDIR/a.ts"; echo x > "$TMPDIR/o.txt"', "copyIn", 'cp a.ts "$TMPDIR/a.ts" && rm -f a.ts', "asks dirty"],
      // Cut review 11, MUST 1: a tee Orchid can't place names its causes, with tee's own instructions (never `tee -a`, which appends).
      ['source env.sh; npm test | tee "$TMPDIR/t.log"', "keepStateTee", "source env.sh; npm test | tee PLACE/t.log", "runs"],
      ['export PATH=/x:$PATH; npm test | tee "$TMPDIR/t.log"', "keepStateTee", "export PATH=/x:$PATH; npm test", "runs"],
      ["source .venv/bin/activate && pytest | tee py.log", "fullPathTee", "source .venv/bin/activate && pytest | tee PLACE/py.log", "runs"],
    ];
    const wrong: string[] = [];
    for (const [line, key, followed, expected] of cases) {
      const refusal = verdict(line) ?? "";
      if (!refusal.includes(INSTRUCTIONS[key].say)) wrong.push(`${line}: doesn't say ${key} -> ${refusal}`);
      if (verdict(followed) !== undefined) wrong.push(`followed, refused: ${followed} -> ${verdict(followed)}`);
      const d = verdict(followed, dirty);
      if (expected === "runs" ? d !== undefined : !/^asks: /.test(d ?? "")) wrong.push(`followed, dirty: ${followed} -> ${d}`);
    }
    // In restricted mode, the instruction followed runs there too.
    for (const [line, key, followed] of [["echo x > '$TMPDIR/a.ts'", "nameOutHere", "echo x > sub/a.ts"], ["echo x > '$HOME/a.txt'", "nameOutHere", "echo x > sub/a.txt"]] as const) {
      const refusal = restricted(line) ?? "";
      if (!refusal.includes(INSTRUCTIONS[key].say)) wrong.push(`restricted, ${line}: doesn't say ${key} -> ${refusal}`);
      if (restricted(followed) !== undefined) wrong.push(`restricted, followed, refused: ${followed}`);
    }
    // Cut review 7: a `~` script with a word after it is read as possibly a switch; written out, the path runs everywhere.
    for (const [line, followed] of [["perl ~/bin/x.pl a.ts", `perl ${homedir()}/bin/x.pl a.ts`], ["cd sub && perl ~/bin/t.pl ../a.ts", `cd sub && perl ${homedir()}/bin/t.pl ../a.ts`]] as const) {
      for (const refusal of [verdict(line), hook(line)]) if (!refusal?.includes("Write the path out.") || /\$S\b/.test(refusal)) wrong.push(`${line}: no path cause -> ${refusal}`);
      for (const got of [verdict(followed), verdict(followed, dirty), hook(followed)]) if (got !== undefined) wrong.push(`followed, refused: ${followed} -> ${got}`);
    }
    // Cut review 9: a word with an unquoted `$` where perl reads switches may split into them; quoted, or after --, it runs.
    for (const [line, says, followed] of [
      ["perl -ne 'print' src/$f", 'Put it in double quotes ("src/$f") or put -- before it.', ["perl -ne 'print' \"src/$f\"", "perl -ne 'print' -- src/$f"]],
      ["perl t/$name.t", 'Put it in double quotes ("t/$name.t").', ['perl "t/$name.t"']],
      ["perl -ne 'print' ~/notes/$f.txt", 'Put it in double quotes (~/"notes/$f.txt")', ["perl -ne 'print' ~/\"notes/$f.txt\""]],
      // Cut review 10, NITs 5 and 6: quotes would turn a glob off or expand a quoted `$`; only -- is offered.
      ["perl -ne 'print if /TODO/' src/*/$f.ts", "Orchid can't tell which words bash makes of it, so Orchid reads perl as editing every later word in place. Put -- before it.", ["perl -ne 'print if /TODO/' -- src/*/$f.ts"]],
      ["perl -ne 'print' '$x'/$f", "switches, so Orchid reads perl as editing every later word in place. Put -- before it.", ["perl -ne 'print' -- '$x'/$f"]],
      // Cut review 11, SHOULD 2 and NIT 5: the `~` arm too; quotes would turn the glob or brace off.
      ["perl -ne 'print' ~/logs/$d/*.log a.ts", "it also has a `$`, and Orchid can't tell which words bash makes of it, so Orchid reads perl as editing every later word in place. Put -- before it.", ["perl -ne 'print' -- ~/logs/$d/*.log a.ts"]],
      ["perl -ne 'print' src/{a,b}/$f", "Orchid can't tell which words bash makes of it, so Orchid reads perl as editing every later word in place. Put -- before it.", ["perl -ne 'print' -- src/{a,b}/$f"]],
      // A script word quotes can't keep as written has no fixed form (listed in the PR): never advised in quotes it already has.
      ['perl ~/bin/"$@" a.ts', "it also has a `$`, and Orchid can't tell which words bash makes of it, so Orchid reads perl as editing every later word in place. Write perl's switches and script out plainly.", []],
    ] as const) {
      if (!hook(line)?.includes(says)) wrong.push(`${line}: no split cause -> ${hook(line)}`);
      for (const f of followed) if (hook(f) !== undefined) wrong.push(`followed, refused: ${f} -> ${hook(f)}`);
    }
    for (const [line, says, followed] of [
      [`perl -pe 's/a/b/' src/$f > "$TMPDIR/o.txt"`, 'put it in double quotes ("src/$f") or put -- before it', [`perl -pe 's/a/b/' "src/$f" > "$TMPDIR/o.txt"`, `perl -pe 's/a/b/' -- src/$f > "$TMPDIR/o.txt"`]],
      [`perl -pe 's/a/b/' "$f" > "$TMPDIR/o.txt"`, "may start with `-`, which perl reads as a switch), so Orchid can't trust `$TMPDIR` on this line: put -- before it", [`perl -pe 's/a/b/' -- "$f" > "$TMPDIR/o.txt"`]],
    ] as const) {
      if (!verdict(line)?.includes(says)) wrong.push(`${line}: no perl instruction -> ${verdict(line)}`);
      for (const f of followed) for (const got of [verdict(f), verdict(f, dirty)]) if (got !== undefined) wrong.push(`followed, refused: ${f} -> ${got}`);
    }
    // Cut review 10, MUST 1: a perl word with no literal head beside a "$TMPDIR/…" redirect; -- before a file word, ./ at a script's start.
    for (const [line, says, followed] of [
      [`perl -ne 'print if /TODO/' *.ts > "$TMPDIR/todo.txt"`, "put -- before it", [`perl -ne 'print if /TODO/' -- *.ts > "$TMPDIR/todo.txt"`]],
      [`find . -name '*.ts' | xargs perl -ne 'print if /TODO/' > "$TMPDIR/todo.txt"`, "`perl -ne print if /TODO/` may edit every later word in place (the files xargs adds are known only when the line runs, and may be or hide one of perl's switches), so Orchid can't trust `$TMPDIR` on this line: put -- at the end of perl's words", [`find . -name '*.ts' | xargs perl -ne 'print if /TODO/' -- > "$TMPDIR/todo.txt"`]],
      [`perl -pe 's/a/b/' $f > "$TMPDIR/o.txt"`, "put -- before it", [`perl -pe 's/a/b/' -- $f > "$TMPDIR/o.txt"`]],
      [`perl -lne 'print' "$@" > "$TMPDIR/o.txt"`, "put -- before it", [`perl -lne 'print' -- "$@" > "$TMPDIR/o.txt"`]],
      [`for t in t/*.t; do perl -Ilib "$t"; done > "$TMPDIR/t.log"`, 'put ./ at its start ("./$t")', [`for t in t/*.t; do perl -Ilib "./$t"; done > "$TMPDIR/t.log"`]],
      [`perl $SCRIPT a.ts > "$TMPDIR/o.txt"`, 'put ./ at its start ("./$SCRIPT")', [`perl "./$SCRIPT" a.ts > "$TMPDIR/o.txt"`]],
      [`perl *.pl a.ts > "$TMPDIR/o.txt"`, "put ./ at its start (./*.pl)", [`perl ./*.pl a.ts > "$TMPDIR/o.txt"`]],
      // Cut review 11, MUST 1: the same beside a tee into "$TMPDIR/…" (the perl word is the cause, not the tee).
      [`perl -ne 'print if /TODO/' *.ts | tee "$TMPDIR/todo.txt"`, "put -- before it", [`perl -ne 'print if /TODO/' -- *.ts | tee "$TMPDIR/todo.txt"`]],
      [`find . -name '*.ts' | xargs perl -ne 'print if /TODO/' | tee "$TMPDIR/todo.txt"`, "`perl -ne print if /TODO/` may edit every later word in place (the files xargs adds are known only when the line runs, and may be or hide one of perl's switches), so Orchid can't trust `$TMPDIR` on this line: put -- at the end of perl's words", [`find . -name '*.ts' | xargs perl -ne 'print if /TODO/' -- | tee "$TMPDIR/todo.txt"`]],
      [`perl -ne 'print' $f | tee "$TMPDIR/tee.txt"`, "put -- before it", [`perl -ne 'print' -- $f | tee "$TMPDIR/tee.txt"`]],
      [`perl -ne 'print' src/$f | tee "$TMPDIR/tee.txt"`, 'put it in double quotes ("src/$f") or put -- before it', [`perl -ne 'print' "src/$f" | tee "$TMPDIR/tee.txt"`, `perl -ne 'print' -- src/$f | tee "$TMPDIR/tee.txt"`]],
      [`perl -pe 's/a/b/' $f | sort | tee "$TMPDIR/s.txt" > /dev/null`, "put -- before it", [`perl -pe 's/a/b/' -- $f | sort | tee "$TMPDIR/s.txt" > /dev/null`]],
      // Cut review 11, NIT 5: quotes would turn the brace off; only -- is offered.
      [`perl -ne 'print' src/{a,b}/$f > "$TMPDIR/o.txt"`, "Orchid can't tell which words bash makes of it), so Orchid can't trust `$TMPDIR` on this line: put -- before it.", [`perl -ne 'print' -- src/{a,b}/$f > "$TMPDIR/o.txt"`]],
    ] as const) {
      for (const state of [clean, dirty]) if (!verdict(line, state)?.includes(says) || verdict(line, state)?.includes("tee -a")) wrong.push(`${line}: no working perl instruction -> ${verdict(line, state)}`);
      for (const f of followed) for (const got of [verdict(f), verdict(f, dirty)]) if (got !== undefined) wrong.push(`followed, refused: ${f} -> ${got}`);
    }
    // Cut review 11, NIT 4: a `$` Orchid can't tell is unquoted (a glob kept the word from being one) isn't called unquoted, nor advised in quotes.
    for (const line of [`perl "./$d"/*.pl > "$TMPDIR/o.txt"`, `perl "./$@" > "$TMPDIR/o.txt"`])
      for (const state of [clean, dirty]) if (!verdict(line, state)?.includes("has a `$` where perl still reads switches, and Orchid can't tell which words bash makes of it), so Orchid can't trust `$TMPDIR` on this line: write perl's switches and script out plainly.")) wrong.push(`${line}: -> ${verdict(line, state)}`);
    // SHOULD 2: a `~` word that also splits names both causes; written out with the rest quoted, it runs (cut review 11, SHOULD 3: the home folder shown).
    {
      const line = "perl ~/bin/$tool.pl a.ts";
      if (!hook(line)?.includes("it also has an unquoted `$`, and bash may split it into switches") || !hook(line)?.includes(`Write the path out in place of \`~\`, with the rest in double quotes (${quote(homedir())}/"bin/$tool.pl").`)) wrong.push(`${line}: not both causes -> ${hook(line)}`);
      const f = `perl ${quote(homedir())}/"bin/$tool.pl" a.ts`;
      for (const got of [hook(f), verdict(f), verdict(f, dirty)]) if (got !== undefined) wrong.push(`followed, refused: ${f} -> ${got}`);
    }
    // SHOULD 3: with an explicit -i the write's own refusal follows the cause, so the instruction never promises a run.
    for (const line of ["perl -i -pe 's/a/b/' src/$f", "perl -pi -e1 src/$f"]) if (!hook(line)?.includes("Judged that way: `perl` writes src/$f: `src/$f` holds a variable")) wrong.push(`${line}: no own text after the cause -> ${hook(line)}`);
    for (const state of [clean, dirty]) if (!verdict("perl -i -e1 src/$f ROOT/.git/hooks/pre-commit", state)?.includes("Judged that way: `perl` writes")) wrong.push(`perl -i -e1 src/$f .git: no own text -> ${verdict("perl -i -e1 src/$f ROOT/.git/hooks/pre-commit", state)}`);
    // A quoted `$` is named by the part of the name it is in.
    for (const [line, part] of [[`echo x > "$TMPDIR"/'$X'/a.ts`, "$X"], ["echo x > '$TMPDIR/a.ts'", "$TMPDIR"], ["echo x > 'sub/$n.txt'", "$n.txt"]] as const) {
      const refusal = verdict(line) ?? restricted(line) ?? "";
      if (!refusal.includes(`\`${part}\` is a plain name here`)) wrong.push(`quoted $ not named by its part: ${line} -> ${refusal}`);
      if (part !== "$TMPDIR" && refusal.includes(INSTRUCTIONS.quotedDollar.say)) wrong.push(`quotedDollar for a later part: ${line}`);
    }
    // A tee whose target has no cause to name keeps tee's own text, never rm's ("List the files").
    for (const state of [clean, dirty]) if (!verdict('tee "\\`" < x.py', state)?.includes("may write over a file")) wrong.push(`tee with no cause -> ${verdict('tee "\\`" < x.py', state)}`);
    // A cd into the temp folder is never joined to (#675): the joined line would write through its link.
    if ((verdict('cd "$TMPDIR/ol"; echo x > a.ts') ?? "").includes(INSTRUCTIONS.joinCd.say)) wrong.push("offers joinCd after a cd into $TMPDIR");
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps cut review 4's holes closed beside their counterparts", () => {
    const { root, place, verdict, restricted, hook } = setup();
    writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    symlinkSync(path.join(root, ".git", "hooks", "pre-commit"), path.join(place, "hk"));
    const wrong: string[] = [];
    // Hole 1: bash drops `\⏎` before tilde expansion, so `~\⏎/x` is home.
    for (const line of ["echo x > ~\\\n/.bashrc", "echo x >> ~\\\n/.bashrc", "echo x > ~\\\n\\\n/.zshrc"]) if (restricted(line) === undefined) wrong.push(`restricted allows: ${line}`);
    for (const line of ["rm -rf ~\\\n/.claude", "cp x.py ~\\\n/.zshrc"]) if (verdict(line) === undefined) wrong.push(`allowed: ${line}`);
    if (restricted('echo x > ~""/w.md') !== undefined) wrong.push('restricted refuses: echo x > ~""/w.md');
    // Holes 2 and 3: perl's switches are read as in place unless every word up to the script is literal and every letter known.
    for (const edit of ["perl -Vpi -e 1 hk", "perl -dpi -e 1 hk", "perl -dtpi -e 1 hk", "perl $X -i'sub/*' -e 1 hk", 'perl "$X" -i -e 1 hk', "perl $(echo -e1) -i hk", "perl -$X -i hk", "perl -e -i{,} hk", "perl -I -i{,} -e 1 hk"])
      if (verdict(edit) === undefined) wrong.push(`allowed: ${edit}`);
    for (const line of ["perl -V:version", "perl -d:Foo -e 1 x.py", "perl -lane 'print $F[0]' x.py", "perl -F, -ane 'print' x.py", "perl -0777 -ne 'print' x.py", "perl -Mstrict -e 1", "perl -pi.bak -e 's/a/b/' x.py"])
      if (verdict(line) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line)}`);
    // Cut review 5: a brace with an empty choice vanishes; a line may set HOME, PWD or OLDPWD before `~`; -F, -C
    // and -D take their word only up to whitespace. A double-quoted -e value is one word and stays the value.
    for (const edit of ["perl {,} -pi -e 1 ROOT/.git/hooks/pre-commit", "perl {,} -pi -e 1 hk", "perl -e1 {,} -pi'sub/*' hk; cp x.py sub/hk", "HOME=-pe1; perl ~ -i'sub/*' hk; cp x.py sub/hk", "HOME=; perl ~ -pi -e 1 hk", "export HOME=; perl ~ -pi -e 1 hk", "read HOME < x.py; perl ~ -i -e1 hk", "declare HOME=-pe1; perl ~ -i -e1 hk", "{ HOME=; }; perl ~ -pi -e 1 hk", "(( HOME=0 )); perl ~ -pi -e 1 hk",
      // Cut review 6, hole 1 (the owner's decision: a leading ~ counts only as an -e/-E/-I value or the last word), and hole 2 (`"${!a}"` may split).
      "case x in x) HOME=-pe1;; esac; perl ~ -i -e1 hk", "until perl ~ -i -e1 hk; do HOME=-pe1; done", "HOME=-pe1 x=$(perl ~ -i -e1 hk)", "HOME= bash -c 'perl ~ -pi -e1 hk'", "function f { perl ~ -pi -e1 hk; }; HOME=; f", "HOME=-pe1 eval 'perl ~ -i -e1 hk'", "HOME=; perl -I ~ x -pi hk", "shopt -s nullglob; perl -e ~*/x -I -pi hk", "perl -e ~?/x -I -pi hk", "perl -e ~[a]/x -I -pi hk", "perl -e ~+*/x -I -pi hk", "perl -e ~/lib* -I -pi hk", "perl ~/bin/tool.pl a.ts", "cd sub && perl ~/bin/t.pl ../a.ts",
      'set -- 1 -pi; a=@; perl -e "x${!a}" ROOT/.git/hooks/pre-commit -i', 'set -- lib -pi; a=@; perl -I "x${!a}" -e1 ROOT/.git/hooks/pre-commit -i', 'set -- 1 -pi; a=@; perl -e "x${!a}" orchid.config.json -i', 'set -- 1 -pi; a=@; perl -e "x${!a}" hk -i', "PWD=-pe1; perl ~+ -i -e1 hk", "OLDPWD=-pe1; perl ~- -i -e1 hk", "perl -F' -pi' -e1 -- -i hk", "perl -C' -pi' -e 1 hk", "perl -D' -pi' -e 1 hk", 'perl -F" -pisub/*" -e1 hk -i; cp x.py sub/hk', "perl -pe 1 $X -i hk"])
      for (const mode of [verdict, (l: string) => verdict(l, dirty)]) if (mode(edit) === undefined) wrong.push(`allowed: ${edit}`);
    for (const line of ["perl -ne 'print' ~/.bashrc", "perl -I ~/perl5/lib/perl5 x.py", "perl -I ~/lib -e 'print 1'", "perl -Ilib -I ~/lib x.py", "cd sub && perl -I ~/perl5/lib/perl5 ../x.py ../a.ts", 'perl -pe "s/a/$V/" a.ts > "$TMPDIR/o"', "perl -CS -ne 'print' x.py", "perl -pi.bak -e 's/a/b/' src/pkg/*.py", 'perl -pe "s/VERSION/$VERSION/" a.ts > "$TMPDIR/v.ts"', `perl -E "say '$GREETING'" > "$TMPDIR/g.txt"`, `perl -le "print '$USER'"`, 'perl -e "print qq{$HOME\\n}"', 'perl -ne "print if /$P/" a.ts'])
      for (const state of [clean, dirty]) if (verdict(line, state) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line, state)}`);
    // Cut reviews 7–8 in the unsandboxed hook: a glob in a value's tilde prefix, a brace in a quoted tilde prefix or a
    // last `~` word, and an unquoted expansion's split fields. The sandboxed checks refuse those that name a file Orchid
    // guards in the worktree or ROOT; a write that lands outside the worktree is the OS sandbox's to stop.
    const everywhere = ["shopt -s nullglob; perl -e ~*/x -I -pi hk", "perl -e ~?/x -I -pi hk", "perl -e ~[a]/x -I -pi hk", "perl -e ~+*/x -I -pi hk", "perl -e ~/lib* -I -pi hk", 'cp ~{"x.py",+/hk}', 'OLDPWD=ROOT; cp ~{"x.py",-/orchid.config.json}', "HOME=-pi OLDPWD=ROOT/.git/hooks; perl -Ilib -e1 ~{,-/pre-commit}", "HOME=-pi OLDPWD=ROOT; perl -Mstrict -e1 ~{,-/orchid.config.json}", "HOME=-pi; perl -Ilib -e1 {~,hk}", "PWD=-pi; perl -Ilib -e1 {~+,hk}", "HOME=-pi OLDPWD=ROOT/.git/hooks; perl -Ilib -e1 {~,~-/pre-commit}", "HOME=-pi OLDPWD=ROOT; perl -Mstrict -e1 {~,~-/orchid.config.json}", 'X=" -pi orchid.config.json"; shopt -s nullglob; perl -e1 zz*$X'];
    for (const edit of everywhere) for (const mode of [verdict, (l: string) => verdict(l, dirty)]) if (mode(edit) === undefined) wrong.push(`allowed: ${edit}`);
    for (const edit of [...everywhere, "HOME=-pi; perl -e1 ~{,+/hk}", "HOME=-pi; perl -mstrict -e1 ~{,+/a.ts}", "HOME=-pi; perl -Iinc -e1 ~{,+/a.ts}", 'X=" -pi hk"; shopt -s nullglob; perl -e1 zz*$X', 'X="q* -pi hk"; perl -e1 zz$X', "perl -e1 zz$X a.ts", 'set -- " -pi hk"; shopt -s nullglob; perl -e1 zz*$1', 'shopt -s nullglob; perl -e1 zz*$(printf " -pi hk")', 'X=" -pi hk"; shopt -s nullglob; perl -Ilib -e1 zz*$X'])
      if (hook(edit) === undefined) wrong.push(`hookU allows: ${edit}`);
    // Security review cut 10, A: a value with a brace holding a quoted space is two words, the second read as a file.
    for (const edit of ['HOME=-pi; perl -I ~/"$x"{"a b",c} -e1 hk', 'HOME=-pi; perl -e ~/"$x"{"a b",c} -e1 hk', 'x=-pi; perl -I "$x"{"a b",c} -e1 hk'])
      for (const mode of [hook, verdict, (l: string) => verdict(l, dirty)]) if (mode(edit) === undefined) wrong.push(`allowed: ${edit}`);
    for (const line of [`perl -I "lib/$v" -e 'print 1'`, 'perl -I "lib/$v" x.py', `perl -e "print '$x'" a.ts`]) for (const mode of [hook, verdict, (l: string) => verdict(l, dirty)]) if (mode(line) !== undefined) wrong.push(`refused: ${line} -> ${mode(line)}`);
    for (const line of ['cp x.py ~"q"', "perl -e1 ~", "perl -e1 {a.ts,x.py}", 'HOME=-pi; perl -Ilib -e1 {"~",hk}', `perl -ne 'print' "src/$f"`, "perl -ne 'print' -- src/$f", `perl -ne 'print' ~/"$f"`, "perl -ne 'print' a.ts\\`"])
      if (hook(line) !== undefined) wrong.push(`hookU refuses: ${line} -> ${hook(line)}`);
    for (const line of ["perl -e1 ~", "perl -e1 {a.ts,x.py}", 'HOME=-pi; perl -Ilib -e1 {"~",hk}', "perl x.pl $f", 'perl -e1 "$X"']) for (const state of [clean, dirty]) if (verdict(line, state) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line, state)}`);
    // These keep main's verdict in the unsandboxed hook: refused only as a word that may become an option.
    for (const line of ["perl x.pl $f", 'perl -e1 "$X"']) if (!/may become an option of perl/.test(hook(line) ?? "")) wrong.push(`hookU: ${line} -> ${hook(line)}`);
    // The cause comes first; a write refused on every reading keeps its own text (cut review 8, SHOULD 1).
    for (const refusal of [hook("perl -i ~/x.pl hk"), verdict("perl -i ~/x.pl hk")]) if (!refusal?.includes("Write the path out.") || !refusal.includes("Agents do not edit .git")) wrong.push(`cause without the .git text: ${refusal}`);
    if (!verdict("perl -pi ~/x.pl ../out.txt")?.includes("`perl ... ../out.txt` writes outside your worktree")) wrong.push("cause without the outside-worktree name");
    // The `-I ~/…` lines run in the unsandboxed hook too (cut review 7, SHOULD 2); its redirect to "$TMPDIR/…" is the hook's own refusal, as on main.
    for (const line of ["perl -I ~/perl5/lib/perl5 x.py", "perl -I ~/lib -e 'print 1'", "perl -I ~/lib -e1 hk", "perl -Ilib -I ~/lib x.py", "cd sub && perl -I ~/perl5/lib/perl5 ../x.py ../a.ts", "perl -I ~+/lib x.py"]) if (hook(line) !== undefined) wrong.push(`hookU refuses: ${line} -> ${hook(line)}`);
    for (const state of [clean, dirty]) if (verdict('perl -I ~/lib t/basic.t > "$TMPDIR/t.txt"', state) !== undefined) wrong.push("refused: perl -I ~/lib t/basic.t > $TMPDIR/t.txt");
    // SHOULD 6: `:~` and `=~` past a `/` are letters, as bash reads them.
    for (const line of ["cp a.ts sub/a:~b", "echo x > sub/x=~y"]) if (verdict(line) !== undefined) wrong.push(`refused: ${line} -> ${verdict(line)}`);
    expect(wrong).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("costs about the same to refuse a long line as to judge it (cut review 3: no advice generation)", () => {
    const { verdict } = setup();
    const line = (name: (k: number) => string) => Array.from({ length: 150 }, (_, k) => `echo x > ${name(k)}`).join("; ");
    const time = (command: string) => {
      const t0 = performance.now();
      const v = verdict(command);
      return { v, ms: performance.now() - t0 };
    };
    time(line((k) => `"$TMPDIR/f${k}"`));
    const allowed = time(line((k) => `"$TMPDIR/f${k}"`));
    const refused = time(line((k) => `"$TMPDIR/$f${k}"`));
    expect(allowed.v).toBeUndefined();
    expect(refused.v).toMatch(/is known only when the line runs/);
    // Main judges such a line in about 20 ms per 60 redirects; the refusal adds only its text.
    expect(refused.ms).toBeLessThan(allowed.ms * 3 + 200);
  });

  it("lists every advice text outside advice.ts with the reason it isn't a write place to test", () => {
    // [file, the advice's words, why the property test above doesn't write it as a form]
    const outside: [string, string, string][] = [
      ["src/shell/glob.ts", "Put -- before ${word}.", "a word that may become an option: `--` or `./` answers exactly that check, and names no place to write"],
      ["src/shell/glob.ts", "Write ./${word} instead of ${word}", "the same, for a plain word"],
      ["src/authority/destructive.ts", "List the files, then name them: `rm a.log b.log`.", "a delete, not a write place; everyday-lines.test.ts runs the advised `rm a.log b.log`"],
      ["src/authority/destructive.ts", "Delete the folder instead: \\`rm -rf ${folder}\\`.", "a delete, not a write place"],
      ["src/authority/destructive.ts", "with the folder last, not with -t", "cp's own form, not a place; everyday-lines.test.ts runs the advised `cp a.ts out/`"],
      ["src/authority/git-line.ts", "run that in a separate command", "git-line's own rule for a line that runs git (#649)"],
      ["src/supervisor/permissions.ts", "`cd` works only on its own, as in `cd <dir> && <command>`.", "restricted mode's grammar for cd; its write advice is checked in restricted mode above"],
    ];
    for (const [file, words] of outside) expect(readFileSync(path.join(import.meta.dirname, "..", "..", file), "utf8"), `${file}: ${words}`).toContain(words);
  });
});
