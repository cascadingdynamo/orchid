import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialPath, DEFAULT_AGENT_SANDBOX, sandboxPlan, writeDeniedPath } from "../../src/authority/index.js";
import { credentialPaths } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { decidePermission, pathInCommand } from "../../src/supervisor/permissions.js";
import { appMenuDir, appMenuDirs, orchidPrivateDirs, orchidStateDir, orchidStateDirs, orchidUserDir, ownerUserDir, runningUserDirRecord } from "../../src/setup/user-paths.js";
import { defaultAccountDbPath } from "../../src/streams/account.js";
import { defaultJobsDbPath } from "../../src/jobs/queue.js";
import { dashboardLinkFile, launcherFile } from "../../src/dashboard-link.js";
import { orchidEnvFile, recordRunningUserDir } from "../../src/setup/env.js";
import { tempDir } from "../helpers.js";

const supported = { supported: true, missing: [] };
const realPlatform = process.platform;

afterEach(() => {
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", { value: realPlatform });
});

/** Puts the dashboard link and the secrets file in Orchid's folder, as the write side does. */
function seed(env: NodeJS.ProcessEnv): { link: string; secrets: string; dir: string } {
  const link = dashboardLinkFile(env);
  const secrets = orchidEnvFile(env);
  mkdirSync(path.dirname(link), { recursive: true });
  writeFileSync(link, "http://127.0.0.1:7420/?t=x\n");
  writeFileSync(secrets, "DISCORD_TOKEN=x\n");
  return { link, secrets, dir: path.dirname(link) };
}

function expectDenied(dir: string, files: string[], platform: NodeJS.Platform, env: NodeJS.ProcessEnv, reader: string) {
  const root = path.join(tempDir(), "proj");
  mkdirSync(root, { recursive: true });
  const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: os.homedir(), tmp: "/tmp", platform, support: supported, env });
  expect(plan.settings!.filesystem.denyRead).toContain(dir);
  // The literal ~/.config/orchid stays denied too.
  expect(plan.settings!.filesystem.denyRead).toContain(path.join(os.homedir(), ".config", "orchid"));
  const place = tempDir();
  for (const file of files) {
    expect(credentialPath(file)).toBe(dir);
    for (const command of [`${reader} ${file}`, `cat ${file}`]) {
      const d = decidePermission("Bash", { command }, { root: place, cwd: place, restricted: true }, DEFAULT_CONFIG);
      expect(d, command).toMatchObject({ allow: false });
      if (command.startsWith("cat")) expect((d as { reason?: string }).reason, command).toContain("credentials");
    }
    const r = decidePermission("Read", { file_path: file }, { root: place, cwd: place }, DEFAULT_CONFIG);
    expect(r).toMatchObject({ allow: false });
    expect((r as { reason?: string }).reason).toContain("credentials");
  }
}

describe("Orchid's private user folder is one place, on both the write and the deny side", () => {
  it("is ~/.config/orchid, $XDG_CONFIG_HOME/orchid, or %APPDATA%\\orchid on Windows; the deny side keeps the literal too", () => {
    const home = "/h";
    expect(orchidUserDir({}, "linux", home)).toBe(path.join(home, ".config", "orchid"));
    expect(orchidUserDir({ XDG_CONFIG_HOME: "/x" }, "linux", home)).toBe(path.join("/x", "orchid"));
    expect(orchidUserDir({ APPDATA: "/a" }, "win32", home)).toBe(path.join("/a", "orchid"));
    expect(orchidPrivateDirs({ XDG_CONFIG_HOME: "/x" }, home)).toEqual([path.join(home, ".config", "orchid"), path.join("/x", "orchid")]);
    expect(orchidPrivateDirs({ APPDATA: "/a" }, home)).toEqual([path.join(home, ".config", "orchid"), path.join("/a", "orchid")]);
    expect(orchidPrivateDirs({}, home)).toEqual([path.join(home, ".config", "orchid")]);
    // Whatever the platform, the folder the write side picks is one the deny side covers.
    for (const platform of ["linux", "win32", "darwin"] as const) {
      for (const env of [{}, { XDG_CONFIG_HOME: "/x" }, { APPDATA: "/a" }, { XDG_CONFIG_HOME: "/x", APPDATA: "/a" }]) {
        expect(orchidPrivateDirs(env, home)).toContain(orchidUserDir(env, platform, home));
      }
    }
  });

  it("with XDG_CONFIG_HOME set, the link file and the secrets file are denied to the sandbox, restricted Bash and Read", () => {
    const xdg = tempDir();
    vi.stubEnv("XDG_CONFIG_HOME", xdg);
    const env = { XDG_CONFIG_HOME: xdg };
    const { link, secrets, dir } = seed(env);
    expect(dir).toBe(path.join(xdg, "orchid"));
    expectDenied(dir, [link, secrets], "linux", env, "head -1");
  });

  it("judges a private file named through $XDG_CONFIG_HOME or ${XDG_CONFIG_HOME} too", () => {
    const xdg = tempDir();
    vi.stubEnv("XDG_CONFIG_HOME", xdg);
    seed({ XDG_CONFIG_HOME: xdg });
    const place = tempDir();
    for (const command of ["cat $XDG_CONFIG_HOME/orchid/env", "cat ${XDG_CONFIG_HOME}/orchid/dashboard-link", "head -1 < \"$XDG_CONFIG_HOME/orchid/env\""]) {
      // Refused before it runs (judgeBash refuses an expansion), and the credential check names it on its own too.
      expect(decidePermission("Bash", { command }, { root: place, cwd: place, restricted: true }, DEFAULT_CONFIG), command).toMatchObject({ allow: false });
      expect(pathInCommand(command, place, (p) => credentialPath(p)), command).toBeDefined();
    }
    expect(pathInCommand("cat $XDG_CONFIG_HOME/other/x", place, (p) => credentialPath(p))).toBeUndefined();
    // Bash expands `$XDG_CONFIG_HOME` before a prefix assignment applies, so only Orchid's own value counts.
    expect(pathInCommand(`XDG_CONFIG_HOME=${tempDir()} cat $XDG_CONFIG_HOME/orchid/env`, place, (p) => credentialPath(p))).toBeDefined();
  });

  it("on Windows, %APPDATA%\\orchid is denied the same way (type and cat refused, Read refused)", () => {
    const appdata = tempDir();
    vi.stubEnv("APPDATA", appdata);
    vi.stubEnv("XDG_CONFIG_HOME", "");
    const env = { APPDATA: appdata };
    // The write side, as on Windows. The deny side does not depend on the platform (orchidPrivateDirs),
    // and its shell walker reads paths in the real platform's form, so it is judged as it runs here;
    // CI's Windows job runs this test natively too.
    Object.defineProperty(process, "platform", { value: "win32" });
    const { link, secrets, dir } = seed(env);
    Object.defineProperty(process, "platform", { value: realPlatform });
    expect(dir).toBe(path.join(appdata, "orchid"));
    expectDenied(dir, [link, secrets], "win32", env, "type");
  });
});

describe("the app-menu folder, where the dashboard launcher lives, is closed to agents' writes", () => {
  it("is ~/.local/share/applications and $XDG_DATA_HOME/applications, shared with the launcher's own path", () => {
    const data = tempDir();
    const home = "/h";
    expect(appMenuDirs({ XDG_DATA_HOME: data }, home)).toEqual([path.join(home, ".local", "share", "applications"), path.join(data, "applications")]);
    expect(path.dirname(launcherFile({ XDG_DATA_HOME: data }, home))).toBe(path.join(data, "applications"));
  });

  it("is in the sandbox's write-deny list and refused to Write/Edit and to Bash, restricted mode included", () => {
    const data = tempDir();
    vi.stubEnv("XDG_DATA_HOME", data);
    const root = path.join(tempDir(), "proj");
    mkdirSync(root, { recursive: true });
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: os.homedir(), tmp: "/tmp", platform: "linux", support: supported, env: { XDG_DATA_HOME: data } });
    expect(plan.settings!.filesystem.denyWrite).toEqual(expect.arrayContaining([path.join(data, "applications"), path.join(os.homedir(), ".local", "share", "applications")]));
    const entry = launcherFile({ XDG_DATA_HOME: data });
    const home = path.join(os.homedir(), ".local", "share", "applications", "orchid-dashboard.desktop");
    expect(writeDeniedPath(entry)).toBe(path.join(data, "applications"));
    expect(writeDeniedPath(home)).toBe(path.join(os.homedir(), ".local", "share", "applications"));
    const place = tempDir();
    for (const file of [entry, home]) {
      for (const tool of ["Write", "Edit"]) {
        const d = decidePermission(tool, { file_path: file, content: "x", old_string: "a", new_string: "b" }, { root: place, cwd: place }, DEFAULT_CONFIG);
        expect(d, `${tool} ${file}`).toMatchObject({ allow: false });
        expect((d as { reason?: string }).reason, `${tool} ${file}`).toContain("app menu");
      }
      for (const command of [`cat ${file}`, `echo x > ${file}`]) {
        expect(decidePermission("Bash", { command }, { agentId: "w", worktree: place, root: place, cwd: place, restricted: true }, DEFAULT_CONFIG), command).toMatchObject({ allow: false });
      }
      const d = decidePermission("Bash", { command: `cat ${file}` }, { root: place, cwd: place, restricted: true }, DEFAULT_CONFIG);
      expect((d as { reason?: string }).reason).toContain("app menu");
    }
  });
});

describe("relative folders in the environment are ignored, as the XDG spec says (#188)", () => {
  it("on the write side and the deny side alike", () => {
    const home = "/h";
    const rel = { XDG_CONFIG_HOME: "conf", XDG_STATE_HOME: "./state", XDG_DATA_HOME: "data", APPDATA: "appdata", LOCALAPPDATA: "local" };
    expect(orchidUserDir(rel, "linux", home)).toBe(path.join(home, ".config", "orchid"));
    expect(orchidUserDir(rel, "win32", home)).toBe(path.join(home, ".config", "orchid"));
    expect(orchidPrivateDirs(rel, home)).toEqual([path.join(home, ".config", "orchid")]);
    expect(orchidStateDir(rel, "linux", home)).toBe(path.join(home, ".local", "state", "orchid"));
    expect(orchidStateDir(rel, "win32", home)).toBe(path.join(home, ".local", "state", "orchid"));
    expect(orchidStateDirs(rel, home)).toEqual([path.join(home, ".local", "state", "orchid")]);
    expect(appMenuDir(rel, home)).toBe(path.join(home, ".local", "share", "applications"));
    expect(appMenuDirs(rel, home)).toEqual([path.join(home, ".local", "share", "applications")]);
    expect(orchidEnvFile({ ORCHID_ENV_FILE: "secrets.env" })).toBe(path.join(orchidUserDir({}), ".env"));
  });
});

describe("the folder the running Orchid uses (#188)", () => {
  it("is recorded in the default folder, which every deny list holds, and the owner's commands use it", () => {
    const home = tempDir();
    const service = { XDG_CONFIG_HOME: path.join(tempDir(), "service-config") };
    const shell = { XDG_CONFIG_HOME: path.join(tempDir(), "shell-config") };
    // Nothing recorded: the shell's own folder.
    expect(ownerUserDir(shell, "linux", home)).toBe(orchidUserDir(shell, "linux", home));
    recordRunningUserDir(service, "linux", home);
    expect(runningUserDirRecord(home)).toBe(path.join(home, ".config", "orchid", "running-dir"));
    for (const env of [{}, service, shell]) expect(orchidPrivateDirs(env, home)).toContain(path.dirname(runningUserDirRecord(home)));
    expect(ownerUserDir(shell, "linux", home)).toBe(orchidUserDir(service, "linux", home));
    // The service denies the folder it recorded.
    expect(orchidPrivateDirs(service, home)).toContain(ownerUserDir(shell, "linux", home));
  });

  it("ignores a record that is not one absolute path", () => {
    const home = tempDir();
    for (const text of ["relative/orchid\n", "", "/a\n/b\n"]) {
      mkdirSync(path.dirname(runningUserDirRecord(home)), { recursive: true });
      writeFileSync(runningUserDirRecord(home), text);
      expect(ownerUserDir({}, "linux", home), JSON.stringify(text)).toBe(orchidUserDir({}, "linux", home));
    }
  });
});

describe("a secrets file at a custom path (#80)", () => {
  it("is denied to agents like Orchid's folder", () => {
    const file = path.join(tempDir(), "elsewhere", "orchid.env");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "ORCHID_GITHUB_TOKEN=github_pat_FAKE_for_tests_only\n");
    const env = { ...process.env, ORCHID_ENV_FILE: file };
    expect(credentialPaths(env)).toContain(file);
    expect(credentialPath(file, [], os.homedir(), [], env)).toBe(file);
    const root = path.join(tempDir(), "proj");
    mkdirSync(root, { recursive: true });
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: os.homedir(), tmp: "/tmp", platform: "linux", support: supported, env });
    expect(plan.settings!.filesystem.denyRead).toContain(file);
  });

  // #188: the secrets file is written under a temp name beside it, and its folder made private: the folder is denied too.
  it("denies its folder, where the secrets file is written under a temp name first", () => {
    const file = path.join(tempDir(), "elsewhere", "orchid.env");
    const env = { ...process.env, ORCHID_ENV_FILE: file };
    expect(credentialPaths(env)).toContain(path.dirname(file));
    const tmp = path.join(path.dirname(file), ".orchid.env.0123456789abcdef01234567.tmp");
    expect(credentialPath(tmp, [], os.homedir(), [], env)).toBe(path.dirname(file));
    const root = path.join(tempDir(), "proj");
    mkdirSync(root, { recursive: true });
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: os.homedir(), tmp: "/tmp", platform: "linux", support: supported, env });
    expect(plan.settings!.filesystem.denyRead).toContain(path.dirname(file));
  });
});

/** Read, and Bash `cat` in both modes, refused for both roles; the sandbox plan denies the file. */
function expectHidden(file: string, env: NodeJS.ProcessEnv) {
  const root = path.join(tempDir(), "proj");
  mkdirSync(root, { recursive: true });
  const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: os.homedir(), tmp: "/tmp", platform: "linux", support: supported, env });
  expect(plan.settings!.filesystem.denyRead.some((d) => file === d || file.startsWith(d + path.sep)), file).toBe(true);
  const place = tempDir();
  const roles = { orchestrator: { root: place, cwd: place }, worker: { agentId: "w", worktree: place, root: place, cwd: place } };
  for (const [role, ctx] of Object.entries(roles)) {
    const r = decidePermission("Read", { file_path: file }, ctx, DEFAULT_CONFIG);
    expect(r, `${role} Read ${file}`).toMatchObject({ allow: false });
    for (const restricted of [false, true]) {
      const d = decidePermission("Bash", { command: `cat ${file}` }, { ...ctx, restricted }, DEFAULT_CONFIG);
      expect(d, `${role} cat ${file} (restricted: ${restricted})`).toMatchObject({ allow: false });
      expect((d as { reason?: string }).reason).toContain(file);
    }
  }
}

describe("the account database at a custom path (#221)", () => {
  it("is hidden from agents with its SQLite side files, wherever ORCHID_ACCOUNT_DB puts it", () => {
    const file = path.join(tempDir(), "elsewhere", "account.db");
    mkdirSync(path.dirname(file), { recursive: true });
    for (const f of [file, `${file}-wal`, `${file}-shm`]) writeFileSync(f, "");
    vi.stubEnv("ORCHID_ACCOUNT_DB", file);
    const env = { ...process.env };
    // The file the product opens is the one hidden.
    expect(defaultAccountDbPath(env)).toBe(file);
    expect(credentialPaths(env)).toEqual(expect.arrayContaining([file, `${file}-wal`, `${file}-shm`, `${file}-journal`]));
    for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) expectHidden(f, env);
    // A folder beside it stays readable: only the database is hidden, not its folder.
    expect(credentialPath(path.join(path.dirname(file), "notes.txt"), [], os.homedir(), [], env)).toBeUndefined();
  });

  it("the default account database stays hidden, to the Read tool and the shell too", () => {
    vi.stubEnv("ORCHID_ACCOUNT_DB", "");
    vi.stubEnv("XDG_STATE_HOME", "");
    const file = defaultAccountDbPath({});
    expect(file).toBe(path.join(os.homedir(), ".local", "state", "orchid", "account.db"));
    expectHidden(file, {});
    expectHidden(`${file}-wal`, {});
  });

  it("follows XDG_STATE_HOME and %LOCALAPPDATA%, where the machine state goes then", () => {
    const xdg = tempDir();
    vi.stubEnv("XDG_STATE_HOME", xdg);
    expect(defaultAccountDbPath({ XDG_STATE_HOME: xdg })).toBe(path.join(xdg, "orchid", "account.db"));
    expectHidden(path.join(xdg, "orchid", "account.db"), { XDG_STATE_HOME: xdg });
    expectHidden(path.join(xdg, "orchid", "update.json"), { XDG_STATE_HOME: xdg });
    vi.stubEnv("XDG_STATE_HOME", "");
    const local = tempDir();
    vi.stubEnv("LOCALAPPDATA", local);
    expect(orchidStateDirs({ LOCALAPPDATA: local })).toContain(path.join(local, "orchid"));
    expectHidden(path.join(local, "orchid", "jobs.db"), { LOCALAPPDATA: local });
  });
});

describe("the job queue at a custom path (#221)", () => {
  it("is hidden like the account database", () => {
    const file = path.join(tempDir(), "q", "jobs.db");
    mkdirSync(path.dirname(file), { recursive: true });
    vi.stubEnv("ORCHID_JOBS_DB", file);
    const env = { ...process.env };
    expect(defaultJobsDbPath(env)).toBe(file);
    for (const f of [file, `${file}-wal`]) expectHidden(f, env);
  });
});
