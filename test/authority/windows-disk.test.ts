import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #180: how real() reads a Windows disk, on CI's Linux. node:path is path.win32, process.platform
 * is "win32", and node:fs is a small disk that answers as Windows does: a name matches in any
 * case, as its 8.3 short name (RUNNER~1), and with trailing dots and spaces dropped; a data stream
 * (`x::$DATA`) is its file; S: is a subst drive for the project folder; and realpathSync.native
 * gives the stored spelling, as libuv's GetFinalPathNameByHandle does (subst drives resolved).
 */
const HOME = "C:\\Users\\runneradmin";
const PROJ = `${HOME}\\proj`;
const ON_DISK = ["C:\\Users", HOME, PROJ, `${PROJ}\\.orchid`, `${PROJ}\\.orchid\\orchid.db`, `${PROJ}\\.claude`, `${PROJ}\\.claude\\settings.json`, `${PROJ}\\src`, `${PROJ}\\src\\a.ts`];
const SHORT: Record<string, string> = { "runner~1": "runneradmin" };
const SUBST: Record<string, string> = { "s:": PROJ };
/** What the mocked OS does with a stream name in realpathSync.native, and components whose realpath it refuses. */
const os = { streamsResolve: true, unreadable: new Set<string>() };

/** The stored spelling of `p`, as Windows would find it, or undefined. */
function stored(p: string): string | undefined {
  let s = String(p).replace(/\//g, "\\");
  const drive = s.slice(0, 2).toLowerCase();
  if (SUBST[drive]) s = SUBST[drive] + s.slice(2);
  if (!/^[a-z]:\\/i.test(s)) return undefined;
  let at = "C:\\";
  if (drive !== "c:" && !SUBST[drive]) return undefined;
  for (const raw of s.slice(3).split("\\").filter(Boolean)) {
    const name = raw.replace(/:.*$/, "").replace(/[. ]+$/, "").toLowerCase();
    const want = SHORT[name] ?? name;
    const hit = ON_DISK.find((e) => e.toLowerCase() === (at.endsWith("\\") ? at : at + "\\").toLowerCase() + want);
    if (!hit) return undefined;
    at = hit;
  }
  return at;
}
const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });

vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const lstatSync = (p: string) => {
    if (stored(p) === undefined) throw enoent(p);
    return { isSymbolicLink: () => false, isDirectory: () => !/\.\w+$/.test(stored(p)!) };
  };
  const native = (p: string) => {
    const last = String(p).split(/[\\/]/).filter(Boolean).pop() ?? "";
    if (os.unreadable.has(last)) throw Object.assign(new Error(`EPERM: ${p}`), { code: "EPERM" });
    if (!os.streamsResolve && last.includes(":") && !/^[a-z]:$/i.test(last)) throw enoent(p);
    const s = stored(p);
    if (s === undefined) throw enoent(p);
    return s;
  };
  const realpathSync = Object.assign((p: string) => native(p), { native });
  const mocked = { ...actual, lstatSync, realpathSync, existsSync: (p: string) => stored(p) !== undefined, readlinkSync: (p: string) => { throw enoent(p); } };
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
const { real, editProblem, shellWriteProblem, UnresolvablePath } = await import("../../src/authority/paths.js");

const orchestratorWrite = (file: string) => editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: file, content: "x" }, root: PROJ });

beforeEach(() => {
  os.streamsResolve = true;
  os.unreadable.clear();
});

describe("real() on a Windows disk (#180)", () => {
  it("gives each existing component its stored case (onDiskCase)", () => {
    expect(real("c:\\USERS\\RunnerAdmin\\PROJ\\.ORCHID\\ORCHID.DB")).toBe(`${PROJ}\\.orchid\\orchid.db`);
    expect(real("C:/users/runneradmin/proj/.Claude/new.json")).toBe(`${PROJ}\\.claude\\new.json`);
  });
  it("spells an 8.3 short name long, through each component", () => {
    expect(real("C:\\Users\\RUNNER~1\\proj\\src\\a.ts")).toBe(`${PROJ}\\src\\a.ts`);
  });
  it("spells a short name long through the whole existing part when the component cannot be read (longForm)", () => {
    os.unreadable.add("RUNNER~1");
    expect(real("C:\\Users\\RUNNER~1\\proj\\new.txt")).toBe(`${PROJ}\\new.txt`);
  });
  it("judges a subst drive where it leads", () => {
    expect(real("S:\\.orchid\\orchid.db")).toBe(`${PROJ}\\.orchid\\orchid.db`);
    expect(real("s:\\src\\new.ts")).toBe(`${PROJ}\\src\\new.ts`);
    // `S:\..` is `S:\`: never the folder above the one S: maps to.
    expect(real("S:\\..\\..\\.orchid\\orchid.db")).toBe(`${PROJ}\\.orchid\\orchid.db`);
    expect(orchestratorWrite("S:\\.orchid\\orchid.db")).toBeDefined();
    expect(orchestratorWrite("S:\\.claude\\Settings.Local.json")).toBeDefined();
    expect(shellWriteProblem("S:\\.orchid\\supervisor.json", { kind: "orchestrator", root: PROJ })).toBeDefined();
    expect(orchestratorWrite("S:\\src\\new.ts")).toBeUndefined();
  });
  it("refuses a drive that leads nowhere", () => {
    expect(() => real("Q:\\.orchid\\orchid.db")).toThrow(UnresolvablePath);
  });
  it("reads an existing data stream as its file when the OS resolves it, and refuses it when not", () => {
    const viaStream = `${PROJ}\\.orchid::$INDEX_ALLOCATION\\orchid.db`;
    expect(real(viaStream)).toBe(`${PROJ}\\.orchid\\orchid.db`);
    expect(orchestratorWrite(viaStream)).toBeDefined();
    os.streamsResolve = false;
    expect(() => real(viaStream)).toThrow(UnresolvablePath);
    expect(() => real(`${PROJ}\\src\\a.ts:hidden`)).toThrow(UnresolvablePath);
    expect(orchestratorWrite(viaStream)).toBeDefined();
  });
  it("drops trailing dots and spaces of existing components as Windows does, and refuses them on a file not made yet", () => {
    expect(real(`${PROJ}\\.claude.\\settings.json`)).toBe(`${PROJ}\\.claude\\settings.json`);
    expect(real(`${PROJ}\\.claude \\settings.json `)).toBe(`${PROJ}\\.claude\\settings.json`);
    expect(orchestratorWrite(`${PROJ}\\.claude.\\settings.json.`)).toBeDefined();
    expect(() => real(`${PROJ}\\.claude\\settings.local.json.`)).toThrow(UnresolvablePath);
    expect(orchestratorWrite(`${PROJ}\\.claude\\settings.local.json.`)).toBeDefined();
    expect(orchestratorWrite(`${PROJ}\\.claude\\SETTINGS.LOCAL.JSON`)).toBeDefined();
  });
});
