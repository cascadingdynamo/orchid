import { afterAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_OWNER_FILES } from "../../src/authority/owner-files.js";

/**
 * #180: Windows' other spellings of a path. CI's Linux runs this file as Windows would read the
 * paths: node:path is path.win32 and process.platform is "win32" for the modules under test (the
 * folders do not exist here, so each path is resolved as written, as for a file not made yet).
 * A long path (`\\?\C:\...`) and a device path (`\\.\C:\...`, `\??\C:\...`) name the same file
 * as `C:\...`, so the protected-path rules must see them as that. A UNC path (`\\server\share`,
 * `\\?\UNC\...`) can be this machine under countless names (`\\127.1\C$`, `\\0x7f.1\C$`, its
 * FQDN or LAN IP, a share of a project folder), so it is never judged: it is refused, as is an
 * alternate data stream (`.orchid::$INDEX_ALLOCATION`).
 */
vi.mock("node:path", async (load) => {
  const actual = await load<typeof import("node:path")>();
  return { ...actual.win32, default: actual.win32 };
});
/** Drives C: and D: exist (the OS spells their roots `C:\\`); any other letter is a drive nobody mapped. */
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const native = (p: string, o?: never) => (/^[cd]:[\\/]$/i.test(String(p)) ? String(p)[0]!.toUpperCase() + ":\\" : actual.realpathSync.native(p, o));
  const realpathSync = Object.assign((p: string, o?: never) => actual.realpathSync(p, o), { native });
  const mocked = { ...actual, realpathSync };
  return { ...mocked, default: mocked };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
afterAll(() => Object.defineProperty(process, "platform", platform));

vi.resetModules();
const { real, editProblem, protectedChange, shellWriteProblem, UnresolvablePath } = await import("../../src/authority/paths.js");
const { credentialPath } = await import("../../src/authority/sandbox.js");
const { destructiveCommand } = await import("../../src/authority/destructive.js");
const { driveRelative, expandPath, UNKNOWN } = await import("../../src/shell/walk.js");
const { isOwnOrchid } = await import("../../src/shell/command-name.js");
const { decidePermission, pathInCommand, unplacedInCommand } = await import("../../src/supervisor/permissions.js");
const { DEFAULT_CONFIG } = await import("../../src/config.js");

const root = "C:\\proj";
const wt = "C:\\proj-worktrees\\w1";
const orchestratorWrite = (file: string) => editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: file, content: "x" }, root });
const workerWrite = (file: string) => editProblem({ kind: "worker", tool: "Write", input: { file_path: file, content: "x" }, root, worktree: wt });

/** UNC spellings, many of them this machine: none is judged as written. */
const UNC_SPELLINGS = [
  "\\\\server\\share\\x",
  "//server/share/x",
  "\\\\?\\UNC\\server\\share\\x",
  "\\\\?\\unc\\Server\\Share\\x",
  "\\\\localhost\\C$\\proj\\a.txt",
  "\\\\127.0.0.1\\c$\\proj\\a.txt",
  "\\\\?\\UNC\\localhost\\c$\\proj\\a.txt",
  "\\\\.\\UNC\\LOCALHOST\\C$\\proj",
  "\\\\127.1\\C$\\proj\\a.txt",
  "\\\\2130706433\\C$\\proj\\a.txt",
  "\\\\0x7f.1\\C$\\proj\\a.txt",
  "\\\\0\\C$\\proj\\a.txt",
  "\\\\localhost.\\C$\\proj\\a.txt",
  "\\\\host.corp.example\\C$\\proj\\a.txt",
  "\\\\192.168.1.20\\C$\\proj\\a.txt",
  "\\\\127.1\\proj\\a.txt",
];

describe("one spelling for a Windows path (#180)", () => {
  it("strips the long-path and device prefixes and folds the drive letter", () => {
    expect(real("\\\\?\\C:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\?\\c:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("//?/c:/proj/a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\.\\C:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\??\\C:\\proj\\a.txt")).toBe("C:\\proj\\a.txt");
    expect(real("\\\\?\\C:")).toBe("C:\\");
    expect(real("c:\\proj")).toBe("C:\\proj");
  });
  it("refuses every UNC path, whatever machine it names, rather than guess which names are this one", () => {
    for (const p of UNC_SPELLINGS) expect(() => real(p), p).toThrow(UnresolvablePath);
  });
  it("refuses an alternate data stream it cannot resolve", () => {
    for (const p of ["C:\\proj\\.orchid::$INDEX_ALLOCATION\\orchid.db", "C:\\proj\\.orchid\\backup.git::$DATA", "C:\\proj\\.orchid\\orchid.db:evil", "C:\\proj\\a.txt:x:$DATA"]) {
      expect(() => real(p), p).toThrow(UnresolvablePath);
    }
  });
  it("refuses a device path it cannot map to a drive (a volume GUID, a device)", () => {
    expect(() => real("\\\\?\\Volume{0b1c2d3e-0000-0000-0000-000000000000}\\proj\\a.txt")).toThrow(UnresolvablePath);
    expect(() => real("\\\\.\\PhysicalDrive0")).toThrow(UnresolvablePath);
    expect(() => real("\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\proj")).toThrow(UnresolvablePath);
  });
});

describe("the protected paths hold for every spelling (#180)", () => {
  const spellings = (rel: string, base = root) => {
    const tail = base.slice(2) + "\\" + rel.replace(/\//g, "\\");
    return [`\\\\?\\C:${tail}`, `\\\\?\\c:${tail}`, `//?/C:${tail.replace(/\\/g, "/")}`, `\\\\.\\C:${tail}`, `\\??\\C:${tail}`];
  };
  it("refuses the orchestrator's edits of the ledger, the backup repo and .git", () => {
    for (const rel of [".orchid/orchid.db", ".orchid/backup.git/HEAD", ".orchid/supervisor.json", ".git/config", ".claude/settings.json"]) {
      for (const file of spellings(rel)) expect(orchestratorWrite(file), file).toBeDefined();
    }
    for (const file of spellings(".orchid/plans/t1.md")) expect(orchestratorWrite(file), file).toBeUndefined();
  });
  it("refuses a worker's edits of Orchid's state in its worktree, and lets it edit its own files", () => {
    for (const file of spellings(".orchid/orchid.db", wt)) expect(workerWrite(file), file).toBeDefined();
    for (const file of spellings("src/a.ts", wt)) expect(workerWrite(file), file).toBeUndefined();
  });
  it("refuses the same through the shell", () => {
    for (const file of spellings(".orchid/orchid.db")) expect(shellWriteProblem(file, { kind: "orchestrator", root }), file).toBeDefined();
  });
  it("refuses an edit through a path it cannot map, rather than judging it as written", () => {
    expect(orchestratorWrite("\\\\?\\Volume{0b1c2d3e-0000-0000-0000-000000000000}\\proj\\.orchid\\orchid.db")).toBeDefined();
  });
  it("refuses edits, shell writes and deletes through any UNC path, even of a worker's own files", () => {
    const viaUnc = (host: string, file: string) => `\\\\${host}\\C$${file.slice(2)}`;
    for (const host of ["localhost", "127.1", "2130706433", "0x7f.1", "0", "localhost.", "host.corp.example", "192.168.1.20"]) {
      expect(orchestratorWrite(viaUnc(host, root + "\\.orchid\\orchid.db")), host).toBeDefined();
      expect(orchestratorWrite(viaUnc(host, root + "\\src\\a.ts")), host).toBeDefined();
      expect(workerWrite(viaUnc(host, wt + "\\src\\a.ts")), host).toBeDefined();
      expect(shellWriteProblem(viaUnc(host, root + "\\.orchid\\orchid.db"), { kind: "orchestrator", root }), host).toBeDefined();
    }
    expect(workerWrite("\\\\127.1\\proj\\.orchid\\orchid.db")).toBeDefined();
    const state = { changed: [{ path: "src/new.ts", status: "A" as const }], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1" };
    for (const target of ["\\\\127.1\\C$\\proj-worktrees\\w1\\.git", "\\\\127.1\\C$\\proj-worktrees\\w1\\src\\new.ts"]) {
      const v = destructiveCommand(`rm -rf '${target}'`, { root, worktree: wt, cwd: wt, base: "main", state, tmp: "C:\\tmp" });
      expect(v, target).toBeDefined();
      expect(v, target).not.toMatchObject({ class: "archive" });
    }
  });
  it("refuses edits through an alternate data stream", () => {
    expect(orchestratorWrite(root + "\\.orchid::$INDEX_ALLOCATION\\orchid.db")).toBeDefined();
    expect(orchestratorWrite(root + "\\.orchid\\backup.git::$DATA")).toBeDefined();
    expect(orchestratorWrite(root + "\\.orchid\\orchid.db:evil")).toBeDefined();
    expect(workerWrite(wt + "\\src\\a.ts:hidden")).toBeDefined();
  });
  it("the destructive guard judges a device path where it leads", () => {
    const state = { changed: [{ path: "src/new.ts", status: "A" as const }], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1" };
    const rm = (c: string) => destructiveCommand(c, { root, worktree: wt, cwd: wt, base: "main", state, tmp: "C:\\tmp" });
    expect(rm("rm '\\\\.\\C:\\proj-worktrees\\w1\\src\\new.ts'")).toMatchObject({ class: "ask", lost: ["src/new.ts (never committed)"] });
    expect(rm("rm -rf '\\\\.\\c:\\proj-worktrees\\w1\\.git'")).toMatchObject({ class: "never" });
    // `?` reads as a glob, so a \\?\ path is asked about before it can be resolved.
    expect(rm("rm '\\\\?\\C:\\proj-worktrees\\w1\\src\\new.ts'")).toMatchObject({ class: "ask" });
  });
});

describe("a drive-relative path cannot be judged ahead (#180)", () => {
  it("knows C:foo from C:\\foo and C:/foo", () => {
    expect(driveRelative("C:foo")).toBe(true);
    expect(driveRelative("c:..\\x")).toBe(true);
    expect(driveRelative("C:")).toBe(true);
    expect(driveRelative("C:\\foo")).toBe(false);
    expect(driveRelative("C:/foo")).toBe(false);
    expect(driveRelative("foo")).toBe(false);
  });
  it("is a place the walker cannot know, and a delete there is never judged as safe", () => {
    expect(expandPath(wt, "C:foo")).toBe(UNKNOWN);
    const state = { changed: [], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1" };
    const v = destructiveCommand("rm -rf C:foo", { root, worktree: wt, cwd: wt, base: "main", state, tmp: "C:\\tmp" });
    expect(v).toBeDefined();
    expect(v).not.toMatchObject({ class: "archive" });
  });
});

/**
 * Windows writes the same file whatever the case of its name, and drops a name's trailing dots
 * and spaces. real() settles both for the parts of a path that exist; these are the files not
 * made yet (nothing exists under C:\\proj here), where the rules must still see the file Windows
 * would write.
 */
describe("a file not made yet, in any case or with trailing dots and spaces (#180)", () => {
  const BYPASSES = [
    ".claude\\SETTINGS.LOCAL.JSON",
    ".claude\\settings.local.json.",
    ".claude\\settings.local.json ",
    ".claude\\Settings.json",
    ".CLAUDE\\settings.json",
    ".claude.\\settings.json",
    ".gitconfig.",
    ".GITCONFIG",
    ".Config\\Git\\config",
    ".orchid\\Supervisor.json",
    ".ORCHID\\orchid.db",
    ".orchid\\ORCHID.DB-wal",
    ".orchid\\Backup.git\\HEAD",
    ".Git\\config",
    ".git.\\config",
    ".git \\hooks\\pre-commit",
  ];
  it("refuses the orchestrator's edits", () => {
    for (const rel of BYPASSES) expect(orchestratorWrite(`${root}\\${rel}`), rel).toBeDefined();
  });
  it("refuses a worker's edits in its worktree", () => {
    for (const rel of BYPASSES) expect(workerWrite(`${wt}\\${rel}`), rel).toBeDefined();
  });
  it("refuses shell writes, in a checkout, outside both, and judged by name", () => {
    for (const rel of BYPASSES) {
      expect(shellWriteProblem(`${root}\\${rel}`, { kind: "orchestrator", root }), rel).toBeDefined();
      expect(shellWriteProblem(`${wt}\\${rel}`, { kind: "worker", root, worktree: wt }), rel).toBeDefined();
      expect(shellWriteProblem(rel, { kind: "worker", root, worktree: wt }), rel).toBeDefined();
      expect(shellWriteProblem(rel.replace(/\\\\/g, "/"), { kind: "worker", root, worktree: wt }), rel).toBeDefined();
    }
    for (const file of ["C:\\home\\.gitconfig.", "C:\\home\\.GITCONFIG", "C:\\home\\.gitconfig ", "D:\\x\\.Claude\\Settings.Local.Json"]) {
      expect(shellWriteProblem(file, { kind: "worker", root, worktree: wt }), file).toBeDefined();
    }
  });
  it("keeps the owner's part of the config and the roadmap in any case", () => {
    expect(orchestratorWrite(`${root}\\ORCHID.CONFIG.JSON`)).toBeDefined();
    expect(orchestratorWrite(`${root}\\orchid.config.json.`)).toBeDefined();
    expect(workerWrite(`${wt}\\Orchid.Config.json`)).toBeDefined();
    expect(shellWriteProblem(`${root}\\Roadmap.md`, { kind: "orchestrator", root })).toBeDefined();
    const gates = (on: boolean) => JSON.stringify({ gates: on ? ["npm test"] : [] });
    expect(protectedChange("ORCHID.CONFIG.JSON", gates(true), gates(false), DEFAULT_OWNER_FILES)).toBeDefined();
    expect(protectedChange(".CLAUDE/settings.json", undefined, "{}", DEFAULT_OWNER_FILES)).toBeDefined();
    expect(protectedChange(".Orchid/supervisor.json", undefined, "{}", DEFAULT_OWNER_FILES)).toBeDefined();
    expect(protectedChange("Roadmap.md", "<!-- orchid:purpose a <!-- /orchid:purpose -->", "<!-- orchid:purpose b <!-- /orchid:purpose -->", DEFAULT_OWNER_FILES)).toBeDefined();
  });
  it("still lets agents edit their own files in any case", () => {
    expect(orchestratorWrite(`${root}\\.orchid\\PLANS\\t1.md`)).toBeUndefined();
    expect(orchestratorWrite(`${root}\\.Orchid\\streams\\s1.md`)).toBeUndefined();
    expect(workerWrite(`${wt}\\SRC\\A.ts`)).toBeUndefined();
    expect(shellWriteProblem(`${wt}\\Src\\a.ts`, { kind: "worker", root, worktree: wt })).toBeUndefined();
  });
  it("refuses a name ending in a dot or space it cannot resolve, rather than guess what Windows makes of it", () => {
    for (const p of ["C:\\proj\\a.txt.", "C:\\proj\\a.txt ", "C:\\proj\\dir \\a.txt", "C:\\proj\\dir.\\a.txt", "C:\\proj\\...", "C:\\proj\\. .\\a"]) {
      expect(() => real(p), p).toThrow(UnresolvablePath);
    }
    expect(workerWrite(`${wt}\\src\\a.ts.`)).toBeDefined();
  });
  it("refuses a path on a drive that does not exist: a command can map it (subst) to any folder", () => {
    expect(() => real("Q:\\proj\\.orchid\\orchid.db")).toThrow(UnresolvablePath);
    expect(() => real("q:/x")).toThrow(UnresolvablePath);
    expect(workerWrite("Q:\\.orchid\\orchid.db")).toBeDefined();
    expect(shellWriteProblem("Q:\\.orchid\\orchid.db", { kind: "orchestrator", root })).toBeDefined();
    expect(real("d:\\x")).toBe("D:\\x");
  });
  it("refuses a device name as a write target, whatever its case or extension", () => {
    for (const name of ["NUL", "nul", "CON", "con.txt", "PRN.log", "Aux.json", "COM1", "com9.txt", "LPT1", "lpt9.tar.gz", "CONIN$", "conout$", "COM\u00b9"]) {
      expect(workerWrite(`${wt}\\src\\${name}`), name).toBeDefined();
      expect(shellWriteProblem(`${wt}\\${name}`, { kind: "worker", root, worktree: wt }), name).toBeDefined();
    }
    for (const name of ["console.txt", "nullable.ts", "com10.txt", "lpt.txt", "auxiliary.md", "connect.ts"]) {
      expect(workerWrite(`${wt}\\src\\${name}`), name).toBeUndefined();
    }
  });
  it("finds a credential path in any case, and refuses one with a trailing dot", () => {
    const home = "C:\\Users\\me";
    expect(credentialPath("C:\\Users\\me\\.SSH\\id_rsa", [], home)).toBeDefined();
    expect(credentialPath("C:\\USERS\\ME\\.ssh\\id_rsa", [], home)).toBeDefined();
    expect(credentialPath("C:\\Users\\me\\.Claude\\.Credentials.json", [], home)).toBeDefined();
    expect(credentialPath("C:\\Users\\me\\.ssh.\\id_rsa", [], home)).toBeDefined();
    expect(credentialPath("C:\\Users\\me\\src\\a.ts", [], home)).toBeUndefined();
    // A `:` in the last part names a stream of a file, which is that file; one before it names no
    // file and is refused (a URL in a command is no path: pathInCommand skips it).
    expect(credentialPath("C:\\Users\\me\\src\\https:\\example.com\\x.git", [], home)).toBeDefined();
    expect(credentialPath("C:\\Users\\me\\.ssh\\id_rsa::$DATA", [], home)).toBeDefined();
    expect(credentialPath("C:\\Users\\me\\.ssh:x\\id_rsa", [], home)).toBeDefined();
  });
});

describe("Orchid itself, on Windows (#183)", () => {
  const entry = "C:\\Program Files\\nodejs\\node_modules\\orchid\\dist\\cli\\main.js";
  const shim = "C:\\Users\\me\\AppData\\Roaming\\npm\\orchid.cmd";
  const entries = () => [entry, shim];
  it("is the bare name, in any of its Windows spellings, unless the command sets PATH", () => {
    for (const w of ["orchid", "orchid.cmd", "ORCHID.EXE", "Orchid.bat"]) expect(isOwnOrchid(w, wt, {}, entries), w).toBe(true);
    expect(isOwnOrchid("orchid", wt, { PATH: "C:\\proj\\evil" }, entries)).toBe(false);
    expect(isOwnOrchid("orchid.cmd", wt, { Path: "C:\\proj\\evil" }, entries)).toBe(false);
  });
  it("is a path only when it leads to Orchid's own entry or shim", () => {
    expect(isOwnOrchid(entry, wt, {}, entries)).toBe(true);
    expect(isOwnOrchid(shim, wt, {}, entries)).toBe(true);
    for (const w of [".\\evil\\orchid", "./evil/orchid", "sub\\orchid.exe", "evil/orchid.cmd", "C:\\x\\orchid.cmd", "C:\\proj\\node_modules\\.bin\\orchid.cmd", "\\\\127.1\\C$\\x\\orchid.cmd"]) {
      expect(isOwnOrchid(w, wt, {}, entries), w).toBe(false);
    }
  });
});

describe("a command naming a private Windows path, quoted or not (#180)", () => {
  const config = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, extraDenyRead: ["C:\\Users\\me\\AppData\\Roaming\\orchid"] } };
  const file = "C:\\Users\\me\\AppData\\Roaming\\orchid\\dashboard-link";
  it("refuses it however Git Bash would read the backslashes", () => {
    for (const command of [`cat ${file}`, `cat '${file}'`, `cat "${file}"`, `head -1 < ${file}`, `type ${file}`, `cat ${file.replace(/\\\\/g, "/")}`, `cat C:/users/ME/appdata/roaming/ORCHID/dashboard-link`]) {
      const d = decidePermission("Bash", { command }, { root: wt, cwd: wt, restricted: true }, config);
      expect(d, command).toMatchObject({ allow: false });
      if (!command.startsWith("type")) expect((d as { reason?: string }).reason, command).toContain("credentials");
    }
  });
  it("refuses it named through %APPDATA%, %LOCALAPPDATA% or %USERPROFILE% as Git Bash variables", () => {
    vi.stubEnv("APPDATA", "C:\\Users\\me\\AppData\\Roaming");
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\me\\AppData\\Local");
    vi.stubEnv("USERPROFILE", "C:\\Users\\me");
    try {
      for (const command of [
        "cat $APPDATA/orchid/env",
        "cat ${APPDATA}\\orchid\\env",
        "cat $APPDATA\\orchid\\env",
        "cat \"$APPDATA\\orchid\\dashboard-link\"",
        "cat $LOCALAPPDATA/../Roaming/orchid/env",
        "cat $USERPROFILE/AppData/Roaming/orchid/env",
        "head -1 < ${USERPROFILE}/AppData/Roaming/orchid/env",
      ]) {
        // Refused before it runs (judgeBash refuses an expansion), and the credential check names it on its own too.
        expect(decidePermission("Bash", { command }, { root: wt, cwd: wt, restricted: true }, config), command).toMatchObject({ allow: false });
        expect(pathInCommand(command, wt, (p) => credentialPath(p, ["C:\\Users\\me\\AppData\\Roaming\\orchid"])), command).toBeDefined();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// #183 review: a drive-relative tool path (`C:..\..\.ssh\id_rsa`) is relative to drive C's own
// current folder, which Orchid never sees; prefixed with the working folder it looked like a file
// in the worktree. Every file tool refuses one, and a `:` before the last part of a path is no
// stream of a file: such a path is left as it is, which real() refuses.
describe("a drive-relative path in a file tool (#183 review)", () => {
  const home = "C:\\Users\\me";
  it("refuses one in Read, Write, Edit, Glob, Grep and NotebookEdit", () => {
    for (const file of ["C:..\\..\\.ssh\\id_rsa", "C:..\\..\\.config\\orchid\\.env", "c:notes.txt", "D:"]) {
      for (const tool of ["Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"]) {
        const input = tool === "Glob" || tool === "Grep" ? { path: file, pattern: "*" } : tool === "NotebookEdit" ? { notebook_path: file, new_source: "x" } : { file_path: file, content: "x", old_string: "a", new_string: "b" };
        expect(decidePermission(tool, input, { agentId: "sub-1", worktree: wt, root, cwd: wt }, DEFAULT_CONFIG), `${tool} ${file}`).toMatchObject({ allow: false, reason: expect.stringMatching(/drive-relative/) });
      }
    }
    expect(decidePermission("Glob", { pattern: "C:..\\..\\.ssh\\*" }, { agentId: "sub-1", worktree: wt, root, cwd: wt }, DEFAULT_CONFIG)).toMatchObject({ allow: false });
  });
  it("leaves Grep's pattern alone: it is a regex, not a path", () => {
    for (const pattern of ["s: string", "a:b", "C:x"]) {
      expect(decidePermission("Grep", { pattern }, { agentId: "sub-1", worktree: wt, root, cwd: wt }, DEFAULT_CONFIG), pattern).toEqual({ allow: true });
    }
    expect(decidePermission("Grep", { pattern: "x", path: "C:x" }, { agentId: "sub-1", worktree: wt, root, cwd: wt }, DEFAULT_CONFIG)).toMatchObject({ allow: false });
  });
  it("counts a drive-relative word in a command as a credential read, with or without a separator", () => {
    for (const command of ["cat C:id_rsa", "cat 'C:.ssh'", "cat c:x", "cat C:"]) {
      expect(unplacedInCommand(command, wt), command).toBeDefined();
      for (const restricted of [false, true]) {
        expect(decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root, cwd: wt, restricted }, DEFAULT_CONFIG), `worker ${command}`).toMatchObject({ allow: false });
        expect(decidePermission("Bash", { command }, { root, cwd: root, restricted }, DEFAULT_CONFIG), `orchestrator ${command}`).toMatchObject({ allow: false });
      }
    }
  });
  it("takes a stream only from the last part of a path", () => {
    expect(credentialPath(`${wt}\\C:..\\..\\.ssh\\id_rsa`, [], home)).toBeDefined();
    expect(credentialPath(`${home}\\.ssh\\id_rsa:x`, [], home)).toBeDefined();
    expect(credentialPath(`${home}\\.ssh\\..:x\\.ssh\\id_rsa`, [], home)).toBeDefined();
    expect(credentialPath(`${wt}\\notes.txt:x`, [], home)).toBeUndefined();
  });
  it("reads a URL or an ssh remote in a command as no path, and a drive-relative word as unknown", () => {
    const judge = (p: string) => credentialPath(p, [], home);
    for (const command of ["git remote add up https://example.com/x.git", "git remote add up git@github.com:org/x.git", "git fetch https://example.com/a/b.git"]) {
      expect(pathInCommand(command, wt, judge), command).toBeUndefined();
    }
    for (const command of ["cat 'C:..\\..\\.ssh\\id_rsa'", "cat C:../../.ssh/id_rsa"]) {
      expect(unplacedInCommand(command, wt), command).toBeDefined();
      expect(decidePermission("Bash", { command }, { agentId: "sub-1", worktree: wt, root, cwd: wt }, DEFAULT_CONFIG), command).toMatchObject({ allow: false, reason: expect.stringMatching(/drive-relative/) });
    }
    expect(unplacedInCommand("cat < C:id_rsa", wt)).toBeDefined();
    for (const command of [`git fetch file:///${home.replaceAll("\\", "/")}/.ssh`, `git fetch file://${home.replaceAll("\\", "/")}/.ssh`]) {
      expect(pathInCommand(command, wt, judge), command).toBeDefined();
    }
  });
});
