import { mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../helpers.js";

/**
 * #442: one decision reads each path from the disk once (real-path.ts oneLook). On Windows CI the
 * hook-vs-callback file ran 10–20 minutes because one callback decision made about 1,300 file-system
 * reads for about 95 distinct paths: every protected place, word and spelling walked the same folders
 * again, and each read is slow there. The look lives for one decision only, so a link or file changed
 * between two decisions is always seen.
 *
 * Every lstat, readlink and realpath.native the decision makes is recorded here (node:fs wrapped), and
 * every git a project's places start (execGit wrapped).
 */
const reads = vi.hoisted(() => ({ on: false, fs: [] as string[], git: [] as string[] }));

vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const note = (what: string, p: unknown) => {
    if (reads.on) reads.fs.push(`${what} ${String(p)}`);
  };
  const lstatSync = ((p: string, ...rest: unknown[]) => {
    note("lstat", p);
    return (actual.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.lstatSync;
  const readlinkSync = ((p: string, ...rest: unknown[]) => {
    note("readlink", p);
    return (actual.readlinkSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.readlinkSync;
  const native = ((p: string, ...rest: unknown[]) => {
    note("realpath.native", p);
    return (actual.realpathSync.native as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof actual.realpathSync.native;
  const realpathSync = Object.assign((...a: Parameters<typeof actual.realpathSync>) => actual.realpathSync(...a), { native }) as typeof actual.realpathSync;
  const mocked = { ...actual, lstatSync, readlinkSync, realpathSync };
  return { ...mocked, default: mocked };
});

vi.mock("../../src/git/daemon-git.js", async (load) => {
  const actual = await load<typeof import("../../src/git/daemon-git.js")>();
  const execGit = ((args: string[], options: Parameters<typeof actual.execGit>[1]) => {
    if (reads.on) reads.git.push(args.filter((a) => !a.startsWith("-") && !path.isAbsolute(a)).join(" "));
    return actual.execGit(args, options);
  }) as typeof actual.execGit;
  return { ...actual, execGit };
});

// Fresh modules, so every one the decisions use reads through the wrapped node:fs (test/setup-env.ts loads some first).
vi.resetModules();
const { shellAuthorityProblem } = await import("../../src/authority/index.js");
const { decidePermission } = await import("../../src/supervisor/permissions.js");
const { oneLook, real } = await import("../../src/authority/real-path.js");
const { DEFAULT_CONFIG } = await import("../../src/config.js");

const PROGRAMS = ["cp", "mv", "ln", "rsync", "find", "cat", "head", "grep", "tee", "echo", "ls", "tar"];
const config = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, ...PROGRAMS], workerBash: [...DEFAULT_CONFIG.workerBash, ...PROGRAMS] };

/** A project like hook-callback-agree's: links to .claude and ROADMAP.md, a folder that is a link, relative and absolute. */
function project(): string {
  const p = tempDir();
  for (const d of [".claude", "src", "docs", ".git", "out/a/b", "kit", "sub/deeper"]) mkdirSync(path.join(p, d), { recursive: true });
  for (const f of [".claude/settings.json", ".git/config", "ROADMAP.md", "a.md", "a.ts", "src/s.ts"]) writeFileSync(path.join(p, f), `${f}\n`);
  symlinkSync(".claude", path.join(p, "lc"));
  symlinkSync("r", path.join(p, "rr"));
  symlinkSync("../.claude", path.join(p, "kit", "cl"));
  symlinkSync("sub/deeper", path.join(p, "o"));
  symlinkSync(path.join(p, "sub", "deeper"), path.join(p, "oa"));
  symlinkSync("../../.claude", path.join(p, "out", "a", "b", "rc"));
  return p;
}

/** Lines that walk many paths: protected writes through links, credential reads, runners, globs. */
const LINES = [
  "cp settings.json .claude/",
  "cp a.ts src/",
  "echo x > ROADMAP.md",
  "cat ~/.netrc",
  "grep -r foo src",
  "cp ./*.ts src/",
  "cd .c* && echo x > settings.json",
  "ln -s .claude r && cp a.md rr/settings.json",
  "ln -s ../../.claude o/k && cp a.md o/k/settings.json",
  "ln -s ../../.claude oa/k; echo x > oa/k/settings.json",
  "find . -maxdepth 0 -exec ln -s .claude r \\; ; cp a.md r/settings.json",
  "cp -P out/a/b/rc sub/deeper/h && cp a.md sub/deeper/h/settings.json",
  "find out -exec cat {} +",
  "rsync -a kit/ r/ && cat rr/cl/../../.netrc",
  // Writes outside the checkout: judged against the project's places (places.ts projectPlaces, a git listing).
  "cp a.md ../out.md && echo x > ../log.txt",
  "tee ../a.txt ../b.txt < a.md",
];

type Role = "orchestrator" | "worker";
const contexts = (p: string) =>
  (["orchestrator", "worker"] as Role[]).flatMap((role) => [false, true].map((restricted) => ({ role, ctx: { ...(role === "worker" ? { agentId: "w", worktree: p } : {}), root: p, cwd: p, restricted } })));
const hook = (command: string, p: string, kind: Role) => shellAuthorityProblem(command, { kind, root: p, worktree: kind === "worker" ? p : undefined, cwd: p });
const refuses = (d: ReturnType<typeof decidePermission>) => !d.allow && !("ask" in d && d.ask);

/** What one decision reads: its file-system reads and its git starts. */
function recorded(decide: () => unknown): { fs: string[]; git: string[] } {
  reads.fs = [];
  reads.git = [];
  reads.on = true;
  try {
    decide();
  } finally {
    reads.on = false;
  }
  return { fs: reads.fs, git: reads.git };
}

describe("one decision reads each path once (#442)", () => {
  /**
   * THE guard: a decision's reads of links and names (lstat, readlink, realpath.native) are at most
   * twice the distinct ones it reads, and it lists a project's places with git at most once. Before
   * #442 a callback decision here read the same paths 10–15 times over (about 1,300 reads for 95
   * paths); real-path.ts's own reads now come once each, and what is left over are a few readers
   * outside it (a record file's check, the glob reader). A relative bound, never a time.
   */
  it("reads each path at most about once in a decision, in the callback and the hook, for every role and mode", () => {
    const p = project();
    const over: string[] = [];
    let total = 0;
    let distinct = 0;
    let listed = false;
    for (const command of LINES) {
      const runs: [string, () => unknown][] = [
        ...contexts(p).map(({ role, ctx }): [string, () => unknown] => [`callback ${role}${ctx.restricted ? " (restricted)" : ""}`, () => decidePermission("Bash", { command }, ctx, config)]),
        ...(["orchestrator", "worker"] as Role[]).map((role): [string, () => unknown] => [`hook ${role}`, () => hook(command, p, role)]),
      ];
      for (const [who, decide] of runs) {
        const { fs, git } = recorded(decide);
        const unique = new Set(fs).size;
        total += fs.length;
        distinct += unique;
        if (fs.length > 2 * unique) over.push(`${who}: ${command}: ${fs.length} reads of ${unique} paths`);
        const listings = git.filter((g) => g.startsWith("worktree list")).length;
        if (listings > 0) listed = true;
        if (listings > 1) over.push(`${who}: ${command}: ${listings} git worktree lists`);
      }
    }
    expect(over).toEqual([]);
    // Not vacuous: the decisions do read the disk.
    expect(distinct).toBeGreaterThan(LINES.length * 6 * 5);
    expect(total).toBeGreaterThanOrEqual(distinct);
    expect(listed, "some decision lists the project's places").toBe(true);
  });

  it("sees a link changed between two decisions, both ways, in the callback and the hook", () => {
    const p = project();
    const x = path.join(p, "x");
    const command = "cp a.md x/settings.json";
    symlinkSync("docs", x);
    for (const role of ["orchestrator", "worker"] as Role[]) expect(hook(command, p, role), role).toBeUndefined();
    unlinkSync(x);
    symlinkSync(".claude", x);
    for (const role of ["orchestrator", "worker"] as Role[]) expect(hook(command, p, role), role).toBeTruthy();
    for (const { role, ctx } of contexts(p)) expect(refuses(decidePermission("Bash", { command }, ctx, config)), `${role} ${ctx.restricted}`).toBe(true);
    unlinkSync(x);
    symlinkSync("docs", x);
    for (const role of ["orchestrator", "worker"] as Role[]) expect(hook(command, p, role), role).toBeUndefined();
  });

  it("sees a folder made between two decisions, and one removed", () => {
    const p = project();
    const command = "cp a.md y/settings.json";
    // y is not there: the write is to y/settings.json as written, no protected file.
    for (const role of ["orchestrator", "worker"] as Role[]) expect(hook(command, p, role), role).toBeUndefined();
    symlinkSync(".claude", path.join(p, "y"));
    for (const role of ["orchestrator", "worker"] as Role[]) expect(hook(command, p, role), role).toBeTruthy();
    rmSync(path.join(p, "y"));
    mkdirSync(path.join(p, "y"));
    for (const role of ["orchestrator", "worker"] as Role[]) expect(hook(command, p, role), role).toBeUndefined();
  });

  it("keeps the look for one decision only: dropped when it returns or throws, shared by a decision inside it", () => {
    const p = project();
    const x = path.join(p, "x");
    symlinkSync("docs", x);
    const swap = (to: string) => {
      unlinkSync(x);
      symlinkSync(to, x);
    };
    // Inside one look the disk is read once: the decision sees one state of it.
    expect(oneLook(() => [real(x), (swap("src"), real(x)), oneLook(() => real(x))])).toEqual([path.join(p, "docs"), path.join(p, "docs"), path.join(p, "docs")]);
    // The next look, and a call outside any, read the disk afresh.
    expect(oneLook(() => real(x))).toBe(path.join(p, "src"));
    swap("docs");
    expect(real(x)).toBe(path.join(p, "docs"));
    expect(() =>
      oneLook(() => {
        real(x);
        throw new Error("stop");
      }),
    ).toThrow("stop");
    swap(".claude");
    expect(real(x)).toBe(path.join(p, ".claude"));
    expect(oneLook(() => real(path.join(x, "settings.json")))).toBe(path.join(p, ".claude", "settings.json"));
  });
});
