import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { CONFIG_FILE, laneMinimum, loadConfig } from "../../src/config.js";
import { initProject } from "../../src/init.js";
import { TEMPLATES, type TemplateName } from "../../src/templates.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { formatChecks, runDoctor } from "../../src/setup/doctor.js";
import { parseEnv, readEnvFile, withOrchidEnv, writeEnvFile } from "../../src/setup/env.js";
import { detectTemplate } from "../../src/setup/wizard.js";
import type { Shell } from "../../src/update/update.js";
import { expectMode, tempDir, tempRepo, testProject } from "../helpers.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { openLedgerDb } from "../../src/ledger/open.js";
import { projectPaths } from "../../src/ledger/project.js";
import { migrate, SCHEMA_VERSION, schemaVersionOf } from "../../src/ledger/schema.js";
import { lastLoaded } from "../../src/skills/last-loaded.js";
import { expectSameFile, knownIdentity } from "../same-file.js";

/** A machine with node, git, orchid, a logged-in claude and gh. */
function fakeShell(overrides: Partial<Record<string, { code: number; stdout: string; stderr?: string }>> = {}): Shell & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run(cmd, args) {
      // Doctor looks programs up with `where` on Windows; the overrides name the lookup `which`.
      const key = `${cmd === "where" ? "which" : path.basename(cmd)} ${args.join(" ")}`;
      calls.push(key);
      const hit = Object.entries(overrides).find(([k]) => key.startsWith(k))?.[1];
      if (hit) return { stderr: "", ...hit };
      if (cmd === "which" || cmd === "where") return { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (key === "git --version") return { code: 0, stdout: "git version 2.45.0\n", stderr: "" };
      if (key === "claude --version") return { code: 0, stdout: "2.1.211 (Claude Code)\n", stderr: "" };
      if (key === "claude auth status") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

function answers(...list: string[]) {
  const asked: string[] = [];
  return { asked, ask: async (q: string) => (asked.push(q), list.shift() ?? "") };
}

describe("Orchid's secrets file", () => {
  it("parses, merges and writes a private file; the environment wins", () => {
    const file = path.join(tempDir(), "orchid", ".env");
    expect(parseEnv('# c\nexport A=1\nB="two"\nC=\n')).toEqual({ A: "1", B: "two" });
    writeEnvFile(file, { DISCORD_TOKEN: "secret", DISCORD_GUILD_ID: "1" });
    writeEnvFile(file, { DISCORD_GUILD_ID: "2" });
    expect(readEnvFile(file)).toEqual({ DISCORD_TOKEN: "secret", DISCORD_GUILD_ID: "2" });
    expectMode(file, 0o600);
    expect(withOrchidEnv({ ORCHID_ENV_FILE: file, DISCORD_GUILD_ID: "9" })).toMatchObject({ DISCORD_TOKEN: "secret", DISCORD_GUILD_ID: "9" });
  });
});

describe("orchid doctor", () => {
  it("reports each prerequisite with a fix, and never shows a secret", () => {
    const repo = tempRepo();
    const env = { ORCHID_ENV_FILE: path.join(tempDir(), ".env"), DISCORD_TOKEN: "super-secret-token" };
    const checks = runDoctor({ root: repo, env, shell: fakeShell({ "which orchid": { code: 1, stdout: "" }, "gh auth status": { code: 1, stdout: "" } }), home: tempDir() });
    const text = formatChecks(checks);
    expect(text).toContain("✓ Node.js");
    expect(text).toContain("✓ Claude Code: 2.1.211");
    expect(text).toContain("✗ orchid on PATH");
    expect(text).toContain("! GitHub CLI: not logged in");
    expect(text).toContain("✗ Discord: missing DISCORD_OWNER_ID, DISCORD_GUILD_ID");
    expect(text).toContain("✗ Project: no orchid.config.json");
    expect(text).not.toContain("super-secret-token");
  });

  it("lists live streams that share a branch, from a ledger before #317", () => {
    const repo = tempRepo();
    initProject({ root: repo, template: "default" });
    const doctor = () => runDoctor({ root: repo, env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, shell: fakeShell(), home: tempDir() }).find((c) => c.name === "Stream branches");
    const { ledger } = testProject(repo);
    ledger.addStream({ id: "a", branch: "orchid/x" });
    ledger.addStream({ id: "b", branch: "orchid/y" });
    expect(doctor()).toBeUndefined();
    ledger.db.prepare("UPDATE streams SET branch = 'refs/heads/orchid/x' WHERE id = 'b'").run();
    expect(doctor()).toMatchObject({ level: "warn", detail: expect.stringContaining("streams a and b share branch orchid/x") });
  });

  it("reads the ledger without writing it: no migration, no backup, the file unchanged (#332)", () => {
    const repo = tempRepo();
    initProject({ root: repo, template: "default" });
    const file = projectPaths(repo, {}).db;
    // A ledger one schema version behind, as an older Orchid left it, with two streams on one branch.
    const old = openLedgerDb(file);
    migrate(old, SCHEMA_VERSION - 1);
    old.prepare("INSERT INTO streams (id, display_name, lane, status, branch, created_at, updated_at) VALUES ('a', 'a', 'feature', 'open', 'orchid/x', '1', '1'), ('b', 'b', 'feature', 'open', 'Orchid/X', '1', '1')").run();
    old.pragma("wal_checkpoint(TRUNCATE)");
    old.close();
    const bytes = readFileSync(file);
    const sides = () => ["-wal", "-shm", "-journal"].filter((x) => existsSync(file + x));
    expect(sides()).toEqual([]);
    const found = runDoctor({ root: repo, env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, shell: fakeShell(), home: tempDir(), loaded: lastLoaded(repo, {}) }).find((c) => c.name === "Stream branches");
    expect(found).toMatchObject({ level: "warn", detail: expect.stringContaining("streams a and b share branch orchid/x") });
    expect(readFileSync(file).equals(bytes)).toBe(true);
    // No side files either: a doctor run as another user (sudo) leaves none it owns.
    expect(sides()).toEqual([]);
    expect(existsSync(path.join(path.dirname(file), "backups"))).toBe(false);
    const after = openLedgerDb(file);
    expect(schemaVersionOf(after)).toBe(SCHEMA_VERSION - 1);
    after.close();
    // The one read-only opener refuses a write outright.
    const ro = Ledger.openReadOnly(file);
    expect(() => ro.setSetting("x", "y")).toThrow(/readonly/);
    ro.close();
  });

  it("refuses an API-key login", () => {
    const checks = runDoctor({ env: {}, shell: fakeShell({ "claude auth status": { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) } }) });
    expect(checks.find((c) => c.name === "Claude login")).toMatchObject({ level: "fail", detail: expect.stringContaining("API key") });
  });

  it("needs Node 22.13 or newer for node:sqlite", () => {
    const node = (nodeVersion: string) => runDoctor({ env: {}, shell: fakeShell(), nodeVersion }).find((c) => c.name === "Node.js")?.level;
    expect(node("v20.18.0")).toBe("fail");
    expect(node("v22.12.0")).toBe("fail");
    expect(node("v22.13.0")).toBe("ok");
    expect(node("v24.1.0")).toBe("ok");
  });
});

describe("orchid setup", () => {
  it("detects the preset from the files", () => {
    const repo = tempRepo();
    expect(detectTemplate(repo)).toBe("default");
    writeFileSync(path.join(repo, "pyproject.toml"), "");
    expect(detectTemplate(repo)).toBe("python");
    writeFileSync(path.join(repo, "package.json"), "{}");
    expect(detectTemplate(repo)).toBe("node");
  });

  it("sets up a project, installs the plugin and walks through Discord, saving the token outside the repo", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
    const envFile = path.join(tempDir(), "orchid", ".env");
    const shell = fakeShell();
    const a = answers("", "n", "", "", "y", "y", "y", "123456789012345678", "234567890123456789", "345678901234567890", "the-token");
    const chat = new FakeChatClient({}, []);
    const out: string[] = [];
    const code = await runCli(["setup"], { cwd: repo, env: { ORCHID_ENV_FILE: envFile }, out: (s) => out.push(s), err: (s) => out.push(s), shell, ask: a.ask, chat, echoRuns: false });
    const text = out.join("\n");
    expect(code).toBe(0);
    expect(a.asked[0]).toContain("Preset [node]");
    // The subscription is the default: no API billing, and no budget question.
    expect(a.asked[3]).toMatch(/Claude subscription, or with an API account.*\[S\/a, S recommended\]/);
    expect(a.asked.some((q) => q.includes("API budget"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")).allowApiBilling).toBe(false);
    expect(JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")).health.metrics.fileLines.on).toBe(true);
    // Credit lines: asked with yes recommended; Claude Code's off here, so its setting says none.
    expect(a.asked[1]).toMatch(/Claude Code's credit lines.*\[Y\/n, Y recommended\]/);
    expect(JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")).attribution).toEqual({ claude: false, orchid: true });
    expect(JSON.parse(readFileSync(path.join(repo, ".claude/settings.json"), "utf8")).attribution).toEqual({ commit: "", pr: "", sessionUrl: false });
    expect(text).toMatch(/Attribution.*credit lines off, "via Orchid" on/);
    expect(shell.calls).toContain("claude plugin marketplace add cascadingdynamo/orchid");
    expect(shell.calls).toContain("claude plugin install orchid@orchid --scope project");
    expect(text).toContain("https://discord.com/oauth2/authorize?client_id=123456789012345678");
    expect(readEnvFile(envFile)).toEqual({ DISCORD_TOKEN: "the-token", DISCORD_GUILD_ID: "234567890123456789", DISCORD_OWNER_ID: "345678901234567890", DISCORD_APP_ID: "123456789012345678" });
    expect(text).not.toContain("the-token");
    expect(existsSync(path.join(repo, ".env"))).toBe(false);
    expect(text).toContain("Done. Start it here with: orchid supervise");
  });

  it("asks for a monthly budget when API billing is chosen, and for a config with API billing and no budget (#142)", async () => {
    const repo = tempRepo();
    const run = async (...list: string[]) => {
      const a = answers(...list);
      const out: string[] = [];
      const code = await runCli(["setup", "--no-plugin-install", "--no-discord"], { cwd: repo, env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, out: (s) => out.push(s), err: (s) => out.push(s), shell: fakeShell(), ask: a.ask, echoRuns: false });
      return { code, asked: a.asked, text: out.join("\n"), config: JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")) };
    };
    const first = await run("", "", "", "a", "25", "n");
    expect(first.code).toBe(0);
    expect(first.asked[4]).toMatch(/Monthly API budget for this project, in US dollars/);
    expect(first.config).toMatchObject({ allowApiBilling: true, apiBudget: { monthlyUsd: 25 } });
    expect(first.text).toContain("API billing is on, with a budget of $25 a month.");
    // An API config with no budget is asked again; a set budget is left alone.
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ ...first.config, apiBudget: { monthlyUsd: 0 } }));
    const again = await run("lots", "n");
    expect(again.asked[0]).toMatch(/Monthly API budget/);
    expect(again.text).toContain('"lots" is not an amount of 0 or more; the budget stays 0.');
    expect(again.config.apiBudget).toEqual({ monthlyUsd: 0 });
    const set = await run("40", "n");
    expect(set.config.apiBudget).toEqual({ monthlyUsd: 40 });
    const left = await run("n");
    expect(left.asked.some((q) => q.includes("Monthly API budget"))).toBe(false);
  });

  it("--yes takes the defaults and skips Discord; it stops on a missing prerequisite", async () => {
    const repo = tempRepo();
    const out: string[] = [];
    const env = { ORCHID_ENV_FILE: path.join(tempDir(), ".env") };
    expect(await runCli(["setup", "--yes", "--no-plugin-install"], { cwd: repo, env, out: (s) => out.push(s), err: (s) => out.push(s), shell: fakeShell(), echoRuns: false })).toBe(0);
    expect(out.join("\n")).toContain("orchid supervise --no-discord");
    expect(existsSync(path.join(repo, "orchid.config.json"))).toBe(true);
    // The first plan starts from the owner (#97): setup asks, and sets nothing.
    expect(out.join("\n")).toMatch(/Asked you 3 questions \(#1, #2, #3\): the purpose, what the next release should do, and what is out of scope\. .*Nothing is set until you answer\./);
    if (process.platform === "linux") {
      // The owner opens the dashboard from the app menu: setup adds the entry.
      const data = path.join(tempDir(), "data");
      const out3: string[] = [];
      expect(await runCli(["setup", "--yes", "--no-plugin-install"], { cwd: repo, env: { ...env, XDG_DATA_HOME: data }, out: (s) => out3.push(s), err: (s) => out3.push(s), shell: fakeShell(), echoRuns: false })).toBe(0);
      const entry = path.join(data, "applications", "orchid-dashboard.desktop");
      expect(out3.join("\n")).toContain(`Added Orchid dashboard to your app menu (${entry}).`);
      expect(out3.join("\n")).not.toContain("Asked you");
      expect(readFileSync(entry, "utf8")).toContain("Name=Orchid dashboard\n");
    }

    const out2: string[] = [];
    const missing = fakeShell({ "which claude": { code: 1, stdout: "" } });
    expect(await runCli(["setup", "--yes"], { cwd: tempRepo(), env, out: (s) => out2.push(s), err: (s) => out2.push(s), shell: missing, echoRuns: false })).toBe(1);
    expect(out2.join("\n")).toContain("Still to do before Orchid can start:\n  - Claude Code: Install Claude Code");
  });
});

describe("a folder that is not a git repository yet", () => {
  // #497: git names the branch (the user's init.defaultBranch), as a plain `git init` would; Orchid lands work on it.
  it.each(["main", "master", "trunk"])("is made one on the user's default branch (%s), with a first commit, when the user agrees", async (branch) => {
    const { initRepository } = await import("../../src/cli/setup.js");
    const { realShell } = await import("../../src/update/update.js");
    const { execFileSync } = await import("node:child_process");
    const dir = tempDir();
    writeFileSync(path.join(dir, "notes.txt"), "hello\n");
    // The user's global git config, set per case: their default branch, and line endings pinned.
    const global = path.join(tempDir(), "gitconfig");
    writeFileSync(global, `[init]\n\tdefaultBranch = ${branch}\n[core]\n\tautocrlf = false\n\teol = lf\n`);
    // A throwaway identity for this repo only, as a user's global config would give.
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
    const shell: Shell = { run: (cmd, args, cwd) => {
      try {
        return { code: 0, stdout: execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
      } catch (e) {
        return { code: 1, stdout: "", stderr: String((e as { stderr?: string }).stderr ?? e) };
      }
    } };
    const r = initRepository(shell, dir);
    expect(r.error).toBeUndefined();
    expect(r.message).toBe(`Made ${dir} a git repository (branch ${branch}) with a first commit of what was here.`);
    expect(execFileSync("git", ["-C", dir, "ls-files"], { encoding: "utf8" }).trim()).toBe("notes.txt");
    expect(execFileSync("git", ["-C", dir, "branch", "--show-current"], { encoding: "utf8" }).trim()).toBe(branch);
    expect(realShell).toBeDefined();
  });

  it("says how to install git when it is missing", async () => {
    const { initRepository } = await import("../../src/cli/setup.js");
    const r = initRepository({ run: () => ({ code: 127, stdout: "", stderr: "not found" }) }, tempDir());
    expect(r.error).toMatch(/git is not installed\. Install it/);
  });

  it("stops when the user declines", async () => {
    const dir = tempDir();
    const err: string[] = [];
    const code = await runCli(["setup"], { cwd: dir, env: {}, out: () => {}, err: (t) => err.push(t), ask: async () => "n" });
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/Run `git init` here/);
    expect(existsSync(path.join(dir, ".git"))).toBe(false);
  });
});

describe("configs Orchid writes", () => {
  it("every init preset writes a config that loadConfig accepts", () => {
    for (const template of Object.keys(TEMPLATES) as TemplateName[]) {
      const repo = tempRepo();
      initProject({ root: repo, template });
      expect(existsSync(path.join(repo, CONFIG_FILE)), template).toBe(true);
      expect(() => loadConfig(repo), template).not.toThrow();
      const config = loadConfig(repo);
      expect(config.maxStreams, template).toBeGreaterThanOrEqual(laneMinimum(config.lanes));
    }
  });

  it("AC4: init drafts worktreeSetup from the lockfile (package-lock: npm ci; none: no command) and loadConfig accepts it", () => {
    for (const template of Object.keys(TEMPLATES) as TemplateName[]) {
      const withLock = tempRepo();
      writeFileSync(path.join(withLock, "package-lock.json"), "{}\n");
      initProject({ root: withLock, template });
      expect(loadConfig(withLock).worktreeSetup, template).toEqual(["npm ci"]);

      const bare = tempRepo();
      initProject({ root: bare, template });
      expect(loadConfig(bare).worktreeSetup, template).toEqual([]);
    }
  });

  it("refuses a worktreeSetup that is not a list of commands", () => {
    for (const bad of ["npm ci", [""], [3]]) {
      const repo = tempRepo();
      writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ worktreeSetup: bad }));
      expect(() => loadConfig(repo), JSON.stringify(bad)).toThrow(/worktreeSetup must be a list of commands/);
    }
  });

  it("refuses docs.notes, docs.history or docs.hubs that is not a list of paths (#154)", () => {
    for (const key of ["notes", "history", "hubs"]) {
      for (const bad of [".orchid/**", [3], null]) {
        const repo = tempRepo();
        writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ docs: { [key]: bad } }));
        expect(() => loadConfig(repo), `${key} ${JSON.stringify(bad)}`).toThrow(new RegExp(`docs\\.${key} must be a list of paths or globs`));
      }
    }
  });
});

// #303 review, round 4: values are cleared with `orchid setup --clear`, in place, never by deleting the file.
describe("orchid setup --clear", () => {
  it("removes the named values from the secrets file in place, and keeps the rest", async () => {
    const { readFileSync, statSync, writeFileSync: write, mkdirSync: mkdir } = await import("node:fs");
    const dir = path.join(tempDir(), "orchid");
    mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, ".env");
    write(file, "DISCORD_TOKEN=t\nORCHID_GITHUB_TOKEN=g\n", { mode: 0o600 });
    const inode = knownIdentity(file);
    const out: string[] = [];
    const code = await runCli(["setup", "--clear", "ORCHID_GITHUB_TOKEN,NTFY_URL"], { cwd: tempRepo(), env: { ORCHID_ENV_FILE: file }, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    expect(code).toBe(0);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("DISCORD_TOKEN=t");
    expect(text).not.toContain("ORCHID_GITHUB_TOKEN");
    expectSameFile(inode, file);
    expect(out.join("\n")).toContain(`Cleared ORCHID_GITHUB_TOKEN in ${file}`);
    expect(out.join("\n")).toContain("NTFY_URL was not set");
  });

  it("refuses a name that is not a variable name", async () => {
    const out: string[] = [];
    const code = await runCli(["setup", "--clear", "A=b"], { cwd: tempRepo(), env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, out: (s) => out.push(s), err: (s) => out.push(s), echoRuns: false });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("not a variable name");
  });
});
