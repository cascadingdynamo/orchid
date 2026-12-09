import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #180: on Windows, project commands run in Git for Windows' bash, never a bare `bash` (WSL's
 * System32 bash.exe, or one anyone dropped in the current folder). CI's Linux runs this file as
 * Windows: node:path is path.win32, process.platform is "win32", and the file system is the set
 * of files each test lists.
 */
const files = new Set<string>();
/** Each file's version, so a stamp (src/fs/stamp-cache.ts) sees one made again as changed. */
const versions = new Map<string, bigint>();
let made = 0n;
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const statSync = (p: string) => {
    const key = String(p).toLowerCase();
    if (!files.has(key)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    if (!versions.has(key)) versions.set(key, ++made);
    const v = versions.get(key)!;
    return { mtimeNs: v, ctimeNs: v, size: 0n, ino: v, mtimeMs: 0n, ctimeMs: 0n };
  };
  const mocked = { ...actual, existsSync: (p: string) => files.has(String(p).toLowerCase()), statSync };
  return { ...mocked, default: mocked };
});
vi.mock("node:path", async (load) => {
  const actual = await load<typeof import("node:path")>();
  return { ...actual.win32, default: actual.win32 };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
afterAll(() => Object.defineProperty(process, "platform", platform));

vi.resetModules();
const { posixShell } = await import("../../src/shell/posix.js");

const have = (...paths: string[]) =>
  paths.forEach((p) => {
    files.add(p.toLowerCase());
    versions.delete(p.toLowerCase());
  });
const GIT = "C:\\Program Files\\Git";
const install = (root = GIT) => have(`${root}\\cmd\\git.exe`, `${root}\\usr\\bin`, `${root}\\bin\\bash.exe`);

/** Orchid's own environment for one test: PATH and CLAUDE_CODE_GIT_BASH_PATH, restored after each. */
const KNOWN = ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"] as const;
const saved: Record<string, string | undefined> = { PATH: process.env.PATH, Path: process.env.Path, CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH, ...Object.fromEntries(KNOWN.map((k) => [k, process.env[k]])) };
const orchidEnv = (vars: NodeJS.ProcessEnv) => Object.assign(process.env, vars);
beforeEach(() => {
  files.clear();
  versions.clear();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
  for (const k of KNOWN) delete process.env[k];
  process.env.PATH = "";
  delete process.env.Path;
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("posixShell on Windows: Git for Windows' bash, never a bare bash (#180)", () => {
  it("refuses WSL's System32 bash and a bash beside no Git install", () => {
    have("C:\\Windows\\System32\\bash.exe");
    orchidEnv({ PATH: "C:\\Windows\\System32" });
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
    // A git.exe outside the install's layout (a scoop shim) leads to no bash.
    have("C:\\Users\\me\\scoop\\shims\\git.exe", "C:\\Users\\me\\scoop\\bin\\bash.exe", "C:\\Users\\me\\scoop\\usr\\bin");
    orchidEnv({ PATH: "C:\\Users\\me\\scoop\\shims" });
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
    // A folder holding git.exe and bash.exe that is not the install (no usr\bin).
    have("C:\\tools\\bin\\git.exe", "C:\\tools\\bin\\bash.exe");
    orchidEnv({ PATH: "C:\\tools\\bin" });
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
  });
  it("skips relative PATH entries: Windows would look in the current folder", () => {
    have("cmd\\git.exe", "usr\\bin", "bin\\bash.exe", ".\\bash.exe");
    orchidEnv({ PATH: ".;cmd" });
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
  });
  it("finds bash.exe in the install whose git.exe is on Orchid's PATH, in each of its layouts", () => {
    install();
    orchidEnv({ PATH: `C:\\Windows\\System32;${GIT}\\cmd` });
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
    files.clear();
    have(`${GIT}\\mingw64\\bin\\git.exe`, `${GIT}\\usr\\bin`, `${GIT}\\bin\\bash.exe`);
    orchidEnv({ PATH: `${GIT}\\mingw64\\bin` });
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
  });
  it("finds Git in its known install folders when Orchid's PATH lacks it", () => {
    install();
    orchidEnv({ ProgramFiles: "C:\\Program Files" });
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
    files.clear();
    install("C:\\Users\\me\\AppData\\Local\\Programs\\Git");
    orchidEnv({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" });
    expect(posixShell()).toBe("C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe");
  });
  it("takes Orchid's own CLAUDE_CODE_GIT_BASH_PATH when it is an absolute path that exists", () => {
    have("D:\\Git\\bin\\bash.exe");
    orchidEnv({ CLAUDE_CODE_GIT_BASH_PATH: "D:\\Git\\bin\\bash.exe" });
    expect(posixShell()).toBe("D:\\Git\\bin\\bash.exe");
    have("bash.exe");
    orchidEnv({ CLAUDE_CODE_GIT_BASH_PATH: "bash.exe" });
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
  });
  it("never looks in the agent's environment: not its CLAUDE_CODE_GIT_BASH_PATH, not its PATH", () => {
    // posixShell takes no env: the command's own (which an agent can set) is never read for the bash.
    expect(posixShell.length).toBe(0);
    // Orchid's PATH lacks Git; the agent's PATH holds a fake install's full layout.
    install("C:\\proj\\fake");
    have("C:\\proj\\evil\\bash.exe");
    process.env.PATH = "C:\\Windows\\System32";
    const agent: NodeJS.ProcessEnv = { PATH: "C:\\proj\\fake\\cmd", CLAUDE_CODE_GIT_BASH_PATH: "C:\\proj\\evil\\bash.exe" };
    expect(() => (posixShell as (env?: NodeJS.ProcessEnv) => string)(agent)).toThrow(/Git for Windows' bash/);
    install();
    orchidEnv({ PATH: `${GIT}\\cmd` });
    expect((posixShell as (env?: NodeJS.ProcessEnv) => string)(agent)).toBe(`${GIT}\\bin\\bash.exe`);
  });
  it("keeps a bash found only while nothing the search looked at changed (#324)", () => {
    install();
    have("D:\\Git\\usr\\bin", "D:\\Git\\bin\\bash.exe");
    orchidEnv({ PATH: `D:\\Git\\cmd;${GIT}\\cmd` });
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
    // A git.exe made where the search looks first: that install's bash from now on.
    have("D:\\Git\\cmd\\git.exe");
    expect(posixShell()).toBe("D:\\Git\\bin\\bash.exe");
    // The bash found replaced: looked at again (still the same path, so the same answer).
    have("D:\\Git\\bin\\bash.exe");
    expect(posixShell()).toBe("D:\\Git\\bin\\bash.exe");
    files.delete("d:\\git\\usr\\bin");
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
  });
  it("notices Git installed, or removed, while Orchid runs", () => {
    orchidEnv({ PATH: `${GIT}\\cmd` });
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
    install();
    expect(posixShell()).toBe(`${GIT}\\bin\\bash.exe`);
    files.clear();
    expect(() => posixShell()).toThrow(/Git for Windows' bash/);
    install("D:\\Git");
    orchidEnv({ PATH: "D:\\Git\\cmd" });
    expect(posixShell()).toBe("D:\\Git\\bin\\bash.exe");
  });
});
