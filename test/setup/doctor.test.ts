import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { formatChecks, loadedChecks, runSteps, wslStep, machineChecks, envFileCheck, recommendTestSlots, runDoctor, userDirCheck } from "../../src/setup/doctor.js";
import { recordRunningUserDir } from "../../src/setup/env.js";
import { runningUserDirRecord } from "../../src/setup/user-paths.js";
import type { Shell } from "../../src/update/update.js";
import { tempDir, tempRepo, testEnv, NO_SUCH_PID } from "../helpers.js";

/** A machine with node, git, orchid, a logged-in claude and gh (copied from setup.test.ts). */
function fakeShell(overrides: Partial<Record<string, { code: number; stdout: string; stderr?: string }>> = {}): Shell {
  return {
    run(cmd, args) {
      // Doctor looks programs up with `where` on Windows; the overrides name the lookup `which`.
      const key = `${cmd === "where" ? "which" : path.basename(cmd)} ${args.join(" ")}`;
      const hit = Object.entries(overrides).find(([k]) => key.startsWith(k))?.[1];
      if (hit) return { stderr: "", ...hit };
      if (cmd === "which" || cmd === "where") return { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (key === "git --version") return { code: 0, stdout: "git version 2.47.1\n", stderr: "" };
      if (key === "claude --version") return { code: 0, stdout: "2.1.211 (Claude Code)\n", stderr: "" };
      if (key === "claude auth status") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

function repoWithConfig(config: object) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
  return repo;
}

const env = () => ({ ORCHID_ENV_FILE: path.join(tempDir(), ".env") });

describe("orchid doctor and the strict command checks (#598)", () => {
  it.skipIf(process.platform === "win32")("says in one line why sandboxed workers are still held to workerBash", () => {
    const home = tempDir();
    const at = (config: object) => runDoctor({ root: repoWithConfig(config), env: env(), shell: fakeShell(), home, platform: "linux" }).filter((c) => c.name === "Worker commands");
    // v0.6.2's list, as an older `orchid init` wrote it.
    const listed = ["git", "npm", "npx", "node", "pnpm", "yarn", "pytest", "python", "python3", "make"];
    expect(at({ workerBash: listed })).toEqual([]);
    mkdirSync(path.join(home, ".claude"));
    for (const f of ["settings.json", "remote-settings.json"]) writeFileSync(path.join(home, ".claude", f), JSON.stringify({ sandbox: { excludedCommands: ["docker *"] } }));
    expect(at({ workerBash: listed.slice(1) })).toMatchObject([{ level: "warn", detail: expect.stringMatching(/[/]settings\.json sets sandbox\.excludedCommands.*remote-settings\.json.*workerBash lacks git/) }]);
  });
});

describe("orchid doctor and git's version", () => {
  it("warns, never blocks, on a git older than 2.45.1, which fetches missing objects despite GIT_NO_LAZY_FETCH", () => {
    const at = (v: string) => machineChecks({ root: repoWithConfig({}), env: env(), shell: fakeShell({ "git --version": { code: 0, stdout: `git version ${v}\n` } }) }).find((c) => c.name === "git");
    for (const v of ["2.45.0", "2.39.5", "2.44.2.windows.1"]) expect(at(v), v).toMatchObject({ level: "warn", detail: expect.stringContaining("2.45.1"), fix: expect.any(String) });
    for (const v of ["2.45.1", "2.46.0", "3.0.0", "2.55.0.windows.1"]) expect(at(v), v).toMatchObject({ level: "ok" });
    expect(at("2.45.0")?.blocking).toBeFalsy();
  });
});

describe("orchid doctor and the project config", () => {
  it("reports a bad config on its own line, once, and leaves the login check alone", () => {
    const repo = repoWithConfig({ contextThreshold: 5 });
    const checks = runDoctor({ root: repo, env: env(), shell: fakeShell(), home: tempDir() });
    const config = checks.filter((c) => c.detail.includes("contextThreshold must be between 0 and 1"));
    expect(config).toHaveLength(1);
    expect(config[0]).toMatchObject({ name: "Config", level: "fail", fix: expect.stringContaining("orchid.config.json") });
    expect(checks.find((c) => c.name === "Claude login")).toMatchObject({ level: "ok" });
    expect(checks.find((c) => c.name === "Claude Code")).toMatchObject({ level: "ok" });
  });

  it("machine checks alone still name the bad config, not the login", () => {
    const checks = machineChecks({ root: repoWithConfig({ maxStreams: -1 }), env: env(), shell: fakeShell() });
    expect(checks.find((c) => c.name === "Config")).toMatchObject({ level: "fail", detail: expect.stringContaining("maxStreams") });
    expect(checks.find((c) => c.name === "Claude login")?.level).toBe("ok");
  });

  it("reports an unreadable `claude auth status` as a login problem, with a good config", () => {
    const repo = repoWithConfig({});
    const checks = runDoctor({ root: repo, env: env(), shell: fakeShell({ "claude auth status": { code: 1, stdout: "not json" } }), home: tempDir() });
    expect(checks.find((c) => c.name === "Claude login")).toMatchObject({ level: "fail", detail: "could not read `claude auth status`" });
    expect(checks.find((c) => c.name === "Config")).toBeUndefined();
    expect(checks.find((c) => c.name === "Project")).toMatchObject({ level: "ok" });
  });

  it("orchid setup stops cleanly on a bad config, before writing anything", async () => {
    const repo = repoWithConfig({ maxStreams: -1 });
    const files = () => readdirSync(repo, { recursive: true }).map(String).filter((f) => f !== ".git" && !f.startsWith(`.git${path.sep}`)).sort();
    const before = files();
    const out: string[] = [];
    const code = await runCli(["setup", "--yes", "--no-plugin-install"], { cwd: repo, env: env(), out: (s) => out.push(s), err: (s) => out.push(s), shell: fakeShell(), echoRuns: false });
    const text = out.join("\n");
    expect(code).toBe(1);
    expect(text).toContain("✗ Config: orchid.config.json: maxStreams must be a whole number of 0 or more");
    expect(text).toContain("✓ Claude login");
    expect(text).toContain("Still to do:\n  - Fix Config (marked ✗ above).");
    expect(files()).toEqual(before);
  });

  it("uses a good config for the login check (allowApiBilling)", () => {
    const shell = fakeShell({ "claude auth status": { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) } });
    expect(machineChecks({ root: repoWithConfig({ allowApiBilling: true }), env: env(), shell }).find((c) => c.name === "Claude login")?.level).toBe("ok");
    expect(machineChecks({ root: repoWithConfig({}), env: env(), shell }).find((c) => c.name === "Claude login")?.level).toBe("fail");
  });

  it("with allowApiBilling and an API key in the environment, no subscription login is needed (#223)", () => {
    // The real CLI exits 1 when logged out, with its answer on stdout (2.1.341, #489).
    const shell = fakeShell({ "claude auth status": { code: 1, stdout: JSON.stringify({ loggedIn: false }) } });
    // A fake key: only its presence counts.
    const withKey = { ...env(), ANTHROPIC_API_KEY: "fake-key" };
    const ok = machineChecks({ root: repoWithConfig({ allowApiBilling: true, apiBudget: { monthlyUsd: 10 } }), env: withKey, shell }).find((c) => c.name === "Claude login");
    expect(ok).toMatchObject({ level: "ok", detail: expect.stringContaining("API billing") });
    expect(ok!.detail).not.toContain("fake-key");
    expect(machineChecks({ root: repoWithConfig({ allowApiBilling: true }), env: env(), shell }).find((c) => c.name === "Claude login")?.level).toBe("fail");
    expect(machineChecks({ root: repoWithConfig({}), env: withKey, shell }).find((c) => c.name === "Claude login")?.level).toBe("fail");
    // An empty variable is no key: the login check fails and never says the sessions use it.
    for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      const empty = machineChecks({ root: repoWithConfig({ allowApiBilling: true, apiBudget: { monthlyUsd: 10 } }), env: { ...env(), [k]: "" }, shell }).find((c) => c.name === "Claude login");
      expect(empty, k).toMatchObject({ level: "fail", detail: expect.stringContaining("not logged in") });
      expect(empty!.detail, k).not.toContain("sessions use the API key");
    }
  });
});

describe("orchid doctor's login check", () => {
  it("asks `claude auth status` without the API key variables, so it reports the subscription login (#20)", () => {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const base = fakeShell();
    const shell: Shell = {
      run(cmd, args, cwd, runEnv) {
        if (path.basename(cmd) === "claude" && args.join(" ") === "auth status") seen.push(runEnv);
        return base.run(cmd, args, cwd, runEnv);
      },
    };
    const logins = { ORCHID_GITHUB_TOKEN: "f", GH_TOKEN: "f", GITHUB_TOKEN: "f", GH_ENTERPRISE_TOKEN: "f", GITHUB_ENTERPRISE_TOKEN: "f", DISCORD_TOKEN: "f", NTFY_URL: "f" };
    runDoctor({ env: { ...env(), PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-x", ANTHROPIC_AUTH_TOKEN: "t", ...logins }, shell, home: tempDir() });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ PATH: "/usr/bin" });
    expect(seen[0]).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(seen[0]).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    // Nor Orchid's secrets (#80): claude is not a forge CLI.
    for (const k of Object.keys(logins)) expect(seen[0], k).not.toHaveProperty(k);
  });
});

describe("orchid doctor and worktreeSetup (#44)", () => {
  const setupCheck = (config: object, lockfile?: string) => {
    const repo = repoWithConfig(config);
    if (lockfile) writeFileSync(path.join(repo, lockfile), "{}\n");
    return runDoctor({ root: repo, env: env(), shell: fakeShell(), home: tempDir() }).find((c) => c.name === "Worktree setup");
  };

  it("suggests the lockfile's install when the key is unset", () => {
    expect(setupCheck({}, "package-lock.json")).toMatchObject({ level: "warn", detail: expect.stringContaining("package-lock.json"), fix: expect.stringContaining('"worktreeSetup": ["npm ci"]') });
    expect(setupCheck({}, "pnpm-lock.yaml")?.fix).toContain('"worktreeSetup": ["pnpm install --frozen-lockfile"]');
  });

  it("stays quiet without a lockfile, and when the owner set the key, even to []", () => {
    expect(setupCheck({})).toBeUndefined();
    expect(setupCheck({ worktreeSetup: [] }, "package-lock.json")).toBeUndefined();
    expect(setupCheck({ worktreeSetup: ["npm ci"] }, "package-lock.json")).toMatchObject({ level: "ok", detail: expect.stringContaining("npm ci") });
  });
});

describe("which failed checks stop orchid setup (#40)", () => {
  it("is a flag on each Check: prerequisites block, optional or later-fixable items do not", () => {
    const missing = { code: 1, stdout: "" };
    const shell = fakeShell({ "which orchid": missing, "which bwrap": missing, "which socat": missing, "git --version": missing, "claude auth status": { code: 0, stdout: "not json" } });
    const checks = machineChecks({ root: repoWithConfig({ maxStreams: -1 }), env: { ...env(), DISCORD_TOKEN: "x" }, shell, nodeVersion: "v20.0.0", platform: "linux" });
    const blocking = (name: string) => checks.find((c) => c.name === name)?.blocking;
    for (const name of ["Config", "Node.js", "git", "Claude login"]) expect(blocking(name), name).toBe(true);
    for (const name of ["orchid on PATH", "Agent sandbox", "Discord"]) expect(blocking(name), name).toBeFalsy();
    const noClaude = machineChecks({ env: env(), shell: fakeShell({ "which claude": missing }) });
    expect(noClaude.find((c) => c.name === "Claude Code")).toMatchObject({ level: "fail", blocking: true });
  });

  it("blocks on a Claude Code older than claudeCode.minVersion, and on a login problem", () => {
    const old = machineChecks({ root: repoWithConfig({ claudeCode: { minVersion: "9.0.0" } }), env: env(), shell: fakeShell() });
    expect(old.find((c) => c.name === "Claude Code")).toMatchObject({ level: "fail", blocking: true, detail: expect.stringContaining("older than the minimum 9.0.0") });
    const apiKey = fakeShell({ "claude auth status": { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) } });
    const login = machineChecks({ root: repoWithConfig({}), env: env(), shell: apiKey });
    expect(login.find((c) => c.name === "Claude login")).toMatchObject({ level: "fail", blocking: true, detail: expect.stringContaining("API key") });
  });
});

describe("orchid doctor's test-slot recommendation (#150)", () => {
  it("recommends test slots from CPU threads and memory, with its reason, as a heuristic", () => {
    expect(recommendTestSlots(8, 16 * 1024)).toEqual({ slots: 3, reason: "8 CPU threads, 16 GB: 3 test slots" });
    expect(recommendTestSlots(4, 8 * 1024).slots).toBe(1);
    expect(recommendTestSlots(32, 64 * 1024).slots).toBe(15);
    expect(recommendTestSlots(16, 128 * 1024).slots).toBe(8);
    const check = machineChecks({ root: repoWithConfig({ pools: { test: 2 } }), env: env(), shell: fakeShell(), threads: 8, totalMb: 16 * 1024 }).find((c) => c.name === "Test slots");
    expect(check?.detail).toContain("8 CPU threads, 16 GB: 3 test slots recommended (a heuristic");
    expect(check?.detail).toContain("pools.test is 2");
  });
});

describe("orchid doctor's GitHub login check (#80)", () => {
  const FAKE = "github_pat_FAKE_for_tests_only";
  /** A shell whose `gh api repos/o/r` answers `permissions`, recording the environment gh got. */
  function ghShell(permissions: object | undefined) {
    const seen: (NodeJS.ProcessEnv | undefined)[] = [];
    const base = fakeShell();
    const shell: Shell = {
      run(cmd, args, cwd, e) {
        if (path.basename(cmd) === "gh" && args[0] === "api") {
          seen.push(e);
          return permissions ? { code: 0, stdout: JSON.stringify(permissions), stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
        }
        return base.run(cmd, args, cwd, e);
      },
    };
    return { shell, seen };
  }
  const project = () => repoWithConfig({ github: { repo: "o/r" } });
  const withToken = () => {
    const file = path.join(tempDir(), ".env");
    writeFileSync(file, `ORCHID_GITHUB_TOKEN=${FAKE}\n`);
    return { ORCHID_ENV_FILE: file };
  };
  const line = (checks: ReturnType<typeof runDoctor>) => checks.filter((c) => c.name === "GitHub login");

  it("warns when the login in use is an admin of the repo, naming the secrets file", () => {
    const e = withToken();
    const { shell, seen } = ghShell({ admin: true, push: true, pull: true });
    const checks = line(runDoctor({ root: project(), env: e, shell, home: tempDir() }));
    expect(checks).toEqual([
      {
        name: "GitHub login",
        level: "warn",
        detail: `Orchid's GitHub login can change repo settings and delete the repo; create a fine-grained token for this repo only (contents, pull requests, issues: read and write) and put it in ${e.ORCHID_ENV_FILE} as ORCHID_GITHUB_TOKEN.`,
      },
    ]);
    // gh was asked with the token, in its environment only.
    expect(seen[0]?.GH_TOKEN).toBe(FAKE);
    expect(formatChecks(checks)).toContain(e.ORCHID_ENV_FILE);
    expect(formatChecks(checks)).not.toContain(FAKE);
  });

  it("is quiet about a token that is not an admin", () => {
    const { shell } = ghShell({ admin: false, maintain: false, push: true, pull: true });
    expect(line(runDoctor({ root: project(), env: withToken(), shell, home: tempDir() }))).toMatchObject([{ level: "ok", detail: expect.stringContaining("no admin rights on o/r") }]);
  });

  it("recommends a narrow token in one line when none is set, and warns on an admin gh login", () => {
    const plain = ghShell({ admin: false, push: true });
    const none = line(runDoctor({ root: project(), env: env(), shell: plain.shell, home: tempDir() }));
    expect(none).toHaveLength(1);
    expect(none[0]).toMatchObject({ level: "warn", detail: expect.stringContaining("a fine-grained token for this repo only is recommended") });
    expect(plain.seen[0]?.GH_TOKEN).toBeUndefined();
    const admin = line(runDoctor({ root: project(), env: env(), shell: ghShell({ admin: true }).shell, home: tempDir() }));
    expect(admin).toMatchObject([{ level: "warn", detail: expect.stringMatching(/^Orchid's GitHub login can change repo settings and delete the repo/) }]);
  });

  it("says when the token cannot read the repo, and says nothing off GitHub", () => {
    const { shell } = ghShell(undefined);
    expect(line(runDoctor({ root: project(), env: withToken(), shell, home: tempDir() }))).toMatchObject([{ level: "warn", detail: expect.stringContaining("HTTP 401") }]);
    const gitlab = repoWithConfig({ github: { repo: "o/r" }, forge: { kind: "gitlab", host: "gitlab.example.com" } });
    expect(line(runDoctor({ root: gitlab, env: withToken(), shell, home: tempDir() }))).toEqual([]);
  });
});

describe("orchid doctor's API budget check (#142)", () => {
  const apiLogin = () => fakeShell({ "claude auth status": { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) } });
  const find = (config: object, shell = apiLogin(), extra: Record<string, string> = {}) => machineChecks({ root: repoWithConfig(config), env: { ...env(), ...extra }, shell });

  it("reports API billing's budget, and warns when none is set", () => {
    expect(find({ allowApiBilling: true }).find((c) => c.name === "API budget")).toMatchObject({ level: "warn", detail: "API billing is on and no budget is set, so Orchid spends nothing" });
    expect(find({ allowApiBilling: true, apiBudget: { monthlyUsd: 50, accountMonthlyUsd: 100 } }).find((c) => c.name === "API budget")).toMatchObject({ level: "ok", detail: "$50 a month for this project, $100 for all projects together" });
    expect(find({ allowApiBilling: true }).find((c) => c.name === "Claude login")?.detail).toBe("api_key (API billing)");
    // An API key in the environment bills the API too, whatever the login.
    expect(find({ allowApiBilling: true }, fakeShell(), { ANTHROPIC_API_KEY: "x" }).find((c) => c.name === "API budget")?.level).toBe("warn");
  });

  it("says nothing about a budget on a subscription", () => {
    expect(find({ allowApiBilling: true }, fakeShell()).find((c) => c.name === "API budget")).toBeUndefined();
    expect(find({}, fakeShell(), { ANTHROPIC_API_KEY: "x" }).find((c) => c.name === "API budget")).toBeUndefined();
  });
});

// #188: the owner's shell and the service can disagree on XDG_CONFIG_HOME; then `orchid setup` here
// writes a secrets file the running Orchid neither reads nor hides from its agents.
describe("Orchid's folder in this shell and in the running Orchid", () => {
  it("warns when they differ, and says nothing when they agree or nothing is recorded", () => {
    const home = tempDir();
    // The service sets no XDG_CONFIG_HOME, the shell does (in a shell profile, say).
    const service = {};
    const shell = { XDG_CONFIG_HOME: path.join(tempDir(), "shell") };
    expect(userDirCheck(shell, "linux", home)).toBeUndefined();
    recordRunningUserDir(service, "linux", home);
    expect(userDirCheck(service, "linux", home)).toBeUndefined();
    const c = userDirCheck(shell, "linux", home)!;
    expect(c).toMatchObject({ name: "Orchid's folder", level: "warn" });
    expect(c.detail).toContain(path.join(home, ".config", "orchid"));
    expect(c.detail).toContain(path.join(shell.XDG_CONFIG_HOME, "orchid"));
    expect(c.fix).toContain("XDG_CONFIG_HOME");
  });

  // #303: a record Orchid does not trust, or one its Orchid left behind, is ignored; the doctor says so.
  it.runIf(process.platform !== "win32")("warns when the record is not to be trusted", () => {
    const home = tempDir();
    recordRunningUserDir({}, "linux", home);
    chmodSync(runningUserDirRecord({}, "linux", home), 0o666);
    const c = userDirCheck({}, "linux", home)!;
    expect(c).toMatchObject({ name: "Orchid's folder", level: "warn" });
    expect(c.detail).toContain("ignores");
    expect(c.detail).toContain("open to other users");
    expect(c.fix).toContain(runningUserDirRecord({}, "linux", home));
  });

  it("says when the record names an Orchid that is no longer running", () => {
    const home = tempDir();
    recordRunningUserDir({}, "linux", home);
    const file = runningUserDirRecord({}, "linux", home);
    const rec = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...rec, pid: NO_SUCH_PID }), { mode: 0o600 });
    const c = userDirCheck({}, "linux", home)!;
    expect(c).toMatchObject({ name: "Orchid's folder", level: "warn" });
    expect(c.detail).toContain("stale");
    expect(c.detail).toContain(String(NO_SUCH_PID));
  });
});

// #303: in a shared folder only the secrets file is denied, not its folder.
describe("where ORCHID_ENV_FILE is", () => {
  // The test folders are in the temp folder, which agents write: these places leave it out.
  const none = { reach: [], writeAreas: [] };

  it("warns when its folder is not its own, and says nothing for a folder of its own or the default", () => {
    const home = tempDir();
    expect(envFileCheck({}, home, none)).toBeUndefined();
    expect(envFileCheck({ ORCHID_ENV_FILE: path.join(tempDir(), "secrets", "orchid.env") }, home, none)).toBeUndefined();
    const populated = tempDir();
    writeFileSync(path.join(populated, "notes.txt"), "mine\n");
    // /etc is a Unix folder: on Windows it would name a folder on the current drive that is not there.
    const shared = [path.join(home, "orchid.env"), path.join(populated, "orchid.env"), ...(process.platform === "win32" ? [] : ["/etc/orchid.env"])];
    for (const file of shared) {
      const c = envFileCheck({ ORCHID_ENV_FILE: file }, home, none)!;
      expect(c, file).toMatchObject({ name: "Secrets file", level: "warn" });
      expect(c.detail).toContain(file);
      expect(c.fix).toBe("Put ORCHID_ENV_FILE in a folder of its own.");
    }
  });

  // #303 review, round 4 (N6): each warning says what is true of the folder, a missing one too.
  it("says why the folder is not the file's own, and that a missing one is missing", () => {
    const home = tempDir();
    const populated = tempDir();
    writeFileSync(path.join(populated, "notes.txt"), "mine\n");
    const shared = envFileCheck({ ORCHID_ENV_FILE: path.join(populated, "orchid.env") }, home, none)!;
    expect(shared.detail).toBe(`${path.join(populated, "orchid.env")} is in ${populated}, which holds other files too; agents are kept from the file, not from the folder`);
    expect(envFileCheck({ ORCHID_ENV_FILE: path.join(home, "orchid.env") }, home, none)!.detail).toContain("which is your home folder");
    // A folder that is not there, above a place agents reach.
    const missing = path.join(tempDir(), "absent");
    const project = path.join(missing, "project");
    const c = envFileCheck({ ORCHID_ENV_FILE: path.join(missing, "orchid.env") }, home, { reach: [project], writeAreas: [] })!;
    expect(c.detail).not.toContain("shares its folder");
    expect(c.detail).not.toContain("other files");
    expect(c.detail).toBe(`${missing}, the folder for ${path.join(missing, "orchid.env")}, is not there, and it would hold ${project}, which agents reach. Orchid won't make it; made by hand or by \`orchid setup\`, agents are kept from the file, not from the folder`);
  });

  // #303 review (N2): the doctor asks the rule the deny side asks, with the places the sandbox uses.
  it("warns exactly when the sandbox denies the file by name, not its folder", async () => {
    const { envFileDenies } = await import("../../src/setup/user-paths.js");
    const { agentPlaces } = await import("../../src/setup/doctor.js");
    const home = tempDir();
    const projects = tempDir();
    const root = path.join(projects, "p");
    mkdirSync(root);
    const places = { ...agentPlaces(root, undefined, home, path.join(tempDir(), "tmp")), writeAreas: [] };
    const config = path.join(home, ".config");
    mkdirSync(path.join(config, "git"), { recursive: true });
    const own = path.join(tempDir(), "own");
    for (const file of [path.join(projects, "orchid.env"), path.join(config, "orchid.env"), path.join(own, "orchid.env"), path.join(home, "orchid.env")]) {
      const env = { ORCHID_ENV_FILE: file };
      const folderDenied = envFileDenies(env, home, places.reach).includes(path.dirname(file));
      expect(Boolean(envFileCheck(env, home, places)), file).toBe(!folderDenied);
    }
  });

  // #303 review (N3): a rename of a folder above it carries the file out from under a name-only mask.
  it("warns when it is inside the worktrees, the temp folder or an extraWrite area", async () => {
    const { agentPlaces } = await import("../../src/setup/doctor.js");
    const { worktreesRoot } = await import("../../src/authority/sandbox.js");
    const home = tempDir();
    const root = path.join(tempDir(), "p");
    mkdirSync(root);
    const tmp = tempDir();
    const extra = tempDir();
    const places = agentPlaces(root, { agentSandbox: { extraWrite: [extra] } } as never, home, tmp);
    for (const file of [path.join(worktreesRoot(root), "s1", "keys", "orchid.env"), path.join(tmp, "x", "orchid.env"), path.join(extra, "orchid.env")]) {
      const c = envFileCheck({ ORCHID_ENV_FILE: file }, home, places)!;
      expect(c, file).toMatchObject({ name: "Secrets file", level: "warn" });
      expect(c.detail).toContain("rename");
    }
  });
});

describe("orchid doctor and what the last session loaded (#266)", () => {
  it("names each failed MCP server and each plugin error on its own line", () => {
    const repo = repoWithConfig({});
    const loaded = {
      session: "s1",
      at: "2026-12-08T10:00:00.000Z",
      skills: [],
      plugins: [],
      mcpServers: [{ name: "docs", status: "connected" }, { name: "tracker", status: "failed" }, { name: "wiki", status: "needs-auth" }],
      pluginErrors: [{ plugin: "broken@official", type: "path-not-found", message: "folder missing" }],
    };
    const checks = runDoctor({ root: repo, env: env(), shell: fakeShell(), home: tempDir(), loaded });
    expect(checks.filter((c) => c.name.startsWith("MCP server"))).toEqual([expect.objectContaining({ name: "MCP server tracker", level: "warn", detail: expect.stringContaining("failed") })]);
    expect(checks.filter((c) => c.name.startsWith("Plugin "))).toEqual([expect.objectContaining({ name: "Plugin broken@official", level: "warn", detail: expect.stringContaining("folder missing") })]);
    expect(runDoctor({ root: repo, env: env(), shell: fakeShell(), home: tempDir() }).some((c) => c.name.startsWith("MCP server"))).toBe(false);
  });

  it("prints claude mcp get as a command for a plain server name, and only an instruction for any other", () => {
    const at = "2026-12-08T10:00:00.000Z";
    const fix = (name: string) => loadedChecks({ session: "s1", at, skills: [], plugins: [], mcpServers: [{ name, status: "failed" }], pluginErrors: [] })[0]!.fix!;
    expect(fix("tracker")).toBe("Check the server with `claude mcp get tracker` or with `/mcp` in a claude session.");
    expect(fix("my server; rm -rf ~")).toBe("Check the server with `claude mcp get NAME` with NAME replaced by \"my server; rm -rf ~\" (quoted the way your shell needs) or with `/mcp` in a claude session.");
  });
});

describe("Windows launchers on the Linux path (#551)", () => {
  const mixed = fakeShell(Object.fromEntries(["node", "npm", "claude", "orchid"].map((name) => [
    "which " + name, { code: 0, stdout: "/mnt/c/Program Files/" + name + "\n/usr/bin/" + name + "\n" },
  ])));
  const wsl = () => ({ env: { ...env(), WSL_DISTRO_NAME: "Ubuntu" }, shell: mixed, platform: "linux" as const });

  it("warns for each first match and affected project while accepting a Linux install and other mounts", () => {
    const o = wsl();
    const checks = machineChecks(o).filter(c => c.name === "WSL");
    expect(checks.map(c => c.detail.split(" ")[0])).toEqual(["node", "npm", "claude", "orchid"]);
    for (const check of checks) {
      expect(check.level).toBe("warn");
      expect(check.fix).toContain("WSL");
    }
    const clean = fakeShell({ "which orchid": { code: 0, stdout: "/usr/bin/orchid\n/mnt/c/AppData/orchid\n" } });
    const projects = ["/home/owner/demo", "/mnt/data/project", "/mnt/D/demo"];
    expect(runSteps([wslStep({ ...o, shell: clean }, projects)]).map(c => c.detail)).toEqual(["Project is on a Windows drive (/mnt/D/demo)"]);
    expect(runSteps([wslStep({ ...o, platform: "win32" }, projects)])).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")("reports a mixed setup at startup even before a missing first commit stops supervise", async () => {
    const root = tempDir();
    execFileSync("git", ["init", "-q"], { cwd: root });
    const lines: string[] = [];
    const out = (s: string) => lines.push(s);
    const code = await runCli(["supervise", "--no-discord"], { cwd: root, env: testEnv(wsl().env), shell: mixed, out, err: out });
    expect(code).not.toBe(0);
    expect(lines.join("\n")).toMatch(/WSL: claude is on a Windows drive/);
  });

  it.skipIf(process.platform === "win32")("checks the README in a bare shell with only a Windows launcher and again with Linux tools", () => {
    const readme = readFileSync("README.md", "utf8");
    const snippet = /\x60{3}sh\s+(for tool in node npm claude orchid;[\s\S]*?done)\s+\x60{3}/.exec(readme)![1]!;
    const check = (paths: string) => execFileSync("/bin/bash", ["-ec", "PATH=/nothing\n" + paths + "\n" + snippet], { env: testEnv(), encoding: "utf8" });
    const before = check('hash -p "/mnt/c/Program Files/npm/orchid" orchid');
    expect(before).toContain("node is missing. Install it inside WSL.");
    expect(before).toContain("orchid uses Windows");
    const after = check('for tool in node npm claude orchid; do hash -p "/usr/bin/$tool" "$tool"; done');
    expect(after).toContain("orchid uses /usr/bin/orchid");
    expect(after).not.toContain("Install it");
  });
});
