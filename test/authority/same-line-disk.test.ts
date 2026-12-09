import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { LineDisk } from "../../src/authority/line-disk.js";
import { processPath, real, tryReal } from "../../src/authority/real-path.js";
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
  for (const dir of [".claude", "src", "docs", "out", "dist", "bin"]) mkdirSync(path.join(p, dir));
  symlinkSync(".claude", path.join(p, "lc"));
  for (const file of [".claude/settings.json", "settings.json", "ROADMAP.md", "orchid.config.json", "a.ts", "a.md", "src/s.ts"]) writeFileSync(path.join(p, file), "x\n");
  return p;
}

const hook = (command: string, root: string) =>
  (["orchestrator", "worker"] as const).map((kind) => shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }));

const PROGRAMS = ["cp", "mv", "ln", "rsync", "install", "dd", "sed", "tee", "sort", "truncate", "touch", "mkdir", "npm", "echo", "make", "tar", "rm"];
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
  // Round 16, S-1: refused by round 15, and naming orchid.config.json for them.
  "mkdir -p x && mv a.md x/",
  "mkdir x; mv a.ts x",
  "npm run build && cp dist/* out/",
  "make && cp bin/* out/",
  "tar xzf x.tgz && cp x/* out/",
  "mkdir -p out && cp -R dist/. out/",
  "mv a.md b.md && cp b.md c.md",
  "touch q && mv q out/",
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

  it("says first, plainly, when the other commands on the line are the reason, and names them (round 16)", () => {
    const root = project();
    expect(hook("cp a.md src/settings.json && cp src/* .claude", root)[0]).toMatch(/^Another command on this line \(`cp a\.md src\/settings\.json`\) may change .* on a line of its own/);
    expect(hook("npm run make-it && cp src/* .claude", root)[0]).toMatch(/^Another command on this line \(`npm run make-it`\)/);
    // A refusal that holds without them is said as it is.
    expect(hook("npm run make-it && cp a.md ROADMAP.md", root)[0]).toMatch(/^`cp` writes ROADMAP\.md/);
  });

  it("protects ROADMAP.md and orchid.config.json by name only at the checkout's top (round 16)", () => {
    const root = project();
    for (const command of ["cp a.md docs/ROADMAP.md", "cp a.md out/orchid.config.json", "npm run x && cp src/* out/"]) for (const problem of hook(command, root)) expect(problem, command).toBeUndefined();
    for (const command of ["cp a.md ROADMAP.md", "cp a.md orchid.config.json", "cd docs && cp ../a.md ../ROADMAP.md"]) for (const problem of hook(command, root)) expect(problem, command).toBeTruthy();
  });

  it("judges a move into a folder the line makes as the file that lands there, unless it moves a folder (round 16)", () => {
    const root = project();
    for (const problem of hook("mkdir x && mv a.md x/", root)) expect(problem).toBeUndefined();
    // A folder moved whole may carry a settings file into a .claude it makes.
    mkdirSync(path.join(root, "y"));
    writeFileSync(path.join(root, "y", "settings.json"), "{}");
    for (const problem of hook("rm -rf .claude && mv y .claude", root)) expect(problem).toBeTruthy();
    for (const problem of hook("mkdir z && cp a.md y/x && mv y z/.claude", root)) expect(problem).toBeTruthy();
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

  it("reads a later read through a link the line makes where it leads, or as reaching anything (the credential check)", () => {
    const root = project();
    const reads = { ...config, orchestratorBash: [...config.orchestratorBash, "cat", "head"], workerBash: [...config.workerBash, "cat", "head"] };
    for (const command of ["ln -s ~ y && cat y/.netrc", "ln -s ~/.ssh y; head y/id_rsa", "ln -s $HOME y && cat y/.netrc", "ln -s src y && ln -s ~ src/z && cat y/z/.netrc", "ln -s src/* y && cat y/x"]) {
      for (const ctx of contexts(root)) expect(decidePermission("Bash", { command }, { ...ctx }, reads).allow, command).toBe(false);
    }
    // Round 16: a link ln makes with its target written out is read where it leads.
    for (const command of ["ln -s src d && ls d", "ln -s src d && cat d/s.ts"]) {
      for (const ctx of contexts(root)) if (!ctx.restricted) expect(decidePermission("Bash", { command }, { ...ctx }, reads).allow, command).toBe(true);
    }
  });

  it("collects each command's effect once per command, its wrappers included", () => {
    const line = new LineDisk("env X=1 cp a.md b.md && cat b.md", "/r");
    const t = line.tracker();
    // `env X=1 cp ...` is visited twice (env, then cp), one command; cat is the second.
    const first = t.visit({ dir: "/r", env: {}, stack: [] });
    expect(first.at("/r/b.md").disturbed).toBe(false);
    expect(line.changes).toBe(true);
  });
});

describe("a path through /proc or /dev/fd is refused outright, never judged by name (#226 rounds 15 and 16)", () => {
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
    // Round 16: whatever follows it, a link or a cd before it; and a name no rule protects.
    "cp a.md /proc/self/cwd/notes.txt",
    "cp a.md /proc/self/cwd/lc/settings.json",
    "cd .claude && cp ../a.md /proc/self/cwd/settings.json",
    "cd .claude && echo x > /proc/self/cwd/settings.json",
    "cp a.md /dev/stdin",
    "cp a.md /dev/fd/0",
    "cp a.md /proc/cpuinfo",
    "cp a.md /tmp/../proc/self/cwd/x",
  ];
  it("refuses a write through one with one reason, whatever follows it", () => {
    const root = project();
    for (const command of PROC) for (const problem of hook(command, root)) expect(problem, command).toMatch(/goes through \/proc or \/dev\/fd, which lead to wherever the process that opens them is, so Orchid can't tell which file it writes/);
  });

  it("says why a read through one is refused, not that it is a credential (round 16, F-2)", () => {
    const root = project();
    const reads = { ...config, orchestratorBash: [...config.orchestratorBash, "cat", "ls"], workerBash: [...config.workerBash, "cat", "ls"] };
    for (const command of ["cat /proc/self/cwd/ROADMAP.md", "ls /proc/self/cwd", "cat /dev/fd/3", "cat /proc/self/root/etc/hostname"]) {
      for (const ctx of contexts(root)) {
        const d = decidePermission("Bash", { command }, ctx, reads);
        expect(d.allow, command).toBe(false);
        expect(d.allow ? "" : d.reason, command).toMatch(/goes through \/proc or \/dev\/fd/);
      }
    }
    for (const command of ["cat /proc/cpuinfo", "cat /dev/stdin"]) for (const ctx of contexts(root)) if (!ctx.restricted) expect(decidePermission("Bash", { command }, ctx, reads).allow, command).toBe(true);
  });

  it("knows the forms by text, as written and with . and .. folded", () => {
    for (const p of ["/proc/self/cwd/x", "/proc/1/root", "/proc/self/task/1/cwd/x", "/proc/thread-self/x", "/dev/fd/3", "/dev/fd/../../proc/self/cwd/x", "/tmp/../proc/self/fd/1", "/proc//self/./cwd"]) {
      expect(processPath(p, "read"), p).toBe(true);
      expect(processPath(p, "write"), p).toBe(true);
    }
    for (const p of ["/dev/stdin", "/dev/fd/0", "/proc/cpuinfo", "/proc/self/status"]) expect(processPath(p, "write"), p).toBe(true);
    for (const p of ["/dev/stdin", "/dev/fd/0", "/dev/stdout", "/proc/cpuinfo", "/tmp/proc/self/cwd", "proc/self/cwd"]) expect(processPath(p, "read"), p).toBe(false);
    for (const p of ["/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2", "/dev/null", "/tmp/proc/self/cwd"]) expect(processPath(p, "write"), p).toBe(false);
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
