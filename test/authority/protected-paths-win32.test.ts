import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * #226 on Windows, run on any OS as windows-paths.test.ts does: node:path is path.win32 and
 * process.platform is "win32" for the modules under test. The home folder is C:\Users\me, where
 * .config\gh is a symlink to D:\dotfiles\gh (mocked: nothing here exists on disk). Letter case
 * does not count on either side, a symlink on the protected side hides where it leads, a glob
 * word is judged by its literal part, and a `\\?\` path is no glob.
 */
const HOME = "C:\\Users\\me";
const LINK = "c:\\users\\me\\.config\\gh";
const TARGET = "D:\\dotfiles\\gh";
vi.mock("node:path", async (load) => {
  const actual = await load<typeof import("node:path")>();
  return { ...actual.win32, default: actual.win32 };
});
vi.mock("node:os", async (load) => {
  const actual = await load<typeof import("node:os")>();
  const mocked = { ...actual, homedir: () => HOME };
  return { ...mocked, default: mocked };
});
/** Drives C: and D: exist; C:\Users\me\.config\gh is a symlink to D:\dotfiles\gh. */
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const native = (p: string, o?: never) => (/^[cd]:[\\/]$/i.test(String(p)) ? String(p)[0]!.toUpperCase() + ":\\" : actual.realpathSync.native(p, o));
  const realpathSync = Object.assign((p: string, o?: never) => actual.realpathSync(p, o), { native });
  const isLink = (p: unknown) => String(p).toLowerCase() === LINK;
  const lstatSync = ((p: string, o?: never) => (isLink(p) ? { isSymbolicLink: () => true } : actual.lstatSync(p, o))) as typeof actual.lstatSync;
  const readlinkSync = ((p: string, o?: never) => (isLink(p) ? TARGET : actual.readlinkSync(p, o))) as typeof actual.readlinkSync;
  const mocked = { ...actual, realpathSync, lstatSync, readlinkSync };
  return { ...mocked, default: mocked };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
afterAll(() => Object.defineProperty(process, "platform", platform));

vi.resetModules();
const { credentialPath } = await import("../../src/authority/sandbox.js");
const { expandPath, UNKNOWN, workingDirs } = await import("../../src/shell/walk.js");
const { decidePermission, pathInCommand } = await import("../../src/supervisor/permissions.js");
const { DEFAULT_CONFIG } = await import("../../src/config.js");

const wt = "C:\\proj-worktrees\\w1";
const judge = (p: string) => credentialPath(p, [], HOME);
const contexts = [false, true].flatMap((restricted) => [
  { root: "C:\\proj", cwd: wt, restricted },
  { agentId: "w", worktree: wt, root: "C:\\proj", cwd: wt, restricted },
]);
const refusedEverywhere = (tool: string, input: Record<string, unknown>, config = DEFAULT_CONFIG) => {
  for (const ctx of contexts) {
    const d = decidePermission(tool, input, ctx, config);
    expect(d, `${JSON.stringify(ctx)} ${tool} ${JSON.stringify(input)}`).toMatchObject({ allow: false });
    expect((d as { reason?: string }).reason).toContain("credentials");
  }
};

describe("symlinks and letter case on the protected side (#226, Windows)", () => {
  it("hides where a protected folder that is a symlink leads, in any case", () => {
    expect(judge("D:\\dotfiles\\gh\\hosts.yml")).toBe(HOME + "\\.config\\gh");
    expect(judge("d:\\DOTFILES\\GH\\hosts.yml")).toBe(HOME + "\\.config\\gh");
    expect(judge("D:\\dotfiles\\gh\\host*")).toBeDefined();
    expect(judge("D:\\dotfiles\\*")).toBeDefined();
    expect(judge("D:\\dotfiles\\README.md")).toBeUndefined();
    refusedEverywhere("Read", { file_path: "D:\\dotfiles\\gh\\hosts.yml" });
    refusedEverywhere("Grep", { pattern: "token", path: "D:\\dotfiles" });
    refusedEverywhere("Bash", { command: "cat D:/dotfiles/gh/hosts.yml" });
  });

  it("matches a protected path spelled in another case than the agent's path", () => {
    expect(credentialPath("C:\\Users\\me\\Vault\\key.pem", ["c:\\users\\ME\\vault"], HOME)).toBe("c:\\users\\ME\\vault");
    expect(credentialPath("C:\\USERS\\me\\VAULT\\k*", ["C:\\Users\\me\\vault"], HOME)).toBe("C:\\Users\\me\\vault");
    // The start of a name in a glob folds case too: `.Git-Credential?` may match .git-credentials.
    expect(judge("C:\\Users\\me\\.Git-Credential?")).toBeDefined();
    expect(credentialPath("C:\\Users\\me\\notes\\a.md", ["c:\\users\\ME\\vault"], HOME)).toBeUndefined();
  });
});

describe("Grep, Glob and glob words on Windows (#226)", () => {
  it("refuses a search root above a protected path and a pattern with no literal base below one", () => {
    for (const p of ["C:\\", HOME, "c:\\users\\ME", "C:/Users", "~", "~\\.config"]) refusedEverywhere("Grep", { pattern: "x", path: p });
    for (const pattern of ["C:/**", "C:\\Users\\*\\.ssh\\*", "c:/users/me/.SS*/id_rsa"]) refusedEverywhere("Glob", { pattern });
    for (const ctx of contexts) {
      expect(decidePermission("Glob", { pattern: "**/*.ts" }, ctx, DEFAULT_CONFIG), JSON.stringify(ctx)).toEqual({ allow: true });
      expect(decidePermission("Grep", { pattern: "x", path: wt }, ctx, DEFAULT_CONFIG), JSON.stringify(ctx)).toEqual({ allow: true });
    }
  });

  it("refuses glob words that may match a credential, and lets the worktree's through", () => {
    for (const command of ["cat ~/.ssh/id_*", "cat ~/.ssh/id_rs?", "cat ~/.git-credential?", "cat C:/Users/me/.SSH/ID_*", "cat 'C:\\Users\\me\\.ssh\\id_*'"]) {
      expect(pathInCommand(command, wt, judge), command).toBeDefined();
      refusedEverywhere("Bash", { command });
    }
    for (const command of ["cat *.md", "cat src/*.ts", "ls C:/Users/me/notes*"]) expect(pathInCommand(command, wt, judge), command).toBeUndefined();
  });

  it("reads a `\\\\?\\` path as its drive path, not as a glob", () => {
    expect(expandPath(wt, "\\\\?\\C:\\Users\\me\\.ssh\\id_rsa")).not.toBe(UNKNOWN);
    expect(expandPath(wt, "\\\\?\\C:\\Users\\me\\*")).toBe(UNKNOWN);
    for (const p of ["\\\\?\\C:\\Users\\me\\.ssh\\id_rsa", "\\\\.\\C:\\Users\\me\\.ssh\\id_rsa", "\\??\\C:\\Users\\me\\.ssh\\id_rsa", "\\\\?\\C:\\Users\\me\\.ssh\\id_*"]) {
      const command = `cat '${p}'`;
      expect(pathInCommand(command, wt, judge), command).toBeDefined();
      refusedEverywhere("Bash", { command });
      refusedEverywhere("Read", { file_path: p });
    }
  });

  it("expands braces before judging, and judges a recursive reader's folders as search roots", () => {
    for (const command of ["cat {,C:/Users/me/.ssh/}id_rsa", "cat {a.md,~/.ssh/id_rsa}", "rg token C:/Users/me", "grep -r token ~", "cat ~no-such-user-226/x", "ls -laR 'C:\\Users\\me'", "diff -r C:/Users/me/.config x", "diff -rq ~/.config x"]) {
      expect(pathInCommand(command, wt, judge), command).toBeDefined();
      refusedEverywhere("Bash", { command });
    }
    refusedEverywhere("Glob", { pattern: "{src,C:/Users/me/.ssh}/*" });
    for (const command of ["cat {a,b}.md", "rg token src", "grep -r token ."]) expect(pathInCommand(command, wt, judge), command).toBeUndefined();
  });
});

describe("folders a program moves to, with Windows paths (#226 round 8)", () => {
  // test/authority/link-reach.test.ts runs these on the CI's Windows too; here the paths are
  // Windows' own on any OS: wt is C:\proj-worktrees\w1, three folders below the drive.
  const config = { ...DEFAULT_CONFIG, orchestratorBash: ["git", "make", "tar", "npm"], workerBash: ["git", "make", "tar", "npm"] };
  const toNetrc = "../../Users/me/.netrc";

  it("places git -C (stacking), make -C and tar -C as Windows folders", () => {
    expect(workingDirs(["git", "-C", "src", "-C", "..", "diff"], wt)).toEqual([wt, wt + "\\src", wt + "\\src\\.."]);
    expect(workingDirs(["tar", "cfC", "o.tar", "d", "x"], wt)).toEqual([wt, wt + "\\d"]);
    expect(workingDirs(["make", "-C", "/c/x"], wt)).toEqual([wt, "C:\\x"]);
  });

  it("refuses a relative path that reaches a credential only from the folder git, make or tar moves to", () => {
    for (const rel of [`../${toNetrc}`, `'..\\..\\..\\Users\\me\\.netrc'`]) {
      for (const command of [`git -C src diff ${rel} a.md`, `git -C in -C ../src diff ${rel} a.md`, `git --work-tree=src diff ${rel}`, `make -C src -f ${rel}`, `tar -C src -cf a.md ${rel}`]) {
        expect(pathInCommand(command, wt, judge), command).toBeDefined();
        refusedEverywhere("Bash", { command }, config);
      }
    }
    expect(pathInCommand("git -C src diff ../a.md a.md", wt, judge)).toBeUndefined();
  });

  it("judges a folder git diff is given by everything under it", () => {
    for (const relHome of ["../../Users/me", "'..\\..\\Users\\me'"]) {
      for (const command of [`git diff ${relHome} a.md`, `git diff --no-index ${relHome} a.md`]) {
        expect(pathInCommand(command, wt, judge), command).toBeDefined();
        refusedEverywhere("Bash", { command }, config);
      }
    }
    expect(pathInCommand("git diff src", wt, judge)).toBeUndefined();
  });
});
