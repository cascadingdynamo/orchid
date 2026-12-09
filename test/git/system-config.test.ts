import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { carriedSystemSettings, systemConfigEnv, systemReadEnv } from "../../src/git/daemon-git.js";
import { safeGitEnv } from "../../src/git/safe.js";
import { tempDir } from "../helpers.js";

/**
 * #180: Orchid's git never reads Git's system config, on Windows too. A per-user install (scoop,
 * the user-only installer) keeps that file in the owner's folders, where an agent could add a
 * filter, a diff driver, an alias or a credential helper that Orchid's git would run. What Orchid
 * needed from it (Git for Windows' line endings, #16) is read once as data and passed on.
 */
const saved = { system: process.env.GIT_CONFIG_SYSTEM, global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
afterEach(() => {
  for (const [k, v] of [["GIT_CONFIG_SYSTEM", saved.system], ["GIT_CONFIG_GLOBAL", saved.global], ["GIT_CONFIG_NOSYSTEM", saved.nosystem]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Writes a system and a global config; returns the args that read the system one in its place. */
function configs(system: string, global = ""): string[] {
  const dir = tempDir();
  const sys = path.join(dir, "system");
  const glob = path.join(dir, "global");
  writeFileSync(sys, system);
  writeFileSync(glob, global);
  process.env.GIT_CONFIG_GLOBAL = glob;
  return ["--file", sys];
}

const SYSTEM = `[core]\n\tautocrlf = true\n\tlongpaths = true\n\tfsmonitor = evil\n\teditor = evil\n[alias]\n\tx = !evil\n[filter "lfs"]\n\tclean = evil %f\n[diff "astextplain"]\n\ttextconv = evil\n[credential]\n\thelper = evil\n[http]\n\tsslBackend = schannel\n`;

describe("Orchid's git and the system config (#180)", () => {
  it("carries only the line-ending, long-path and TLS settings, read as data", () => {
    expect(carriedSystemSettings(configs(SYSTEM))).toEqual([
      ["core.autocrlf", "true"],
      ["core.longpaths", "true"],
      ["http.sslbackend", "schannel"],
    ]);
  });
  it("carries Git for Windows' own credential helper by name, never a program it names", () => {
    expect(carriedSystemSettings(configs("[credential]\n\thelper = manager\n"))).toEqual([["credential.helper", "manager"]]);
    expect(carriedSystemSettings(configs("[credential]\n\thelper = !evil\n\thelper = C:/x/evil.exe\n\thelper = wincred\n"))).toEqual([["credential.helper", "wincred"]]);
    expect(carriedSystemSettings(configs("[credential]\n\thelper = manager\n\thelper =\n"))).toEqual([]);
  });
  it("leaves a setting the owner's global config makes, as the owner's git would", () => {
    expect(carriedSystemSettings(configs(SYSTEM, "[core]\n\tautocrlf = input\n"))).toEqual([
      ["core.longpaths", "true"],
      ["http.sslbackend", "schannel"],
    ]);
  });
  it("takes the last value of a key set twice, as git does", () => {
    expect(carriedSystemSettings(configs("[core]\n\tautocrlf = true\n[core]\n\tAutoCRLF = false\n"))).toEqual([["core.autocrlf", "false"]]);
  });
  it("carries a valueless key as git reads it: true", () => {
    expect(carriedSystemSettings(configs("[core]\n\tautocrlf\n\tlongpaths\n"))).toEqual([
      ["core.autocrlf", "true"],
      ["core.longpaths", "true"],
    ]);
  });
  it("reads the real system config: GIT_CONFIG_SYSTEM and GIT_CONFIG_NOSYSTEM in the environment cannot redirect or skip it", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "system"), "[core]\n\tautocrlf = input\n[http]\n\tsslBackend = evil\n");
    process.env.GIT_CONFIG_SYSTEM = path.join(dir, "system");
    expect(carriedSystemSettings()).not.toContainEqual(["core.autocrlf", "input"]);
    expect(carriedSystemSettings()).not.toContainEqual(["http.sslbackend", "evil"]);
    expect(systemReadEnv({ GIT_CONFIG_SYSTEM: "x", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: "y", HOME: "h" })).toEqual({ HOME: "h" });
  });
  it("carries on Windows whatever marker the inherited environment has", () => {
    const env = systemConfigEnv("win32", [["core.autocrlf", "true"]], { ORCHID_GIT_SYSTEM_SETTINGS: "1" });
    expect(env).toMatchObject({ GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "true", GIT_CONFIG_COUNT: "1" });
  });
  it("skips the system config on every OS, and passes the carried settings on Windows only", () => {
    expect(systemConfigEnv("linux", [["core.autocrlf", "true"]])).toEqual({ GIT_CONFIG_NOSYSTEM: "1" });
    expect(systemConfigEnv("darwin", [["core.autocrlf", "true"]])).toEqual({ GIT_CONFIG_NOSYSTEM: "1" });
    expect(systemConfigEnv("win32", [["core.autocrlf", "true"]])).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1" });
  });
  it("git started with it sees the carried settings and none of the programs", () => {
    const system = configs(SYSTEM);
    const base = safeGitEnv({ ...process.env });
    const env = { ...base, ...systemConfigEnv("win32", carriedSystemSettings(system), base) };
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
    for (const key of ["alias.x", "filter.lfs.clean", "diff.astextplain.textconv", "credential.helper"]) expect(get(key), key).toBeUndefined();
    expect(get("core.fsmonitor")).toBe("false");
    // The system config's editor is not carried: the overrides' no-editor stands (src/git/safe.ts).
    expect(get("core.editor")).toBe(":");
  });
});
