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
const { destructiveCommand } = await import("../../src/authority/destructive.js");

const config = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, "rsync"], workerBash: [...DEFAULT_CONFIG.workerBash, "rsync"] };
const root = "C:\\proj";
const { REMOTE_LANDINGS } = await import("./remote-landings.js");

describe("an rsync word naming another host gets the remote reason on Windows (#317 class 4)", () => {
  it("refuses it as remote, or asks in restricted mode, never as a local path", () => {
    // Each local-path rule once: drive-relative (unplacedInCommand), alternate data stream (pathHitInCommand,
    // the hook's landing), the restricted place a write must stay in (restrictedTier: host::mod/, the daemon
    // form, and host:/tmp/x), and a delete (destructiveCommand: --delete into a remote target).
    for (const command of ["rsync -a src/ :x", "rsync -a host:.netrc .", "rsync -a src/ host::mod/", "rsync -a src/ host:/tmp/x", "rsync -a --delete src/ host:x", "rsync -a --delete src/ host::mod/"]) {
      for (const agentId of [undefined, "w1"]) {
        for (const restricted of [false, true]) {
          const d = decidePermission("Bash", { command }, { root, cwd: root, restricted, ...(agentId ? { agentId, worktree: root } : {}) }, config);
          const who = `${agentId ? "worker" : "orchestrator"}${restricted ? " (restricted)" : ""}: ${command}`;
          expect(d.allow, who).toBe(false);
          const reason = (d as { reason: string }).reason;
          // Restricted mode asks the owner about it, with the remote reason; elsewhere it is refused with it.
          expect(reason, who).toMatch(/another host for host:path, and starts ssh/);
          expect(Boolean((d as { ask?: unknown }).ask), who).toBe(restricted);
        }
      }
    }
  });

  it("reads an rsync --delete into another host as no delete here", () => {
    const state = { changed: [], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1" };
    for (const command of ["rsync -a --delete src/ host:x", "rsync -a --delete src/ host::mod/", "rsync -a --delete src/ :x"]) {
      expect(destructiveCommand(command, { root, cwd: root, base: "main", state, tmp: "C:\\tmp" }), command).toBeUndefined();
    }
    // A local target is still judged (here a folder outside the project, which is never deleted into without a question).
    expect(destructiveCommand("rsync -a --delete src/ D:\\elsewhere", { root, cwd: root, base: "main", state, tmp: "C:\\tmp" })).toBeDefined();
  });

  // #317 review: what a remote source copies HERE lands as its remote path's last name, judged as one.
  // C:\proj is not on this disk, so `.` is no folder now and nothing lands in it: the target is written
  // `./` here (a folder rsync makes); remote-words.test.ts runs `.` on the real disk of every host.
  it("refuses a remote source that lands on Orchid's state, git's or Claude's files here, in every context", () => {
    for (const command of REMOTE_LANDINGS.map((c) => c.replace(/ \.$/, " ./"))) {
      for (const agentId of [undefined, "w1"]) {
        for (const restricted of [false, true]) {
          const d = decidePermission("Bash", { command }, { root, cwd: root, restricted, ...(agentId ? { agentId, worktree: root } : {}) }, config);
          const who = `${agentId ? "worker" : "orchestrator"}${restricted ? " (restricted)" : ""}: ${command}`;
          expect(d.allow, who).toBe(false);
          expect((d as { ask?: unknown }).ask, who).toBeUndefined();
          expect((d as { reason: string }).reason, who).toMatch(/writes \.[\\/]\.(orchid|git|claude)/);
        }
      }
    }
  });

  // #317 review: an option word after a path is an option to rsync's own parser, naming a file HERE
  // (`--exclude-from=h:x` reads the drive-relative file h:x; --password-file's is sent to a daemon). Only
  // a reading that stops at the first path calls it remote; the drive-relative check judges it in every reading.
  it("refuses an option word's drive-relative value after a path, in every context", () => {
    for (const command of ["rsync -a a/ out/ --exclude-from=h:x", "rsync -a a/ out/ --compare-dest=h:x", "rsync -a a/ out/ --password-file=h:x", "rsync -a src/ dst/ --include=h:x"]) {
      for (const agentId of [undefined, "w1"]) {
        for (const restricted of [false, true]) {
          const d = decidePermission("Bash", { command }, { root, cwd: root, restricted, ...(agentId ? { agentId, worktree: root } : {}) }, config);
          const who = `${agentId ? "worker" : "orchestrator"}${restricted ? " (restricted)" : ""}: ${command}`;
          expect(d.allow, who).toBe(false);
          expect((d as { ask?: unknown }).ask, who).toBeUndefined();
          expect((d as { reason: string }).reason, who).toMatch(/h:x is a drive-relative path/);
        }
      }
    }
  });

  // #317 review: a credential path a line NAMES outranks the policy's reason; one a word only holds or may reach
  // (a path Orchid can't resolve: `:o.tgz` here, the unmapped drive W:) does not, so the more specific reason stays.
  it("keeps the policy's reason where a word only may reach a credential: tar's archive", () => {
    const tarConfig = { ...config, orchestratorBash: [...config.orchestratorBash, "tar"], workerBash: [...config.workerBash, "tar"] };
    const tar = decidePermission("Bash", { command: "tar -czfh:o.tgz src" }, { root, cwd: root }, tarConfig);
    expect(tar.allow).toBe(false);
    expect((tar as { reason: string }).reason).toMatch(/rsh|drive-relative/);
  });

  it("keeps the policy's reason where a word only may reach a credential: an unmapped drive", () => {
    const wt = "C:\\proj-worktrees\\w1";
    // On the real runner `cd /w` is W:\ (permissions.test.ts); here the drive is written out.
    const d = decidePermission("Bash", { command: "mkdir C:/x && ls W:/" }, { root, cwd: wt, agentId: "w1", worktree: wt }, DEFAULT_CONFIG);
    expect(d.allow).toBe(false);
    expect((d as { reason: string }).reason).toContain("Write and Edit tools");
  });
});
