import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { destructiveCommand, shellAuthorityProblem } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { globEscape } from "../../src/shell/glob.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { hasArgCheck, READ_ONLY_NAMES, readOnlyProblem, SCRIPT_OPERAND, valuedOptions } from "../../src/supervisor/readonly.js";
import { shellWords, tempDir } from "../helpers.js";

/**
 * #226 round 12 (#317 class 1): a glob may become a read-only program's script, program or an
 * option's value. In a folder holding files `1` and `1eid`, `sed -l 1* p ./a.md` is
 * `sed -l 1 1eid p ./a.md`, whose script `1eid` runs `id`; `jq -n i*` with a file named as a jq
 * program that imports ~/.docker/config.json prints it. The checks read each word's glob source, and
 * a word bash may rewrite is refused where an option, a value or the script stands; it may only be a
 * trailing file operand. The same class on the write side: `cp a.ts R*` wrote ROADMAP.md.
 */

const posix = process.platform !== "win32";
const ro = (command: string) => readOnlyProblem(...shellWords(command));
/** The words as an agent's quoted command hands them over: each word literal, except `glob`. */
const literalExcept = (words: string[], glob: string) => readOnlyProblem(words, words.map((w) => (w === glob ? w : globEscape(w))));

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

describe("a glob in a read-only program's option, value or script position is refused (#226 round 12)", () => {
  const checked = READ_ONLY_NAMES.filter(hasArgCheck);

  it("knows the programs it guards (not vacuous)", () => {
    expect(checked).toEqual(expect.arrayContaining(["sed", "jq", "grep", "rg", "sort", "uniq", "find", "ls", "du", "wc", "printf"]));
    for (const name of checked) expect(valuedOptions(name).length, name).toBeGreaterThan(0);
  });

  it("refuses `<each valued option> 1*` for every program with a check", () => {
    for (const name of checked) {
      for (const option of valuedOptions(name)) {
        const forms: string[][] =
          name === "find"
            ? [[".", option, "1*"]]
            : name === "jq"
              ? // --arg and the like take two words: the glob in each place.
                [0, 1].slice(0, option === "--indent" ? 1 : 2).map((at) => [option, ...(option === "--indent" ? ["1*"] : at === 0 ? ["1*", "v"] : ["k", "1*"]), "-n", "."])
              : [
                  [option, "1*", "x", "./a.md"],
                  // Attached to a short letter it is the value too (`-l1*`).
                  ...(option.startsWith("--") ? [] : [[`${option}1*`, "x", "./a.md"]]),
                ];
        for (const args of forms) expect(literalExcept([name, ...args], args.find((a) => a.includes("1*"))!), `${name} ${args.join(" ")}`).toBeTruthy();
      }
    }
  });

  it("refuses a glob where sed reads its script, jq its program, and grep or rg a pattern", () => {
    for (const name of checked.filter((n) => SCRIPT_OPERAND.has(n))) {
      const args = name === "jq" ? ["-n", "i*"] : ["1*", "./a.md"];
      expect(literalExcept([name, ...args], args.find((a) => a.includes("*"))!), `${name} ${args.join(" ")}`).toBeTruthy();
    }
    // Also `./*` as jq's program: `./"x" , env` is a program that prints the environment.
    for (const command of ["jq -c ./*", "jq -n ./i*", "jq -n im*", "jq --arg a i* -n 1", "jq -n --arg a i* 1", "jq -n -- i*", "sed -l 1* p ./a.md", "sed -n -l 1* p ./a.md", "sed --line-length 1* p ./a.md", "sed -n 1* ./a.md", "sed -e 1* ./a.md", "sort -k 1* ./a.md", "grep -e 1* ./a.md", "grep 1* ./a.md", "rg -e 1* ./a.md", "rg 1* ./a.md", "uniq ./*.txt", "find . -newer *", "find ? -print", "ls -I 1* .", "du -X 1* .", "printf -v *"]) {
      expect(ro(command), command).toBeTruthy();
    }
  });

  it("still allows a glob as a trailing file operand, a quoted pattern, and a value that may be any text", () => {
    for (const command of [
      "jq . ./*.json",
      "jq . -- ./*.json",
      "jq -r '.[] | .name' ./*.json",
      "sed -n 1p ./*.md",
      "sed -n 1p -- ./*.md",
      "sed -n -e 1p ./*.md",
      "grep -n foo ./*.ts",
      "grep -rn foo --include=*.ts .",
      "grep -n foo -- ./*.ts",
      "rg foo ./*",
      "rg -g '*.ts' foo .",
      "rg --glob=*.ts foo .",
      "ls ./*.md",
      "ls -la src/*",
      "wc -l ./*",
      "du -sh ./*",
      "sort ./*.txt",
      "find src* -name '*.ts'",
      "find . -name '*.ts' -type f",
      "jq -n --rawfile k ~/x '$k'",
      "sed -n '1,80p' ./a.md",
    ]) expect(ro(command), command).toBeUndefined();
  });

  it.skipIf(!posix)("refuses the review's probes in every role and mode, with files that make the globs bite", () => {
    const place = tempDir();
    for (const name of ["1", "1eid", "a.md", "a.json", 'import "config" as $c {search: "~\\u002f.docker"}; $c', '"x" , env']) writeFileSync(path.join(place, name), "{}\n");
    const config: OrchidConfig = { ...DEFAULT_CONFIG };
    for (const command of ["sed -l 1* p ./a.md", "sed -n -l 1* p ./a.md", "sed --line-length 1* p ./a.md", "jq -n i*", "jq -c ./*", "jq --arg a i* -n 1", "jq -n --arg a i* 1", "sort -k 1* ./a.md", "grep -e 1* ./a.md"]) {
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, config).allow, `${who}: ${command}`).toBe(false);
    }
    for (const command of ["jq . ./*.json", "sed -n 1p ./*.md"]) {
      for (const [who, ctx] of contexts(place)) if (!ctx.restricted) expect(decidePermission("Bash", { command }, ctx, config), `${who}: ${command}`).toEqual({ allow: true });
    }
  });

  it("names the option or the script in the refusal, and says to put file names after --", () => {
    // The value refusal names the option (#226 round 13).
    expect(ro("sed -l 1* p ./a.md")).toMatch(/`1\*` is the value of sed's -l option/);
    expect(ro("rg -g *.ts foo src")).toMatch(/`\*\.ts` is the value of rg's -g option/);
    expect(ro("grep --file 1* ./a.md")).toBeTruthy();
    expect(ro("jq --arg k 1* -n 1")).toMatch(/is the value of jq's --arg option/);
    expect(ro("jq -n i*")).toMatch(/`i\*` is where jq reads its program/);
    expect(ro("grep -n foo *.ts")).toMatch(/may become an option.*after --/);
  });
});

describe("a write through a glob is judged as every protected name it may be (#226 round 12)", () => {
  function place(): string {
    const p = tempDir();
    for (const name of ["ROADMAP.md", "a.ts", "orchid.config.json"]) writeFileSync(path.join(p, name), "x\n");
    return p;
  }
  const judge = (command: string, root: string) =>
    (["orchestrator", "worker"] as const).map((kind) => shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }));

  it("refuses what the literal name is refused for, on the hook path", () => {
    const root = place();
    expect(judge("cp a.ts ROADMAP.md", root).every(Boolean)).toBe(true);
    for (const command of ["sed -i s/r/X/ R*", "cp a.ts R*", "cp a.ts ROADMAP.m?", "rm R*", "mv a.ts {R,x}OADMAP.md", "echo x > R*", "cp a.ts .c*/settings.json", "cp a.ts *", "tee o*.json", "dd if=a.ts of=R*", "cp a.ts ./[R]*", "cp a.ts $X", "cp a.ts .*/ROADMAP.md"]) {
      for (const problem of judge(command, root)) expect(problem, command).toBeTruthy();
    }
  });

  it("refuses a word that may become one of a writer's options, and names ./ and --", () => {
    const root = place();
    for (const command of ["rm *.ts", "cp a.ts ?t x", "env ?u ORCHID_ROLE true", "set ?a"]) for (const problem of judge(command, root)) expect(problem, command).toBeTruthy();
    expect(judge("rm *.ts", root)[0]).toMatch(/Write \.\/\*\.ts instead.*after --/);
    // Each program's own letter (#226 round 13).
    expect(judge("rm *.ts", root)[0]).toMatch(/a file named -r or -f there/);
    expect(judge("sed -n p *.ts", root)[0]).toMatch(/a file named -i there/);
    expect(judge("tee *.log", root)[0]).toMatch(/a file named -a there/);
    expect(judge("cp *.ts x/", root)[0]).toMatch(/a file named -t or -u there/);
  });

  it("reads no word after a literal `--` as an option, as sed's, cp's and grep's checks agree (#226 round 13)", () => {
    const root = place();
    for (const command of ["sed -n p -- *.ts", "cp -- ./a.ts *.ts src/", "rm -- *.ts", "grep -e foo -- *"]) {
      for (const problem of judge(command, root)) expect(problem ?? "", command).not.toMatch(/may become an option/);
    }
    expect(ro("grep -e foo -- *")).toBeUndefined();
    expect(ro("sed -n p -- *")).toBeUndefined();
  });

  it("allows a glob that cannot name a protected file", () => {
    const root = place();
    for (const command of ["rm ./*.ts", "rm src/*.ts", "cp a.ts docs/", "cp ./*.ts docs/", "sed -i s/a/b/ ./*.ts"]) {
      for (const problem of judge(command, root)) expect(problem, command).toBeUndefined();
    }
  });

  it("refuses `cp a.ts R*` and `cp a.ts ROADMAP.m?` through decidePermission in sandboxed mode", () => {
    const root = place();
    const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: ["cp"], workerBash: ["cp"] };
    for (const command of ["cp a.ts R*", "cp a.ts ROADMAP.m?"]) {
      for (const [who, ctx] of contexts(root)) expect(decidePermission("Bash", { command }, ctx, config).allow, `${who}: ${command}`).toBe(false);
    }
  });

  it("asks about a deleter whose word may become an option (`find . ?delete`)", () => {
    const root = place();
    const state = { changed: [], tracked: () => [], commits: () => [], headPushed: () => true, hasStash: () => false };
    for (const command of ["find . ?delete", "rm ?f a.ts", "rsync -a ./ x/ ?-delete"]) {
      expect(destructiveCommand(command, { root, worktree: root, cwd: root, base: "main", state }), command).toMatchObject({ class: "ask" });
    }
  });
});

describe("~+ and ~- are the shell's current and previous folders (#226 round 12)", () => {
  it("refuses them with that reason, not as an unknown home folder", () => {
    const place = tempDir();
    for (const command of ["cat ~+/a.md", "cat ~-", "cat ~-/a.md"]) {
      for (const [who, ctx] of contexts(place)) {
        const d = decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG);
        expect(d.allow, `${who}: ${command}`).toBe(false);
        expect((d as { reason: string }).reason, `${who}: ${command}`).toMatch(/the folder the shell is in now or the one it was in before/);
      }
    }
  });
});
