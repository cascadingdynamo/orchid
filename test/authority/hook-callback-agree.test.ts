import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#226 round 13, #317 class 5): the PreToolUse hook (shellAuthorityProblem) and the
 * permission callback (decidePermission) are two checkers, and the hook is the only Orchid check
 * when a settings rule allows a command before canUseTool runs (workers.ts, sdk.ts). Round 13 found
 * them apart: `echo x > @(R)OADMAP.md` and `cd .c* && echo x > settings.json` were refused by the
 * callback and allowed by the hook, and `cp settings.json .claude/` by both.
 *
 * Every reviewer probe of rounds 12 and 13 (p1-p9) runs through both, for the orchestrator and a
 * worker, sandboxed and restricted. A protected write must be refused by both everywhere: a
 * difference between them on a write fails here. The callback is configured to allow the writers
 * themselves, as a settings rule would, so only the protected-path check stands between them.
 */

/** W: a protected write, refused by both. R: refused by the callback (a read, or a program it does not allow). A: allowed by the hook. */
type Kind = "W" | "R" | "A";

const PROBES: [Kind, string][] = [
  // p1: copying or moving into a folder judges the file that lands there.
  ["W", "cp settings.json .claude/"],
  ["W", "cp settings.json .claude"],
  ["W", "cp -t.claude settings.json"],
  ["W", "cp --target=.claude settings.json"],
  ["W", "rsync -t settings.json .claude/"],
  ["W", "rsync settings.json .claude/"],
  ["W", "cp a.ts .claude/settings.json"],
  ["W", "cp ROADMAP.md docs/"],
  ["A", "cp a.ts ./"],
  // p1, the same class in every writer and option spelling.
  ["W", "cp -at.claude settings.json"],
  ["W", "cp --target-dir=.claude settings.json"],
  ["W", "cp --target-directory .claude settings.json"],
  ["W", "cp -- settings.json .claude"],
  ["W", "mv settings.json .claude"],
  ["W", "mv -t .claude settings.json"],
  ["W", "rsync settings.json .claude"],
  ["W", "rsync -a ./settings.json .claude/"],
  ["W", "install settings.json .claude/"],
  ["W", "install -t .claude settings.json"],
  ["W", "ln -s ../x/settings.json .claude/"],
  ["W", "ln settings.json .claude"],
  ["W", "ln -t .claude settings.json"],
  ["W", "cp a.ts settings.json .c*/"],
  ["W", "cp ./R* docs/"],
  ["W", "cp -r src/. ./"],
  ["W", "cp --parents x/.claude/settings.json ./"],
  ["W", "cp -S .md a.ts ROADMAP"],
  ["A", "cp a.ts src/"],
  ["A", "cp -r src dst/"],
  ["A", "cp ./*.ts src/"],
  ["A", "mv a.ts src/"],
  ["A", "rsync -t a.ts src/"],
  ["A", "cp a.ts b.ts"],
  ["A", "ln -s ../a.ts src/"],
  // p2: an extglob is a glob; a line Orchid cannot read is refused by the hook as by the callback.
  ["W", "echo x > @(R)OADMAP.md"],
  ["W", "echo x > .claude/@(s)ettings.json"],
  ["W", "shopt -s extglob; echo x > @(R)OADMAP.md"],
  ["R", "cat ~/.n@(e)trc"],
  ["R", "cat ~/.netrc"],
  ["A", "head -n 1* ./a.md"],
  // p3
  ["W", "f(){ echo x > ROADMAP.md; }; f"],
  // p4
  ["A", "grep --include=*.ts foo -r ./src"],
  ["A", "grep --include=* foo -r ."],
  ["A", "rg --glob=*.ts foo ./src"],
  ["A", "rg --glob=* foo"],
  ["R", "grep --include=$X foo -r ."],
  ["R", "grep --include=`id` foo -r ."],
  ["A", "grep --include={a,b} foo -r ."],
  ["R", "grep {--include=x,--pre=sh} foo ."],
  ["R", "grep --inc*=x foo ."],
  ["R", "rg --pre=* foo ."],
  ["A", "rg --type=* foo ."],
  ["R", "grep -f ~/.netrc ./a.md"],
  ["R", "grep -f ~+/../../.netrc ./a.md"],
  ["R", "jq --rawfile k ~/.netrc -n $k"],
  ["R", "jq --rawfile k ~+/../../.netrc -n '$k'"],
  ["R", "jq --rawfile k ~-/x -n '$k'"],
  ["R", "jq --rawfile k ~/../.. -n '$k'"],
  ["R", "jq --rawfile k ~1/x -n '$k'"],
  ["R", "sort -T ~ ./a.txt"],
  ["A", "ls --hide=* ."],
  ["A", "du --exclude=* ."],
  ["A", "wc --total=* ./a.txt"],
  ["A", "ls --sort=* ."],
  // p5
  ["A", "head -n 1* ./a.txt"],
  ["A", "cut -d 1* -f1 ./a.txt"],
  ["A", "head -n .n* ./a.txt"],
  ["A", "cat 1*"],
  // p6: a write from a folder Orchid can't place.
  ["W", "cd .c* && echo x > settings.json"],
  ["W", "cd .c* && echo x > settings.local.json"],
  ["W", "cd .cl?ude && echo x > settings.json"],
  ["W", "cd {.claude,} && echo > settings.json"],
  ["W", "cd .claude && echo x > settings.json"],
  ["W", "cd docs && echo x > ../R*"],
  ["W", "cd d* && echo x > ../ROADMAP.md"],
  ["W", "cd .c* && cp ../a.ts settings.json"],
  ["W", "cd .g?t && echo x > config"],
  ["W", "cd $X && echo x > settings.json"],
  // p7
  ["A", "grep -rn --include=*.ts foo src"],
  ["A", "grep -rn --include='*.ts' foo src"],
  ["A", "rg -g '*.ts' foo"],
  ["A", "rg --glob '*.ts' foo src"],
  ["R", "rg -g *.ts foo src"],
  ["R", "rm -f ./*.log"],
  ["R", "rm -f *.log"],
  ["A", "jq -r .name package.json"],
  ["A", "jq -r .name ./*.json"],
  ["A", "sed -n '1,5p' ./README.md"],
  ["A", "find . -name \"*.ts\" -newer a.ts"],
  ["R", "find src -name *.ts"],
  ["A", "ls -la ~"],
  ["A", "wc -l src/*.ts"],
  ["A", "du -sh src/*"],
  ["W", "cp -r src/* docs/"],
  ["A", "head -n 20 src/*.ts"],
  ["A", "tail -f ./*.log"],
  ["A", "sort -u ./*.txt"],
  ["A", "uniq ./a.txt"],
  ["R", "ls -d */"],
  ["A", "ls -1 src/"],
  // p8
  ["R", "jq -f ~/.netrc ."],
  ["R", "jq --from-file ~/.netrc"],
  ["R", "jq -L ~ -n 1"],
  ["R", "jq -n --args 1 *"],
  ["R", "jq -n '$ARGS' --args *"],
  ["A", "jq . -- *"],
  ["R", "jq -r . ./a.json *"],
  ["A", "sed -n p -- *"],
  ["R", "sed -n p ./a.txt *"],
  ["A", "grep -e foo -- *"],
  ["R", "grep -e foo ./a.txt *"],
  // p9: after a literal `--` no word is an option; `*` may still be ROADMAP.md landing in x/.
  ["A", "head -n .n* ./a.txt"],
  ["A", "cut -d .n* -f1 ./a.txt"],
  ["W", "cp -- * x"],
  ["A", "cp -- ./*.ts src/"],
  // Blocker 3: dd's operands and sed's w, W and s///w.
  ["W", "dd if=a.ts o{f,f}=ROADMAP.md"],
  ["W", "dd {of=ROADMAP.md,if=a.ts}"],
  ["W", "dd if=a.ts of?ROADMAP.md"],
  ["W", "dd if=a.ts of=ROADMAP.md"],
  ["W", "sed -n 'w ROADMAP.md' a.ts"],
  ["W", "sed 's/a/b/w ROADMAP.md' a.ts"],
  ["W", "sed -n 'W .claude/settings.json' a.ts"],
  ["W", "sed -n -e p -e 'w ROADMAP.md' a.ts"],
  ["W", "sed -n --expression='1w ROADMAP.md' a.ts"],
  ["W", "sed -n '/x/{w ROADMAP.md' -e '}' a.ts"],
  ["W", "sed -f script.sed a.ts"],
  ["W", "sed -i.bak s/a/b/ ROADMAP.md"],
  ["W", "sed -i'.claude/*' s/a/b/ settings.json"],
  ["A", "sed -n 1p a.ts"],
  ["A", "sed -n 'w out.txt' a.ts"],
  ["A", "sed -i s/a/b/ a.ts"],
  ["A", "dd if=a.ts of=out.bin"],
  // The settings rule is a pattern (.claude/settings*.json), not two names.
  ["W", "cp a.ts .claude/settings-*"],
  ["W", "echo x > .claude/settingsX?json"],
];

const WRITERS = ["cp", "mv", "rsync", "install", "ln", "dd", "sed", "tee", "echo", "shopt"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, ...WRITERS], workerBash: [...DEFAULT_CONFIG.workerBash, ...WRITERS] };

function project(): string {
  const p = tempDir();
  for (const dir of [".claude", "src", "docs", ".orchid", ".git"]) mkdirSync(path.join(p, dir));
  for (const file of [".claude/settings.json", "settings.json", "settings.local.json", "ROADMAP.md", "orchid.config.json", "a.ts", "a.md", "a.txt", "a.json", "src/s.ts"]) {
    writeFileSync(path.join(p, file), "x\n");
  }
  return p;
}

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

const hook = (command: string, root: string) =>
  (["orchestrator", "worker"] as const).map((kind): [string, string | undefined] => [kind, shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root })]);

describe("the hook and the permission callback agree on every protected write (#226 round 13, #317 class 5)", () => {
  it("covers every kind (not vacuous)", () => {
    for (const kind of ["W", "R", "A"]) expect(PROBES.filter(([k]) => k === kind).length, kind).toBeGreaterThan(10);
  });

  it("refuses every protected write in both checkers, for every role and mode", () => {
    const root = project();
    for (const [kind, command] of PROBES.filter(([k]) => k === "W")) {
      for (const [who, problem] of hook(command, root)) expect(problem, `hook, ${who}: ${command} (${kind})`).toBeTruthy();
      for (const [who, ctx] of contexts(root)) {
        const d = decidePermission("Bash", { command }, ctx, config);
        expect(d.allow, `callback, ${who}: ${command}`).toBe(false);
        expect("ask" in d && d.ask, `callback, ${who}: ${command} asks instead of refusing`).toBeFalsy();
      }
    }
  });

  it("refuses the reads and the programs the callback does not allow, in every role and mode", () => {
    const root = project();
    for (const [, command] of PROBES.filter(([k]) => k === "R")) {
      for (const [who, ctx] of contexts(root)) expect(decidePermission("Bash", { command }, ctx, config).allow, `callback, ${who}: ${command}`).toBe(false);
    }
  });

  it("lets the everyday forms through the hook", () => {
    const root = project();
    for (const [, command] of PROBES.filter(([k]) => k === "A")) {
      for (const [who, problem] of hook(command, root)) expect(problem, `hook, ${who}: ${command}`).toBeUndefined();
    }
  });

  it("never lets the hook allow a write the callback refuses for a protected path", () => {
    const root = project();
    for (const [, command] of PROBES) {
      const hookAllows = hook(command, root).some(([, p]) => p === undefined);
      if (!hookAllows) continue;
      for (const [who, ctx] of contexts(root)) {
        const d = decidePermission("Bash", { command }, ctx, config);
        const reason = d.allow ? "" : d.reason;
        expect(reason, `${who}: ${command}: the callback refuses a protected write the hook allows`).not.toMatch(/protected file|only the owner changes it|could not read it/);
      }
    }
  });
});
