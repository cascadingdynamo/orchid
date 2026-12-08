import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { machineChecks, recommendTestSlots, runDoctor } from "../../src/setup/doctor.js";
import type { Shell } from "../../src/update/update.js";
import { tempDir, tempRepo } from "../helpers.js";

/** A machine with node, git, orchid, a logged-in claude and gh (copied from setup.test.ts). */
function fakeShell(overrides: Partial<Record<string, { code: number; stdout: string; stderr?: string }>> = {}): Shell {
  return {
    run(cmd, args) {
      // Doctor looks programs up with `where` on Windows; the overrides name the lookup `which`.
      const key = `${cmd === "where" ? "which" : path.basename(cmd)} ${args.join(" ")}`;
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

function repoWithConfig(config: object) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
  return repo;
}

const env = () => ({ ORCHID_ENV_FILE: path.join(tempDir(), ".env") });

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
    expect(text).toContain("Fix the items marked ✗");
    expect(files()).toEqual(before);
  });

  it("uses a good config for the login check (allowApiBilling)", () => {
    const shell = fakeShell({ "claude auth status": { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "api_key" }) } });
    expect(machineChecks({ root: repoWithConfig({ allowApiBilling: true }), env: env(), shell }).find((c) => c.name === "Claude login")?.level).toBe("ok");
    expect(machineChecks({ root: repoWithConfig({}), env: env(), shell }).find((c) => c.name === "Claude login")?.level).toBe("fail");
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
    runDoctor({ env: { ...env(), PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-x", ANTHROPIC_AUTH_TOKEN: "t" }, shell, home: tempDir() });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ PATH: "/usr/bin" });
    expect(seen[0]).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(seen[0]).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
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
