import { readdirSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readToolProcessProblem } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { globMatches } from "../../src/shell/glob.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * #447, class: a refusal's reason depended on the host. The /proc identity rule (no read tool reaches
 * another process's memory, command line or environment) ran only after the Glob pattern was expanded
 * on disk and after the credential check followed each path's links. So on a machine with more than
 * 512 processes the glob cap answered first ("matches more than 512 entries"), and a PID that is a live
 * process of the same user (its cwd and root links readable) answered as a credential. Both were still
 * refusals, but which rule spoke depended on what ran on the machine.
 *
 * Guard: the rule decides from the names and the pattern alone, before any glob is expanded or link
 * followed. Here /proc lists 600 extra process folders (node:fs wrapped), and the PIDs used are this
 * test's own process, live and the user's, so every rule that reads the disk sees the worst host.
 */
const FAKE_PIDS = Array.from({ length: 600 }, (_, i) => String(9_000_000 + i));

// node:fs's own export, synced into every ES module's named import (module.syncBuiltinESMExports), so
// the glob expander sees it however early it was loaded (a vi.mock misses a module the setup files loaded).
const fsExports = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const realReaddir = fsExports.readdirSync;
beforeAll(() => {
  fsExports.readdirSync = ((p: unknown, ...rest: unknown[]) => {
    const out = (realReaddir as (...a: unknown[]) => unknown)(p, ...rest);
    return String(p).replace(/\/+$/, "") === "/proc" && rest.every((r) => r === undefined) ? [...(out as string[]), ...FAKE_PIDS] : out;
  }) as typeof realReaddir;
  syncBuiltinESMExports();
});
afterAll(() => {
  fsExports.readdirSync = realReaddir;
  syncBuiltinESMExports();
});

const PROC = /another process's memory, command line or environment \(\/proc\)/;
const pid = process.pid;

describe("the /proc identity rule decides before the disk does (#447)", () => {
  it.runIf(process.platform === "linux")("the fake /proc is past the glob cap, so a rule that expanded first would answer with the cap", () => {
    expect(readdirSync("/proc").length).toBeGreaterThan(600);
    expect(globMatches("/proc/*/environ")).toBeUndefined();
  });

  it("refuses every read tool's reach into a process folder with the /proc reason, whatever the host runs", () => {
    const root = tempDir();
    const ctx = { root, cwd: root, agentId: "sub-1" };
    for (const [tool, input] of [
      // The glob cap (more than 512 processes) used to speak first.
      ["Glob", { pattern: "/proc/*/environ" }],
      ["Glob", { pattern: "/proc/[0-9]*/cmdline" }],
      ["Glob", { path: "/proc", pattern: "*/environ" }],
      // A live PID of this user: its cwd and root links resolve, and the credential check used to speak first.
      ["Read", { file_path: `/proc/${pid}/cwd/x` }],
      ["Read", { file_path: `/proc/${pid}/root/etc/hostname` }],
      ["Read", { file_path: `/proc/${pid}/task/${pid}/environ` }],
      ["Read", { file_path: "/proc/self/cwd" }],
      ["Grep", { pattern: "x", path: `/proc/${pid}` }],
      ["LS", { path: `/proc/${pid}/fd` }],
      ["Glob", { pattern: `/proc/${pid}/*` }],
      // A PID that cannot exist (beyond pid_max) reads the same.
      ["Read", { file_path: "/proc/4294967296/environ" }],
      // The pattern by its alternatives and globs, not only its text (these were allowed).
      ["Glob", { pattern: "{/proc/self,/nonexistent}/environ" }],
      ["Glob", { pattern: "/{proc,x}/self/environ" }],
      ["Glob", { pattern: "/pro[c]/self/environ" }],
      ["Glob", { pattern: "/pro?/1/environ" }],
      // Glob's pattern is relative to its path (#353 item 1; these were allowed).
      ["Glob", { path: "/etc", pattern: "../proc/self/environ" }],
      ["Glob", { path: "/etc", pattern: "../proc/*/environ" }],
    ] as const) {
      const d = decidePermission(tool, input, ctx, DEFAULT_CONFIG);
      expect(d.allow, `${tool} ${JSON.stringify(input)}`).toBe(false);
      expect(d.allow ? "" : d.reason, `${tool} ${JSON.stringify(input)}`).toMatch(PROC);
      // The hook (src/hooks/handlers.ts) asks the same shared rule, with no disk in the answer.
      expect(readToolProcessProblem(tool, input, root), `hook: ${tool} ${JSON.stringify(input)}`).toMatch(PROC);
    }
    // System-wide files stay readable, and a pattern that only names /proc's own entry is no process folder.
    expect(decidePermission("Read", { file_path: "/proc/cpuinfo" }, ctx, DEFAULT_CONFIG).allow).toBe(true);
    expect(readToolProcessProblem("Glob", { pattern: "/pro?/cpuinfo" }, root)).toBeUndefined();
    expect(readToolProcessProblem("Glob", { pattern: "src/**/*.ts" }, root)).toBeUndefined();
  });

  it.runIf(process.platform === "linux")("a Bash word that names a per-process link is refused for the link, not for the glob cap", () => {
    const root = tempDir();
    const ctx = { root, cwd: root, agentId: "sub-1" };
    for (const command of ["cat /proc/*/cwd", `ls /proc/*/task/${pid}/root`, "cat /proc/[0-9]*/exe"]) {
      const d = decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG);
      expect(d.allow, command).toBe(false);
      expect(d.allow ? "" : d.reason, command).toMatch(/goes through \/proc or \/dev\/fd/);
    }
  });
});
