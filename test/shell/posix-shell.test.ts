import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #180: on Windows, project commands run in Git for Windows' bash, never a bare `bash` (WSL's
 * System32 bash.exe, or one anyone dropped in the current folder). CI's Linux runs this file as
 * Windows: node:path is path.win32, process.platform is "win32", and the file system is the set
 * of files each test lists.
 */
const files = new Set<string>();
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const mocked = { ...actual, existsSync: (p: string) => files.has(String(p).toLowerCase()) };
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

const have = (...paths: string[]) => paths.forEach((p) => files.add(p.toLowerCase()));
const GIT = "C:\\Program Files\\Git";
const install = (root = GIT) => have(`${root}\\cmd\\git.exe`, `${root}\\usr\\bin`, `${root}\\bin\\bash.exe`);
const env = (PATH: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH, ...extra });

/** Orchid's own environment for one test: PATH and CLAUDE_CODE_GIT_BASH_PATH, restored after each. */
const saved = { PATH: process.env.PATH, Path: process.env.Path, CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH };
const orchidEnv = (vars: NodeJS.ProcessEnv) => Object.assign(process.env, vars);
beforeEach(() => {
  files.clear();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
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
    expect(() => posixShell(env("C:\\Windows\\System32"))).toThrow(/Git for Windows' bash/);
    // A git.exe outside the install's layout (a scoop shim) leads to no bash.
    have("C:\\Users\\me\\scoop\\shims\\git.exe", "C:\\Users\\me\\scoop\\bin\\bash.exe", "C:\\Users\\me\\scoop\\usr\\bin");
    expect(() => posixShell(env("C:\\Users\\me\\scoop\\shims"))).toThrow(/Git for Windows' bash/);
    // A folder holding git.exe and bash.exe that is not the install (no usr\bin).
    have("C:\\tools\\bin\\git.exe", "C:\\tools\\bin\\bash.exe");
    expect(() => posixShell(env("C:\\tools\\bin"))).toThrow(/Git for Windows' bash/);
  });
  it("skips relative PATH entries: Windows would look in the current folder", () => {
    have("cmd\\git.exe", "usr\\bin", "bin\\bash.exe", ".\\bash.exe");
    expect(() => posixShell(env(".;cmd"))).toThrow(/Git for Windows' bash/);
  });
  it("finds bash.exe in the install whose git.exe is on PATH, in each of its layouts", () => {
    install();
    expect(posixShell(env(`C:\\Windows\\System32;${GIT}\\cmd`))).toBe(`${GIT}\\bin\\bash.exe`);
    files.clear();
    have(`${GIT}\\mingw64\\bin\\git.exe`, `${GIT}\\usr\\bin`, `${GIT}\\bin\\bash.exe`);
    expect(posixShell(env(`${GIT}\\mingw64\\bin`))).toBe(`${GIT}\\bin\\bash.exe`);
  });
  it("takes Orchid's own CLAUDE_CODE_GIT_BASH_PATH when it is an absolute path that exists", () => {
    have("D:\\Git\\bin\\bash.exe");
    orchidEnv({ CLAUDE_CODE_GIT_BASH_PATH: "D:\\Git\\bin\\bash.exe" });
    expect(posixShell(env(""))).toBe("D:\\Git\\bin\\bash.exe");
    have("bash.exe");
    orchidEnv({ CLAUDE_CODE_GIT_BASH_PATH: "bash.exe" });
    expect(() => posixShell(env(""))).toThrow(/Git for Windows' bash/);
  });
  it("never lets the command's own env pick the bash Orchid runs", () => {
    // An agent's CLAUDE_CODE_GIT_BASH_PATH is ignored.
    have("C:\\proj\\evil\\bash.exe");
    expect(() => posixShell(env("", { CLAUDE_CODE_GIT_BASH_PATH: "C:\\proj\\evil\\bash.exe" }))).toThrow(/Git for Windows' bash/);
    install();
    orchidEnv({ PATH: `${GIT}\\cmd` });
    expect(posixShell(env("", { CLAUDE_CODE_GIT_BASH_PATH: "C:\\proj\\evil\\bash.exe" }))).toBe(`${GIT}\\bin\\bash.exe`);
    // Orchid's PATH comes before the command's (the last bash found forgotten first).
    files.clear();
    expect(() => posixShell(env(""))).toThrow(/Git for Windows' bash/);
    install("C:\\proj\\fake");
    install();
    expect(posixShell(env("C:\\proj\\fake\\cmd"))).toBe(`${GIT}\\bin\\bash.exe`);
  });
  it("notices Git installed, or removed, while Orchid runs", () => {
    const PATH = `${GIT}\\cmd`;
    expect(() => posixShell(env(PATH))).toThrow(/Git for Windows' bash/);
    install();
    expect(posixShell(env(PATH))).toBe(`${GIT}\\bin\\bash.exe`);
    files.clear();
    expect(() => posixShell(env(PATH))).toThrow(/Git for Windows' bash/);
    install("D:\\Git");
    expect(posixShell(env(`D:\\Git\\cmd`))).toBe("D:\\Git\\bin\\bash.exe");
  });
});
