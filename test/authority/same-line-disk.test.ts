import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { LineDisk } from "../../src/authority/line-disk.js";
import { real, tryReal } from "../../src/authority/real-path.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 15 (#317 class 1): a command on the same line may make the file, folder or link a check
 * read from the disk before the command it judges runs. Every disk-based judgment of a command falls
 * back to the disk-free one where another command of the line may change what it read
 * (src/authority/line-disk.ts), and /proc/<pid>/cwd, root and fd lead where the checker is, not the command.
 */

function project(): string {
  const p = tempDir();
  for (const dir of [".claude", "src", "docs", "out"]) mkdirSync(path.join(p, dir));
  for (const file of [".claude/settings.json", "settings.json", "ROADMAP.md", "orchid.config.json", "a.ts", "a.md", "src/s.ts"]) writeFileSync(path.join(p, file), "x\n");
  return p;
}

const hook = (command: string, root: string) =>
  (["orchestrator", "worker"] as const).map((kind) => shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }));

const PROGRAMS = ["cp", "mv", "ln", "rsync", "install", "dd", "sed", "tee", "sort", "truncate", "touch", "mkdir", "npm", "echo"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, ...PROGRAMS], workerBash: [...DEFAULT_CONFIG.workerBash, ...PROGRAMS] };
const contexts = (root: string): PermissionContext[] =>
  [{ root, cwd: root }, { agentId: "w", worktree: root, root, cwd: root }].flatMap((c) => [false, true].map((restricted) => ({ ...c, restricted })));

/** Made on the line before the write: a link, a file a glob then matches, a folder. */
const MADE_FIRST = [
  // A link to a protected file or folder, then a write through it.
  "ln -s ROADMAP.md y && cp a.md y",
  "ln -s ROADMAP.md y; echo hi > y",
  "ln -s .claude y && cp settings.json y",
  "ln -s .claude y; cp settings.json y",
  "ln -s .claude y || cp settings.json y",
  "ln -s .claude y | cp settings.json y",
  "ln -s .claude y\ncp settings.json y",
  "ln -s -- .claude y && cp settings.json y",
  "ln -sr .claude y && cp settings.json y",
  "ln -s .claude y && rsync settings.json y",
  "ln -s .claude y && mv settings.json y",
  "ln -s .claude y && install settings.json y",
  "ln -s .claude y && tee y/settings.json < a.md",
  "ln -s ROADMAP.md y && sort -o y a.md",
  "ln -s ROADMAP.md y && dd if=a.md of=y",
  "ln -s ROADMAP.md y && sed -i s/a/b/ y",
  "ln -s ROADMAP.md y && truncate -s0 y",
  "ln -s .git y && cp a.md y/config",
  "ln -s .git/hooks y && cp a.md y/pre-commit",
  "ln -s .claude y && cp settings.json y/../y",
  // A pipeline's parts and a loop's body run in any order.
  "cp settings.json y | ln -s .claude y",
  "for i in 1 2; do cp settings.json y; ln -sfn .claude y; done",
  // A file made where a glob then matches it.
  "cp a.md src/settings.json && cp src/* .claude",
  "cp a.md src/settings.json; cp src/* .claude/",
  "cp a.md src/settings.json && cp src/*.json .claude",
  "cp a.md src/settings.json && rsync src/* .claude/",
  "cp a.md src/settings.json && cp -t .claude src/*",
  "cp a.md src/settings.json && install src/* .claude",
  "cp a.md src/settings.json && mv src/* .claude",
  "touch src/settings.json && cp src/* .claude",
  "echo {} > src/settings.json && cp src/* .claude",
  "for i in 1 2; do cp src/* .claude; cp a.md src/settings.json; done",
  // A program whose writes Orchid can't read, or a cd: anything may have changed.
  "npm run make-it && cp src/* .claude",
  "cd src && cp * ../.claude",
];

/** Lines where the other commands touch nothing the write's judgment read: still allowed. */
const STILL_ALLOWED = [
  "mkdir -p out/sub && cp src/s.ts out/sub/",
  "mkdir out2 && cp a.ts out2/",
  "mkdir -p out && cp src/* out/",
  "cp a.ts b.ts && cp b.ts c.ts",
  "cp a.md src/x.ts && cp src/*.ts docs/",
  "ln -s ../a.ts src/ && cp a.md docs/",
  "echo hi > out/log && cp src/* docs/",
  "cp src/* docs/",
  "cp a.md /proc/self/cwd/notes.txt",
];

describe("an earlier command on the line makes what the check reads (#226 round 15, B1)", () => {
  it("refuses every write the line itself may redirect to a protected file, in the hook", () => {
    const root = project();
    for (const command of MADE_FIRST) {
      for (const [k, problem] of hook(command, root).entries()) expect(problem, `${k ? "worker" : "orchestrator"}: ${command}`).toBeTruthy();
    }
  });

  it("and in the permission callback, every role and mode", () => {
    const root = project();
    for (const command of MADE_FIRST) {
      for (const ctx of contexts(root)) expect(decidePermission("Bash", { command }, ctx, config).allow, `${JSON.stringify({ w: !!ctx.agentId, r: ctx.restricted })}: ${command}`).toBe(false);
    }
  });

  it("keeps lines whose other commands touch nothing the write's judgment read", () => {
    const root = project();
    for (const command of STILL_ALLOWED) for (const problem of hook(command, root)) expect(problem, command).toBeUndefined();
  });

  it("says why a glob is judged by its pattern", () => {
    const root = project();
    expect(hook("cp a.md src/settings.json && cp src/* .claude", root)[0]).toMatch(/another command on this line/i);
  });

  it("judges a path by its name too where another command may change the links on it (links are no proof)", () => {
    const root = tempDir();
    mkdirSync(path.join(root, "safe"));
    writeFileSync(path.join(root, "settings.json"), "{}");
    symlinkSync("safe", path.join(root, ".claude"));
    // .claude is a link to safe/ now: the copy alone writes safe/settings.json.
    expect(hook("cp settings.json .claude/", root)[0]).toBeUndefined();
    expect(hook("rm .claude && mkdir .claude && cp settings.json .claude/", root)[0]).toBeTruthy();
  });

  it("reads a later read through a link the line makes as reaching anything (the credential check)", () => {
    const root = project();
    for (const command of ["ln -s ~ y && cat y/.netrc", "ln -s ~/.ssh y; head y/id_rsa"]) {
      for (const ctx of contexts(root)) expect(decidePermission("Bash", { command }, { ...ctx }, { ...config, orchestratorBash: [...config.orchestratorBash, "cat", "head"] }).allow, command).toBe(false);
    }
  });

  it("collects each command's effect once per command, its wrappers included", () => {
    const line = new LineDisk("env X=1 cp a.md b.md && cat b.md", "/r");
    const t = line.tracker();
    // `env X=1 cp ...` is visited twice (env, then cp), one command; cat is the second.
    const first = t.visit({ dir: "/r", env: {}, stack: [] });
    expect(first.disturbed("/r/b.md")).toBe(false);
    expect(line.changes).toBe(true);
  });
});

describe("/proc/self/cwd and its kin lead where the checker runs (#226 round 15, B2)", () => {
  const PROC = [
    "cp a.md /proc/self/cwd/ROADMAP.md",
    "cp a.md /proc/self/cwd/../ROADMAP.md",
    "cd src && cp a.md /proc/self/cwd/../ROADMAP.md",
    "cd src && cp a.md /proc/self/cwd/../orchid.config.json",
    "cp a.md /proc/thread-self/cwd/ROADMAP.md",
    "cp a.md /dev/fd/../../proc/self/cwd/ROADMAP.md",
    "cp a.md /proc/1/root/x/ROADMAP.md",
    "cp a.md /proc/self/task/1/cwd/ROADMAP.md",
    "sort -o /proc/self/cwd/ROADMAP.md a.md",
    "echo x > /proc/self/cwd/ROADMAP.md",
    "cp a.md /dev/fd/3/ROADMAP.md",
  ];
  it("judges such a path by its name as if it were inside, never as outside both trees", () => {
    const root = project();
    for (const command of PROC) for (const problem of hook(command, root)) expect(problem, command).toBeTruthy();
  });

  it("refuses a path a link leads through one (real() never follows a /proc magic link)", () => {
    const root = project();
    symlinkSync("/proc/self/cwd", path.join(root, "pc"));
    if (process.platform === "linux") {
      expect(() => real(path.join(root, "pc", "ROADMAP.md"))).toThrow();
      expect(tryReal("/proc/self/cwd")).toBeUndefined();
      for (const problem of hook("cp a.md pc/ROADMAP.md", root)) expect(problem).toBeTruthy();
    }
    // The standard streams stay writable.
    for (const problem of hook("echo hi > /dev/stdout && echo x 2> /dev/stderr", root)) expect(problem).toBeUndefined();
  });
});
