import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { carriedSystemSettings, systemConfigEnv } from "../../src/git/daemon-git.js";
import { safeGitEnv } from "../../src/git/safe.js";
import { tempDir } from "../helpers.js";

/**
 * #180: Orchid's git never reads Git's system config, on Windows too. A per-user install (scoop,
 * the user-only installer) keeps that file in the owner's folders, where an agent could add a
 * filter, a diff driver, an alias or a credential helper that Orchid's git would run. What Orchid
 * needed from it (Git for Windows' line endings, #16) is read once as data and passed on.
 */
const saved = { system: process.env.GIT_CONFIG_SYSTEM, global: process.env.GIT_CONFIG_GLOBAL };
afterEach(() => {
  for (const [k, v] of [["GIT_CONFIG_SYSTEM", saved.system], ["GIT_CONFIG_GLOBAL", saved.global]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function configs(system: string, global = "") {
  const dir = tempDir();
  const sys = path.join(dir, "system");
  const glob = path.join(dir, "global");
  writeFileSync(sys, system);
  writeFileSync(glob, global);
  process.env.GIT_CONFIG_SYSTEM = sys;
  process.env.GIT_CONFIG_GLOBAL = glob;
}

const SYSTEM = `[core]\n\tautocrlf = true\n\tlongpaths = true\n\tfsmonitor = evil\n\teditor = evil\n[alias]\n\tx = !evil\n[filter "lfs"]\n\tclean = evil %f\n[diff "astextplain"]\n\ttextconv = evil\n[credential]\n\thelper = evil\n[http]\n\tsslBackend = schannel\n`;

describe("Orchid's git and the system config (#180)", () => {
  it("carries only the line-ending, long-path and TLS settings, read as data", () => {
    configs(SYSTEM);
    expect(carriedSystemSettings()).toEqual([
      ["core.autocrlf", "true"],
      ["core.longpaths", "true"],
      ["http.sslbackend", "schannel"],
    ]);
  });
  it("carries Git for Windows' own credential helper by name, never a program it names", () => {
    configs("[credential]\n\thelper = manager\n");
    expect(carriedSystemSettings()).toEqual([["credential.helper", "manager"]]);
    configs("[credential]\n\thelper = !evil\n\thelper = C:/x/evil.exe\n\thelper = wincred\n");
    expect(carriedSystemSettings()).toEqual([["credential.helper", "wincred"]]);
    configs("[credential]\n\thelper = manager\n\thelper =\n");
    expect(carriedSystemSettings()).toEqual([]);
  });
  it("leaves a setting the owner's global config makes, as the owner's git would", () => {
    configs(SYSTEM, "[core]\n\tautocrlf = input\n");
    expect(carriedSystemSettings()).toEqual([
      ["core.longpaths", "true"],
      ["http.sslbackend", "schannel"],
    ]);
  });
  it("takes the last value of a key set twice, as git does", () => {
    configs("[core]\n\tautocrlf = true\n[core]\n\tAutoCRLF = false\n");
    expect(carriedSystemSettings()).toEqual([["core.autocrlf", "false"]]);
  });
  it("skips the system config on every OS, and passes the carried settings on Windows only", () => {
    expect(systemConfigEnv("linux", [["core.autocrlf", "true"]])).toEqual({ GIT_CONFIG_NOSYSTEM: "1" });
    expect(systemConfigEnv("darwin", [["core.autocrlf", "true"]])).toEqual({ GIT_CONFIG_NOSYSTEM: "1" });
    expect(systemConfigEnv("win32", [["core.autocrlf", "true"]])).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1" });
  });
  it("git started with it sees the carried settings and none of the programs", () => {
    configs(SYSTEM);
    const base = safeGitEnv({ ...process.env });
    const env = { ...base, ...systemConfigEnv("win32", carriedSystemSettings(), base) };
    const get = (key: string) => {
      try {
        return execFileSync("git", ["config", "--get", key], { env, cwd: tempDir(), encoding: "utf8" }).trim();
      } catch {
        return undefined;
      }
    };
    expect(get("core.autocrlf")).toBe("true");
    expect(get("core.longpaths")).toBe("true");
    expect(get("core.hooksPath")).toBeDefined();
    expect(get("http.sslbackend")).toBe("schannel");
    for (const key of ["alias.x", "filter.lfs.clean", "diff.astextplain.textconv", "credential.helper", "core.editor"]) expect(get(key), key).toBeUndefined();
    expect(get("core.fsmonitor")).toBe("false");
  });
});
