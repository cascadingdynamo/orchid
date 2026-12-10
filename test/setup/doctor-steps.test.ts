import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { doctorSteps, runDoctorSteps, runSteps, type Check, type DoctorOptions } from "../../src/setup/doctor.js";
import type { Shell } from "../../src/update/update.js";
import { tempDir, tempRepo, testEnv } from "../helpers.js";

/**
 * #303 review, round 4: no check can stop the doctor. A bad secrets file made `gh auth status`
 * throw (the forge helper reads the file for the token), and `orchid doctor` printed only that.
 * Every check is a step run through runSteps, which turns a throw into a failed line.
 */

/** A machine with git, orchid, a logged-in claude and gh, all on PATH. */
function fakeShell(): Shell {
  return {
    run(cmd, args) {
      const key = `${cmd === "where" ? "which" : path.basename(cmd)} ${args.join(" ")}`;
      if (cmd === "which" || cmd === "where") return { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: "" };
      if (key === "git --version") return { code: 0, stdout: "git version 2.45.0\n", stderr: "" };
      if (key === "claude --version") return { code: 0, stdout: "2.1.211 (Claude Code)\n", stderr: "" };
      if (key === "claude auth status") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }), stderr: "" };
      if (key.startsWith("gh api")) return { code: 0, stdout: JSON.stringify({ admin: false }), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

function project(): string {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "o/r" } }));
  return repo;
}

const flat = (xs: Check[][]) => xs.flat();

describe("orchid doctor: no check can stop it", () => {
  it("prints every other check when any one check throws", () => {
    const o: DoctorOptions = { root: project(), env: { ORCHID_ENV_FILE: path.join(tempDir(), ".env") }, shell: fakeShell(), home: tempDir(), threads: 8, totalMb: 16 * 1024, platform: "linux" };
    // What each step says on its own, nothing throwing.
    const base = doctorSteps(o);
    const machine = base.machine.map((s) => runSteps([s]));
    const projectLines = base.project.map((s) => runSteps([s]));
    expect(flat([...machine, ...projectLines])).toEqual(runDoctor(o));
    const total = base.machine.length + base.project.length;
    expect(total).toBeGreaterThan(15);
    for (let i = 0; i < total; i++) {
      const steps = doctorSteps(o);
      const all = [...steps.machine, ...steps.project];
      const step = all[i]!;
      step.run = () => {
        throw new Error(`boom in ${step.name}`);
      };
      const fail: Check = { name: step.name, level: "fail", detail: `boom in ${step.name}`, ...(step.blocking ? { blocking: true } : {}) };
      const want = [...machine, ...projectLines].map((lines, j) => (j === i ? [fail] : lines));
      expect(runDoctorSteps(steps), step.name).toEqual(flat(want));
    }
  });

  it("a thrown value that is not an Error is still a failed line", () => {
    expect(runSteps([{ name: "X", run: () => { throw "plain"; } }, { name: "Y", run: () => ({ name: "Y", level: "ok", detail: "fine" }) }])).toEqual([
      { name: "X", level: "fail", detail: "plain" },
      { name: "Y", level: "ok", detail: "fine" },
    ]);
  });
});

function runDoctor(o: DoctorOptions): Check[] {
  return runDoctorSteps(doctorSteps(o));
}

// The reviewer's repro: gh on PATH, and something at the secrets path that is not a regular file.
describe.skipIf(process.platform === "win32")("orchid doctor with gh on PATH and a bad secrets file", () => {
  const bad: Record<string, (file: string) => void> = {
    symlink: (file) => {
      const target = path.join(tempDir(), "elsewhere");
      writeFileSync(target, "ORCHID_GITHUB_TOKEN=x\n");
      symlinkSync(target, file);
    },
    "named pipe (FIFO)": (file) => execFileSync("mkfifo", [file]),
    folder: (file) => mkdirSync(file),
  };
  for (const [what, make] of Object.entries(bad)) {
    it(`prints every check, and the secrets file's problem, for a ${what}`, async () => {
      const file = path.join(tempDir(), "orchid", ".env");
      mkdirSync(path.dirname(file), { recursive: true });
      make(file);
      const out: string[] = [];
      const code = await runCli(["doctor"], { cwd: project(), env: testEnv({ ORCHID_ENV_FILE: file }), out: (s) => out.push(s), err: (s) => out.push(s), shell: fakeShell(), echoRuns: false });
      const text = out.join("\n");
      expect(code).toBe(1);
      for (const name of ["Node.js", "git", "Claude Code", "Claude login", "GitHub CLI", "Discord", "Dashboard", "Project", "GitHub login", "Plugins"]) expect(text, name).toMatch(new RegExp(`^[✓!✗] ${name}:`, "m"));
      expect(text).toMatch(/^✗ Secrets file: .*Orchid reads its secrets only from a regular file/m);
      expect(text).toMatch(/problem\(s\) to fix/);
    });
  }
});

// #303 review, round 4 (N5): `orchid supervise` stops on a bad secrets file with EXIT_CONFIG, which
// the keeper does not restart and a service unit's RestartPreventExitStatus=78 stops systemd restarting.
describe.skipIf(process.platform === "win32")("orchid supervise on a bad secrets file", () => {
  it("exits with EXIT_CONFIG and the secrets file's message", async () => {
    const { EXIT_CONFIG } = await import("../../src/setup/setup-problem.js");
    const file = path.join(tempDir(), "orchid", ".env");
    mkdirSync(file, { recursive: true });
    const err: string[] = [];
    const code = await runCli(["supervise", "--no-keeper", "--no-discord"], { cwd: tempRepo(), env: testEnv({ ORCHID_ENV_FILE: file }), home: tempDir(), out: () => {}, err: (s) => err.push(s), echoRuns: false });
    expect(code).toBe(EXIT_CONFIG);
    expect(err.join("\n")).toContain("Orchid reads its secrets only from a regular file");
    expect(err.join("\n")).toContain("Orchid stopped");
  });

  // #489: any other failure before the daemon is up ends Orchid with EXIT_START, which the keeper
  // does not restart either: starting again would fail the same way, and a child left waiting hung.
  it("any other failure to start exits EXIT_START, which the keeper does not restart", async () => {
    const { EXIT_START } = await import("../../src/setup/setup-problem.js");
    const err: string[] = [];
    const code = await runCli(["supervise", "--no-keeper", "--no-discord", "--projects", path.join(tempDir(), "missing.json")], { cwd: tempRepo(), env: testEnv(), home: tempDir(), out: () => {}, err: (s) => err.push(s), echoRuns: false });
    expect(code).toBe(EXIT_START);
    expect(err.join("\n")).toContain("No projects file at");
    expect(err.join("\n")).toContain("Orchid could not start");
  });
});
