import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { destructiveCommand, shellAuthorityProblem, type WorkState } from "../../src/authority/index.js";
import { deletedByCommand } from "../../src/archive/archive.js";
import { commandName, isOrchid, isOwnOrchid, sessionPath } from "../../src/shell/command-name.js";
import { real } from "../../src/authority/real-path.js";
import { landsOnBase, runsStreamMerge } from "../../src/streams/landing.js";
import { addWorktree, bashPath, tempRepo } from "../helpers.js";

/**
 * #180: a command name is read the way the OS finds the program. Git Bash runs `rm.exe` and
 * `RM` as rm (Windows adds .exe and ignores case), WSL runs Windows' .exe programs from Linux,
 * and macOS ignores case too, so every guard compares commandName(), never the word as written.
 */
describe("commandName: one spelling for a program, on every OS", () => {
  it("takes the basename, drops a Windows program extension and folds case", () => {
    expect(commandName("rm")).toBe("rm");
    expect(commandName("rm.exe")).toBe("rm");
    expect(commandName("RM.EXE")).toBe("rm");
    expect(commandName("/usr/bin/rm")).toBe("rm");
    expect(commandName("C:/Program Files/Git/usr/bin/rm.exe")).toBe("rm");
    expect(commandName("C:\\Program Files\\Git\\usr\\bin\\Unlink.Exe")).toBe("unlink");
    expect(commandName("git.cmd")).toBe("git");
    expect(commandName("orchid.bat")).toBe("orchid");
    expect(commandName("x.com")).toBe("x");
    expect(commandName("")).toBe("");
  });
  it("keeps other extensions: a script is not the program it is named after", () => {
    expect(commandName("rm.sh")).toBe("rm.sh");
    expect(commandName("main.js")).toBe("main.js");
  });
  it("lets through as Orchid itself only the bare name or a path to Orchid's own entry (#183)", () => {
    // As ownEntries() gives them: where they really lead (on Windows `/opt/...` is `C:\\opt\\...`).
    const entries = () => [real("/opt/orchid/dist/cli/main.js")];
    expect(isOwnOrchid("orchid", "/p", {}, entries)).toBe(true);
    expect(isOwnOrchid("ORCHID", "/p", {}, entries)).toBe(true);
    expect(isOwnOrchid("orchid", "/p", { PATH: "/p/evil" }, entries)).toBe(false);
    expect(isOwnOrchid("/opt/orchid/dist/cli/main.js", "/p", {}, entries)).toBe(true);
    expect(isOwnOrchid("../opt/orchid/dist/cli/main.js", "/p", {}, entries)).toBe(true);
    for (const w of ["./evil/orchid", "evil/orchid", "/p/evil/orchid", "/x/.orchid/bin/orchid", "node_modules/.bin/orchid", "dist/cli/main.js", "sub/orchid.exe"]) expect(isOwnOrchid(w, "/p", {}, entries), w).toBe(false);
  });
  it("gives the session Orchid's PATH without relative or empty entries, which the bare name trusts (#183)", () => {
    const d = path.delimiter;
    const abs = (p: string) => path.resolve(p);
    expect(sessionPath(undefined, [".", abs("/usr/bin"), "", "bin", abs("/bin"), ""].join(d))).toBe([abs("/usr/bin"), abs("/bin")].join(d));
    expect(sessionPath(abs("/p/.orchid/bin"), `${abs("/usr/bin")}${d}`)).toBe([abs("/p/.orchid/bin"), abs("/usr/bin")].join(d));
    expect(sessionPath(undefined, "")).toBe("");
  });
  it("knows Orchid by any of its entry points", () => {
    for (const w of ["orchid", "orchid.cmd", "orchid.exe", "ORCHID.CMD", "/x/.orchid/bin/orchid", "C:\\x\\orchid.cmd", "dist/cli/main.js", "src/cli/main.ts", "cli.js"]) expect(isOrchid(w), w).toBe(true);
    for (const w of ["orchidx", "notorchid", "orchid.sh", "node", "npx"]) expect(isOrchid(w), w).toBe(false);
  });
});

const root = "/p/proj";
const wt = "/p/proj-worktrees/w1";
const state = (over: Partial<WorkState> = {}): WorkState => ({ changed: [], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1", ...over });
const worker = (command: string, s = state()) => destructiveCommand(command, { root, worktree: wt, cwd: wt, base: "main", state: s, tmp: "/tmp" });

describe("the guards read rm.exe as rm (#180)", () => {
  it("the destructive guard: rm.exe, RM, unlink.exe, shred.exe and find -exec rm.exe", () => {
    const s = state({ changed: [{ path: "notes.md", status: "A" }] });
    for (const c of ["rm.exe notes.md", "RM notes.md", "unlink.exe notes.md", "SHRED.EXE notes.md", "/usr/bin/rm.exe notes.md", "env.exe rm notes.md", "bash.exe -c 'rm notes.md'"]) {
      expect(worker(c, s), c).toMatchObject({ class: "ask", kind: "delete" });
    }
    expect(worker("find src -name '*.ts' -exec rm.exe {} ;", state({ changed: [{ path: "src/new.ts", status: "A" }] }))).toMatchObject({ class: "ask" });
    expect(worker(`rm.exe -rf ${bashPath(root)}`)).toMatchObject({ class: "never" });
    expect(worker("Git.exe worktree remove .")).toMatchObject({ class: "never" });
  });
  it("Orchid's own wrapper is looked through under its Windows names", () => {
    const s = state({ changed: [{ path: "notes.md", status: "A" }] });
    expect(worker("orchid.cmd run test -- rm notes.md", s)).toMatchObject({ class: "ask" });
    expect(runsStreamMerge("orchid.exe stream merge s1", "/p/proj")).toBe(true);
  });
  it("the shell authority check and the main-landing guard", () => {
    const repo = tempRepo();
    const tree = addWorktree(repo, "wt-names");
    writeFileSync(path.join(repo, "orchid.config.json"), "{}");
    const work = (c: string) => shellAuthorityProblem(c, { kind: "worker", root: repo, worktree: tree, cwd: tree });
    expect(work("ENV.EXE -u ORCHID_ROLE true")).toMatch(/env -u/);
    expect(work("git.exe -c core.hooksPath=/tmp/h status")).toBeDefined();
    expect(work(`cp.exe x ${bashPath(path.join(tree, ".git", "config"))}`)).toBeDefined();
    expect(landsOnBase("git.exe merge feat/x", repo, "main", "origin")).toBe("git.exe merge feat/x");
    expect(landsOnBase("GIT push origin HEAD:main", tree, "main", "origin")).toBeDefined();
  });
  it("the archive hook sees rm.exe deletes of tracked files", () => {
    const repo = tempRepo();
    expect(deletedByCommand("rm.exe README.md", repo, repo)).toEqual(["README.md"]);
    expect(deletedByCommand("GIT.EXE rm README.md", repo, repo)).toEqual(["README.md"]);
  });
});

describe("a builtin is its exact name: only bash's own cd moves the shell (#180)", () => {
  it("a cd program does not move where the next command runs", () => {
    const s = state({ changed: [{ path: "notes.md", status: "A" }] });
    // /usr/bin/cd (macOS, POSIX) and `env cd` run a program in a child process; the shell stays put.
    expect(worker("/usr/bin/cd /tmp && rm notes.md", s)).toMatchObject({ class: "ask" });
    expect(worker("env cd /tmp && rm notes.md", s)).toMatchObject({ class: "ask" });
    expect(worker("CD /tmp && rm notes.md", s)).toMatchObject({ class: "ask" });
    // The builtin, also through `command` and `builtin`, does move it.
    expect(worker("cd /tmp && rm notes.md", s)).toBeUndefined();
    expect(worker("command cd /tmp && rm notes.md", s)).toBeUndefined();
    expect(worker("builtin cd /tmp && rm notes.md", s)).toBeUndefined();
  });
});
