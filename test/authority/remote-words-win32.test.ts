import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Guard (#317 class 4): a word rsync reads as another host (`h:x`, `:x`, `host:.netrc`) is read there,
 * not here, so the permission callback gives the remote reason on Windows too, never a local-path one
 * (a drive-relative `h:x`, an alternate data stream `C:\proj\:x`). Linux's CI runs this as Windows
 * reads paths (node:path is path.win32, process.platform "win32"), as windows-paths.test.ts does;
 * the real Windows runners run remote-words.test.ts besides.
 */
vi.mock("node:path", async (load) => {
  const actual = await load<typeof import("node:path")>();
  return { ...actual.win32, default: actual.win32 };
});
/** Drives C: and D: exist (the OS spells their roots `C:\\`). */
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  const native = (p: string, o?: never) => (/^[cd]:[\\/]$/i.test(String(p)) ? String(p)[0]!.toUpperCase() + ":\\" : actual.realpathSync.native(p, o));
  const realpathSync = Object.assign((p: string, o?: never) => actual.realpathSync(p, o), { native });
  const mocked = { ...actual, realpathSync };
  return { ...mocked, default: mocked };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { ...platform, value: "win32" });
afterAll(() => Object.defineProperty(process, "platform", platform));

vi.resetModules();
const { decidePermission } = await import("../../src/supervisor/permissions.js");
const { DEFAULT_CONFIG } = await import("../../src/config.js");

const config = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, "rsync"], workerBash: [...DEFAULT_CONFIG.workerBash, "rsync"] };
const root = "C:\\proj";

describe("an rsync word naming another host gets the remote reason on Windows (#317 class 4)", () => {
  it("refuses it as remote, or asks in restricted mode, never as a local path", () => {
    for (const command of ["rsync -a src/ dst/ --include=h:x", "rsync -a src/ :x", "rsync -a host:.netrc .", "rsync -a src/ host::mod/"]) {
      for (const agentId of [undefined, "w1"]) {
        for (const restricted of [false, true]) {
          const d = decidePermission("Bash", { command }, { root, cwd: root, restricted, ...(agentId ? { agentId, worktree: root } : {}) }, config);
          const who = `${agentId ? "worker" : "orchestrator"}${restricted ? " (restricted)" : ""}: ${command}`;
          expect(d.allow, who).toBe(false);
          const reason = (d as { reason: string }).reason;
          expect(reason, who).toMatch(/another host|agents write only inside their own place/);
          expect(reason, who).not.toMatch(/drive-relative|alternate data stream|credentials/);
        }
      }
    }
  });
});
