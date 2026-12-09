import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execRunner, forgeEnv, gitCredentialEnv, githubToken, GITHUB_TOKEN_VAR } from "../../src/forge/cli.js";
import { loadConfig } from "../../src/config.js";
import { makeForge } from "../../src/forge/forge.js";
import { gitInvocation } from "../../src/git/daemon-git.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/** Never a real token: tests point ORCHID_ENV_FILE at a temp secrets file holding this. */
const FAKE = "github_pat_FAKE_for_tests_only_0123456789";

function secrets(token?: string): NodeJS.ProcessEnv {
  const file = path.join(tempDir(), ".env");
  writeFileSync(file, token ? `DISCORD_TOKEN=x\n${GITHUB_TOKEN_VAR}=${token}\n` : "DISCORD_TOKEN=x\n");
  return { ...process.env, ORCHID_ENV_FILE: file };
}

/** A stand-in gh that prints what it was given: its arguments and the token it would log in with. */
function fakeGh(): string {
  const bin = path.join(tempDir(), "gh");
  writeFileSync(bin, `#!/bin/sh\nprintf '{"args":"%s","token":"%s","orchid":"%s"}' "$*" "$GH_TOKEN" "$${GITHUB_TOKEN_VAR}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe("the narrow GitHub token (#80)", () => {
  it("is read from the secrets file only", () => {
    expect(githubToken(secrets(FAKE))).toBe(FAKE);
    expect(githubToken(secrets())).toBeUndefined();
    // A token in the environment is not Orchid's: the secrets file is the one place it lives.
    expect(githubToken({ ...secrets(), [GITHUB_TOKEN_VAR]: FAKE })).toBeUndefined();
  });

  it("reaches gh as GH_TOKEN, in place of any wider login, and other forge CLIs not at all", () => {
    const env = { ...secrets(FAKE), GH_TOKEN: "owner-wide", GITHUB_TOKEN: "owner-wide" };
    expect(forgeEnv("gh", env)).toMatchObject({ GH_TOKEN: FAKE });
    expect(forgeEnv("/usr/bin/gh", env).GITHUB_TOKEN).toBeUndefined();
    expect(forgeEnv("glab", env).GH_TOKEN).toBe("owner-wide");
    expect(Object.values(forgeEnv("glab", env))).not.toContain(FAKE);
    expect(Object.values(forgeEnv("tea", env))).not.toContain(FAKE);
  });

  it("leaves gh's own login alone when no token is set", () => {
    const env = { ...secrets(), GH_TOKEN: "owner-wide" };
    expect(forgeEnv("gh", env)).toEqual(env);
    expect(forgeEnv("gh", secrets()).GH_TOKEN).toBeUndefined();
  });

  // Windows runs no `#!` script as a program, so the gh stand-in runs elsewhere only (as in roadmap-done.test.ts).
  it.skipIf(process.platform === "win32")("runs every gh call with the token in its environment, never in its arguments", async () => {
    const bin = fakeGh();
    const saved = process.env.ORCHID_ENV_FILE;
    process.env.ORCHID_ENV_FILE = secrets(FAKE).ORCHID_ENV_FILE;
    try {
      const out = JSON.parse(await execRunner(bin, ["api", "user"])) as { args: string; token: string; orchid: string };
      expect(out).toEqual({ args: "api user", token: FAKE, orchid: "" });
    } finally {
      if (saved === undefined) delete process.env.ORCHID_ENV_FILE;
      else process.env.ORCHID_ENV_FILE = saved;
    }
    process.env.ORCHID_ENV_FILE = secrets().ORCHID_ENV_FILE;
    try {
      expect(JSON.parse(await execRunner(bin, ["api", "user"]))).toMatchObject({ token: "" });
    } finally {
      if (saved === undefined) delete process.env.ORCHID_ENV_FILE;
      else process.env.ORCHID_ENV_FILE = saved;
    }
  });

  it("the GitHub forge's own classes call gh with no token in the arguments, on every OS", async () => {
    const saved = process.env.ORCHID_ENV_FILE;
    process.env.ORCHID_ENV_FILE = secrets(FAKE).ORCHID_ENV_FILE;
    try {
      const seen: string[][] = [];
      const forge = makeForge("github", "o/r", undefined, {}, async (b, args) => {
        seen.push([b, ...args]);
        return JSON.stringify({ check_runs: [] });
      });
      await forge.ci().checkRuns("abc");
      expect(seen[0]?.slice(0, 2)).toEqual(["gh", "api"]);
      expect(seen.flat().join(" ")).not.toContain(FAKE);
    } finally {
      if (saved === undefined) delete process.env.ORCHID_ENV_FILE;
      else process.env.ORCHID_ENV_FILE = saved;
    }
  });

  it("gives git that talks to a remote a credential helper reading the token from git's environment", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", "https://github.com/o/r.git");
    const env = secrets(FAKE);
    const push = gitInvocation(["push", "origin", "refs/heads/main:refs/heads/main"], repo, env);
    expect(push.args.join(" ")).not.toContain(FAKE);
    expect(push.env[GITHUB_TOKEN_VAR]).toBe(FAKE);
    const config = Object.entries(push.env).filter(([k]) => k.startsWith("GIT_CONFIG_VALUE_")).map(([, v]) => v);
    expect(config.join("\n")).not.toContain(FAKE);
    // Git that stays local gets nothing.
    const status = gitInvocation(["status"], repo, env);
    expect(status.env[GITHUB_TOKEN_VAR]).toBeUndefined();
    const hub = () => "https://github.com/o/r.git";
    expect(gitCredentialEnv(["status"], env, hub)).toEqual({});
    // No token: git is as before.
    expect(gitCredentialEnv(["push", "origin"], secrets(), hub)).toEqual({});
    expect(gitInvocation(["push", "origin", "refs/heads/main:refs/heads/main"], repo, secrets()).env[GITHUB_TOKEN_VAR]).toBeUndefined();
  });

  it("answers git's credential request for github.com with the token, over the owner's own helper", () => {
    const dir = tempDir();
    const global = path.join(dir, "gitconfig");
    writeFileSync(global, "[credential]\n\thelper = \"!f() { echo username=owner; echo password=owner-wide; }; f\"\n");
    const env = { ...secrets(FAKE), GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
    const inv = gitInvocation(["fetch", "https://github.com/o/r.git"], dir, env);
    expect(inv.env[GITHUB_TOKEN_VAR]).toBe(FAKE);
    const fill = (e: NodeJS.ProcessEnv, host: string) => execFileSync("git", ["credential", "fill"], { cwd: dir, env: e, input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8" });
    const got = fill(inv.env, "github.com");
    expect(got).toContain("username=x-access-token");
    expect(got).toContain(`password=${FAKE}`);
    expect(got).not.toContain("owner-wide");
    // Another host keeps the owner's own helper, and so do look-alikes of github.com.
    expect(fill(inv.env, "gitlab.com")).toContain("password=owner-wide");
    for (const host of ["github.com.evil.com", "github.com:8443", "evil.com", "api.github.com"]) {
      const out = fill(inv.env, host);
      expect(out, host).not.toContain(FAKE);
      expect(out, host).toContain("password=owner-wide");
    }
  });

  it("gives the token only to git whose remote is https://github.com", () => {
    const repo = tempRepo();
    const env = secrets(FAKE);
    const remotes: Record<string, string> = {
      ssh: "git@github.com:o/r.git",
      sshurl: "ssh://git@github.com/o/r.git",
      gitlab: "https://gitlab.com/o/r.git",
      lookalike: "https://github.com.evil.com/o/r.git",
      port: "https://github.com:8443/o/r.git",
      plain: "http://github.com/o/r.git",
      local: path.join(tempDir(), "bare.git"),
      hub: "https://github.com/o/r.git",
    };
    for (const [name, url] of Object.entries(remotes)) git(repo, "remote", "add", name, url);
    const token = (args: string[]) => gitInvocation(args, repo, env).env[GITHUB_TOKEN_VAR];
    for (const name of Object.keys(remotes).filter((n) => n !== "hub")) {
      expect(token(["push", name, "refs/heads/main:refs/heads/main"]), name).toBeUndefined();
      expect(token(["fetch", "-q", name, "main"]), name).toBeUndefined();
      expect(token(["ls-remote", remotes[name]!]), name).toBeUndefined();
    }
    expect(token(["push", "-q", "hub", "refs/heads/main:refs/heads/main"])).toBe(FAKE);
    expect(token(["fetch", "-q", "hub", "main"])).toBe(FAKE);
    expect(token(["ls-remote", "--tags", "--refs", "https://github.com/o/r.git"])).toBe(FAKE);
    // A remote that is not there: nothing. No remote named: git picks one of remotes both on this
    // machine and elsewhere, which no one invocation can be hardened for, so it is refused (#317).
    expect(token(["fetch", "nowhere"])).toBeUndefined();
    expect(() => token(["fetch"])).toThrow(/both to this machine and another/);
    // A push URL elsewhere wins for a push.
    git(repo, "remote", "set-url", "--push", "hub", "git@github.com:o/r.git");
    expect(token(["push", "hub", "refs/heads/main:refs/heads/main"])).toBeUndefined();
    expect(token(["fetch", "hub", "main"])).toBe(FAKE);
  });
});

describe("remote and base names in orchid.config.json (#80)", () => {
  it("refuses one that git would read as an option", () => {
    for (const bad of [{ release: { remote: "--upload-pack=touch /tmp/x" } }, { release: { branch: "-x" } }, { merge: { base: "--exec=x" } }]) {
      const repo = tempRepo();
      writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(bad));
      expect(() => loadConfig(repo), JSON.stringify(bad)).toThrow(/does not start with "-"/);
    }
    const ok = tempRepo();
    writeFileSync(path.join(ok, "orchid.config.json"), JSON.stringify({ release: { remote: "upstream", branch: "trunk" }, merge: { base: "trunk" } }));
    expect(loadConfig(ok).release.remote).toBe("upstream");
  });
});
