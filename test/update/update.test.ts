import { mkdirSync, utimesSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyReady, childExit, restoreLedgerBackups, runKeeper } from "../../src/update/keeper.js";
import { applyUpdate, describePlan, planUpdate, readUpdateState, realShell, RESTART_CODE, writeUpdateState, type Shell } from "../../src/update/update.js";
import { EXIT_CONFIG } from "../../src/setup/setup-problem.js";
import { claudeVersionProblem, compareVersions, parseClaudeVersion } from "../../src/update/versions.js";
import { runCli } from "../../src/cli/app.js";
import { git, tempDir } from "../helpers.js";

/** Real git; npm and the smoke test are faked, and fail when told to. */
function shell(opts: { failInstall?: (cwd: string) => boolean; version?: (cwd: string) => string } = {}) {
  const calls: string[] = [];
  const s: Shell = {
    run(cmd, args, cwd) {
      if (cmd === "git") return realShell.run(cmd, args, cwd);
      // Paths shortened to their file name, `node.exe` read as `node`, so the calls read the same on every OS.
      const short = (a: string) => (a.includes("/") || a.includes(path.sep) ? path.basename(a).replace(/\.exe$/i, "") : a);
      calls.push([short(cmd), ...args.map(short)].join(" "));
      if (cmd === "npm" && args[0] === "install" && opts.failInstall?.(cwd)) return { code: 1, stdout: "", stderr: "npm error code ETARGET" };
      if (cmd === process.execPath) return { code: 0, stdout: opts.version?.(cwd) ?? `0.1.0 (${git(cwd, "rev-parse", "--short", "HEAD")})`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { s, calls };
}

/** An "origin" repo and a clone of it, the clone standing for the Orchid checkout. */
function checkout() {
  const dir = tempDir();
  const origin = path.join(dir, "origin");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.email", "t@example.com");
  git(origin, "config", "user.name", "T");
  writeFileSync(path.join(origin, "README.md"), "v1\n");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "v1");
  const root = path.join(dir, "orchid");
  git(dir, "clone", "-q", origin, root);
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "T");
  const commit = (file: string, text: string, msg: string) => {
    mkdirSync(path.dirname(path.join(origin, file)), { recursive: true });
    writeFileSync(path.join(origin, file), text);
    git(origin, "add", ".");
    git(origin, "commit", "-q", "-m", msg);
    return git(origin, "rev-parse", "HEAD");
  };
  return { root, origin, commit, env: { ORCHID_JOBS_DB: path.join(dir, "state", "jobs.db"), ORCHID_ACCOUNT_DB: path.join(dir, "state", "account.db") } as NodeJS.ProcessEnv };
}

describe("Claude Code versions", () => {
  it("parses, compares and checks a minimum or a pin", () => {
    expect(parseClaudeVersion("2.1.211 (Claude Code)")).toBe("2.1.211");
    expect(compareVersions("2.1.9", "2.1.10")).toBe(-1);
    expect(compareVersions("2.2.0", "2.1.300")).toBe(1);
    expect(claudeVersionProblem("2.1.0", undefined)).toBeUndefined();
    expect(claudeVersionProblem("2.1.0", { minVersion: "2.1.5" })).toContain("older than the minimum 2.1.5");
    expect(claudeVersionProblem("2.1.9", { minVersion: "2.1.5" })).toBeUndefined();
    expect(claudeVersionProblem("2.1.9", { pinVersion: "2.1.5" })).toContain("pins 2.1.5");
    expect(claudeVersionProblem(undefined, { pinVersion: "2.1.5" })).toContain("could not read");
  });
});

describe("orchid update", () => {
  it("plans a fast-forward, spots schema and plugin-only changes, and refuses local changes", () => {
    const c = checkout();
    const { s } = shell();
    expect(planUpdate(s, c.root).upToDate).toBe(true);
    c.commit("plugin/skills/plan/SKILL.md", "x\n", "skill");
    let plan = planUpdate(s, c.root);
    expect(plan).toMatchObject({ upToDate: false, pluginOnly: true, schemaChanged: false });
    expect(plan.commits).toHaveLength(1);
    c.commit("src/ledger/schema.ts", "x\n", "schema");
    plan = planUpdate(s, c.root);
    expect(plan).toMatchObject({ pluginOnly: false, schemaChanged: true });
    expect(describePlan(plan)).toContain("needs --allow-migration");
    writeFileSync(path.join(c.root, "README.md"), "local edit\n");
    expect(() => planUpdate(s, c.root)).toThrow(/uncommitted changes/);
  });

  it("applies an update without a build step (dist/ is committed), and rolls back when the install fails", () => {
    const c = checkout();
    const before = git(c.root, "rev-parse", "HEAD");
    c.commit("src/a.ts", "export const a = 1;\n", "feature");
    const ok = shell();
    const plan = planUpdate(ok.s, c.root);
    const r = applyUpdate(ok.s, plan, () => []);
    expect(r.ok).toBe(true);
    expect(git(c.root, "rev-parse", "HEAD")).toBe(plan.to);
    expect(ok.calls).toEqual(["npm install --no-audit --no-fund", "node main.js --version"]);

    const to = c.commit("src/b.ts", "broken\n", "broken");
    const bad = shell({ failInstall: () => git(c.root, "rev-parse", "HEAD") === to });
    const plan2 = planUpdate(bad.s, c.root);
    const r2 = applyUpdate(bad.s, plan2, () => []);
    expect(r2).toMatchObject({ ok: false, rolledBack: true });
    expect(r2.error).toContain("ETARGET");
    expect(git(c.root, "rev-parse", "HEAD")).toBe(plan.to);
    expect(before).not.toBe(plan.to);
  });

  it("the CLI waits for the supervisor when its keeper runs, and needs --allow-migration for a schema change", async () => {
    const c = checkout();
    c.commit("src/ledger/schema.ts", "x\n", "schema");
    const { s } = shell();
    const out: string[] = [];
    const err: string[] = [];
    const deps = { cwd: c.root, env: c.env, out: (t: string) => out.push(t), err: (t: string) => err.push(t), shell: s, orchidRoot: c.root, keeper: () => 4242 };
    expect(await runCli(["update"], deps)).toBe(1);
    expect(err.join("\n")).toContain("--allow-migration");
    expect(await runCli(["update", "--allow-migration"], deps)).toBe(0);
    expect(out.join("\n")).toContain("pid 4242");
    expect(readUpdateState(c.env)).toMatchObject({ status: "requested", allowMigration: true });
    // Nothing moved yet: the keeper applies it at the boundary.
    expect(git(c.root, "rev-parse", "HEAD")).toBe(readUpdateState(c.env)!.from);
  });
});

describe("keeper", () => {
  // #517: a child a signal ended, with no stop asked of the keeper, crashed (the OOM killer, a
  // native crash): restarted, never taken for a clean stop that ends the keeper with 0.
  it("restarts a child a signal ended, and reports it as 128 + the signal", async () => {
    expect(childExit(null, "SIGKILL")).toBe(137);
    expect(childExit(null, "SIGSEGV")).toBe(139);
    expect(childExit(3, null)).toBe(3);
    const c = checkout();
    const exits = [childExit(null, "SIGKILL"), 0];
    const logs: string[] = [];
    let spawned = 0;
    const code = await runKeeper({ spawnChild: async () => (spawned++, exits.shift()!), shell: shell().s, root: c.root, env: c.env, log: (t) => logs.push(t) });
    expect(code).toBe(0);
    expect(spawned).toBe(2);
    expect(logs.join("\n")).toContain("Orchid exited with 137; restarting (1).");
  });

  it("restarts a child that ended with no exit code at all", async () => {
    const c = checkout();
    const exits: (number | null)[] = [null, 0];
    let spawned = 0;
    const code = await runKeeper({ spawnChild: async () => (spawned++, exits.shift()!), shell: shell().s, root: c.root, env: c.env, log: () => {} });
    expect(code).toBe(0);
    expect(spawned).toBe(2);
  });

  // #303 review, round 4 (N5): a setup problem (a bad secrets file) is not a crash to restart.
  it("stops, without restarting, when Orchid exits on a setup problem", async () => {
    const c = checkout();
    const exits = [1, EXIT_CONFIG, 0];
    const logs: string[] = [];
    let spawned = 0;
    const code = await runKeeper({ spawnChild: async () => (spawned++, exits.shift()!), shell: shell().s, root: c.root, env: c.env, log: (t) => logs.push(t) });
    expect(code).toBe(EXIT_CONFIG);
    expect(spawned).toBe(2);
    expect(logs.join("\n")).toContain("Orchid exited with 1; restarting (1).");
    expect(logs.join("\n")).toContain("Orchid stopped on a setup problem");
    expect(logs.join("\n")).not.toContain("restarting (2)");
  });

  it("applies a ready update on a restart exit, and rolls back a version that dies at once", async () => {
    const c = checkout();
    const from = git(c.root, "rev-parse", "HEAD");
    const to = c.commit("src/a.ts", "x\n", "feature");
    git(c.root, "fetch", "-q", "origin");
    const { s } = shell();
    writeUpdateState({ status: "ready", from, to, allowMigration: false, pluginOnly: false, requestedAt: new Date().toISOString(), projects: [] }, c.env);
    const exits = [RESTART_CODE, 1, 0];
    const logs: string[] = [];
    const heads: string[] = [];
    const code = await runKeeper({
      spawnChild: async () => {
        heads.push(git(c.root, "rev-parse", "HEAD"));
        return exits.shift()!;
      },
      shell: s,
      root: c.root,
      env: c.env,
      log: (t) => logs.push(t),
    });
    expect(code).toBe(0);
    // Old version, then the new one (which crashed), then the old one again.
    expect(heads).toEqual([from, to, from]);
    expect(readUpdateState(c.env)).toMatchObject({ status: "rolled-back", announced: false });
    expect(logs.join("\n")).toContain("rolling back");
  });

  it("a setup problem right after an update stops the keeper and does not roll the update back", async () => {
    const c = checkout();
    const from = git(c.root, "rev-parse", "HEAD");
    const to = c.commit("src/a.ts", "x\n", "feature");
    git(c.root, "fetch", "-q", "origin");
    // Applied: the checkout is on `to`, as an applied record expects (#488).
    git(c.root, "merge", "-q", "--ff-only", to);
    const { s, calls } = shell();
    writeUpdateState({ status: "applied", from, to, allowMigration: false, pluginOnly: false, requestedAt: "", appliedAt: new Date().toISOString(), projects: [] }, c.env);
    const logs: string[] = [];
    const code = await runKeeper({ spawnChild: async () => EXIT_CONFIG, shell: s, root: c.root, env: c.env, log: (t) => logs.push(t) });
    expect(code).toBe(EXIT_CONFIG);
    expect(readUpdateState(c.env)).toMatchObject({ status: "applied" });
    expect(logs.join("\n")).not.toContain("rolling back");
    expect(calls).toEqual([]);
  });

  // A child ended by a closed output pipe (#271) is restarted, never taken for a clean stop (exit 0,
  // which ends the keeper) nor for a broken update (which would be rolled back).
  it("restarts a child that exits 141 for a closed pipe, and does not roll back an update for it", async () => {
    const c = checkout();
    const from = git(c.root, "rev-parse", "HEAD");
    const to = c.commit("src/a.ts", "x\n", "feature");
    git(c.root, "fetch", "-q", "origin");
    git(c.root, "merge", "-q", "--ff-only", to);
    writeUpdateState({ status: "applied", from, to, allowMigration: false, pluginOnly: false, requestedAt: new Date().toISOString(), appliedAt: new Date().toISOString(), projects: [] }, c.env);
    const exits = [141, 0];
    const logs: string[] = [];
    let runs = 0;
    const code = await runKeeper({
      spawnChild: async () => {
        runs++;
        return exits.shift()!;
      },
      shell: shell().s,
      root: c.root,
      env: c.env,
      log: (t) => logs.push(t),
    });
    expect(runs).toBe(2);
    expect(code).toBe(0);
    expect(readUpdateState(c.env)?.status).toBe("applied");
    expect(git(c.root, "rev-parse", "HEAD")).toBe(to);
    expect(logs.join("\n")).toMatch(/output pipe closed; restarting/);
  });

  it("restores a ledger backup taken after the update", () => {
    const root = tempDir();
    const dir = path.join(root, ".orchid", "backups");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(root, ".orchid", "orchid.db"), "new schema");
    writeFileSync(path.join(dir, "orchid-v5-old.db"), "too old");
    utimesSync(path.join(dir, "orchid-v5-old.db"), new Date(1000), new Date(1000));
    writeFileSync(path.join(dir, "orchid-v5-new.db"), "before the migration");
    restoreLedgerBackups([root], Date.now() - 60_000, () => {});
    expect(readFileSync(path.join(root, ".orchid", "orchid.db"), "utf8")).toBe("before the migration");
  });

  it("records a failed apply for the next daemon to announce", () => {
    const c = checkout();
    const from = git(c.root, "rev-parse", "HEAD");
    const to = c.commit("src/a.ts", "x\n", "feature");
    git(c.root, "fetch", "-q", "origin");
    const { s } = shell({ failInstall: () => git(c.root, "rev-parse", "HEAD") === to });
    applyReady({ status: "ready", from, to, allowMigration: false, pluginOnly: false, requestedAt: "" }, { shell: s, root: c.root, env: c.env, log: () => {} });
    expect(readUpdateState(c.env)).toMatchObject({ status: "rolled-back", announced: false });
    expect(existsSync(path.join(c.root, "src", "a.ts"))).toBe(false);
  });
});
