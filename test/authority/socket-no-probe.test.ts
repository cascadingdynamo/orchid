import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan, sessionCacheDir, worktreesRoot } from "../../src/authority/index.js";
import { agentSocketPath, thisHost, workerSocketPath } from "../../src/daemon/socket-path.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#393 review of #387): making a sandbox plan never touches a session's own socket on the file
 * system, by any name. On Windows the socket is a named pipe, and a probe of a pipe (existsSync,
 * stat, realpath) opens it as a client, taking one of the daemon's waiting pipe instances (#304).
 * The static guard in test/daemon/socket-path-guard.test.ts knows a probe by the word "socket" in
 * its argument, so `existsSync(own)` would pass it; this one records every node:fs call the plan
 * makes, whatever the variable is called.
 */
const calls: unknown[][] = [];
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<Record<string, unknown>>();
  const wrap = (f: (...a: unknown[]) => unknown) => {
    const w = function (this: unknown, ...a: unknown[]) {
      calls.push(a);
      return f.apply(this, a);
    };
    for (const [k, v] of Object.entries(f)) (w as unknown as Record<string, unknown>)[k] = typeof v === "function" ? wrap(v as (...a: unknown[]) => unknown) : v;
    return w;
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fs)) out[k] = typeof v === "function" && /^[a-z]/.test(k) ? wrap(v as (...a: unknown[]) => unknown) : v;
  return { ...out, default: out };
});

describe("a sandbox plan never probes the session's own socket (#393, #304)", () => {
  it("for the orchestrator and a worker, with a socket file or a named pipe", () => {
    const home = tempDir();
    const root = path.join(home, "p", "proj");
    const wt = worktreesRoot(root);
    const cache = sessionCacheDir(root, "A");
    const pipe = "\\\\.\\pipe\\orchid-agent-0123456789abcdef-A";
    const cases = [
      { platform: "linux" as const, session: undefined, own: agentSocketPath(root) as string },
      { platform: "linux" as const, session: { place: path.join(wt, "A"), socket: workerSocketPath(root, "A") as string, cache, tmp: path.join(cache, "tmp") }, own: workerSocketPath(root, "A") as string },
      { platform: "win32" as const, session: { place: path.join(wt, "A"), socket: pipe, cache, tmp: path.join(cache, "tmp") }, own: pipe },
    ];
    for (const c of cases) {
      calls.length = 0;
      const s = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, platform: c.platform, support: { supported: true, missing: [] }, env: {}, socketHost: thisHost(), ...(c.session ? { session: c.session } : {}) }).settings!;
      expect(s.filesystem.allowRead).toContain(c.own);
      expect(calls.length, "the spy records the plan's file-system calls").toBeGreaterThan(0);
      const touched = calls.flat().filter((a) => typeof a === "string" && (a === c.own || a.includes(path.basename(c.own))));
      expect(touched, `${c.platform} ${c.session ? "worker" : "orchestrator"}`).toEqual([]);
    }
  });
});
