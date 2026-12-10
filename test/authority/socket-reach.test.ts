import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan, sessionCacheDir, worktreesRoot } from "../../src/authority/index.js";
import { FICTIONAL_HOME } from "../automount-paths.js";
import { agentSocketPath, socketFolders, socketRoots, workerSocketPath, type SocketHost } from "../../src/daemon/socket-path.js";

/**
 * Guard (#393, part of #317 class 5: one rule in one path only): every session's sandbox, the
 * orchestrator's included, hides every other session's socket and shows its own, wherever
 * orchidSocketPath put them. The sandbox's socket denies come from socketFolders, the list
 * orchidSocketPath places sockets from, so a socket folder added or moved there can't fall outside
 * the denies; this checks it for every layout: a short project (`.orchid/run`), a deep one (the
 * daemon's temp folder), a deep one with a long temp folder (/tmp), and one deep enough that the
 * shared socket stays in `.orchid/run` while a long-named worker's goes to the temp folder.
 *
 * Readable is bubblewrap's model of the plan (Linux): of the rules that cover a path, the deepest
 * decides, and an allow at the same depth as a deny counts as readable (the strict side). On macOS a
 * socket is reached through allowUnixSockets (Seatbelt's network rule), not a read of its file, so
 * the test also asserts that list holds only the session's own socket. The real runtime is probed in
 * test/authority/guarantees-probe.test.ts (Linux and macOS CI).
 */
const UID = 1000;
const host = (platform: NodeJS.Platform, tmpdir: string): SocketHost => ({ platform, tmpdir, uid: UID, real: (p) => path.posix.resolve(p) });

const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
const depth = (p: string) => p.split("/").filter(Boolean).length;

/** Whether the plan's filesystem rules leave `p` readable. */
function readable(fs: { denyRead: string[]; allowRead: string[]; allowWrite: string[] }, p: string): boolean {
  const rules = [...fs.denyRead.map((d) => ({ d, allow: false })), ...[...fs.allowRead, ...fs.allowWrite].map((d) => ({ d, allow: true }))].filter((r) => under(p, r.d));
  if (!rules.length) return true;
  const deepest = Math.max(...rules.map((r) => depth(r.d)));
  return rules.some((r) => r.allow && depth(r.d) === deepest);
}

const WORKERS = ["A", "B", "implementer-0123456789abcdef-0123456789", "not a plain/name"];

/** The layouts: where each socket goes, checked so each layout really is the one named. */
function layouts(platform: "linux" | "darwin") {
  const limit = platform === "linux" ? 107 : 103;
  const home = FICTIONAL_HOME;
  const short = path.posix.join(home, "p", "proj");
  const deep = path.posix.join(home, "p", "d".repeat(120), "proj");
  // The shared socket and short-named workers' fit in .orchid/run; a long-named or hashed one's do not.
  const fill = limit - Buffer.byteLength(path.posix.join(home, "p", "/", ".orchid", "run", "agent.sock")) - 1;
  const edge = path.posix.join(home, "p", "e".repeat(fill));
  return [
    { name: "short project", root: short, host: host(platform, "/var/tmp/x"), where: (s: string) => under(s, path.posix.join(short, ".orchid", "run")) },
    { name: "deep project", root: deep, host: host(platform, "/var/tmp/x"), where: (s: string) => under(s, `/var/tmp/x/orchid-${UID}`) },
    { name: "deep project, long temp folder", root: deep, host: host(platform, "/var/" + "t".repeat(90)), where: (s: string) => under(s, `/tmp/orchid-${UID}`) },
    { name: "shared socket in the project, a worker's in the temp folder", root: edge, host: host(platform, "/var/tmp/x"), where: (s: string, who?: string) => (who === WORKERS[2] || who === WORKERS[3] ? under(s, `/var/tmp/x/orchid-${UID}`) : under(s, path.posix.join(edge, ".orchid", "run"))) },
  ].map((l) => ({ ...l, home }));
}

function roles(root: string, h: SocketHost) {
  const wt = worktreesRoot(root);
  return [
    { who: undefined as string | undefined, socket: agentSocketPath(root, h) as string, session: undefined },
    ...WORKERS.map((who) => {
      const socket = workerSocketPath(root, who, h) as string;
      const cache = sessionCacheDir(root, who.replace(/[^A-Za-z0-9-]/g, "_"));
      return { who: who as string | undefined, socket, session: { place: path.posix.join(wt, who.replace(/[^A-Za-z0-9-]/g, "_")), socket, cache, tmp: path.posix.join(cache, "tmp") } };
    }),
  ];
}

describe("every session's sandbox hides every other session's socket, in every socket layout (#393)", () => {
  for (const platform of ["linux", "darwin"] as const) {
    for (const l of layouts(platform)) {
      it(`${platform}: ${l.name}`, () => {
        const all = roles(l.root, l.host);
        for (const r of all) expect(l.where(r.socket, r.who), `${r.who ?? "orchestrator"}: ${r.socket}`).toBe(true);
        for (const me of all) {
          const plan = sandboxPlan({ root: l.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: l.home, tmp: "/tmp", platform, support: { supported: true, missing: [] }, env: {}, places: [], exists: () => true, socketHost: l.host, ...(me.session ? { session: me.session } : {}) });
          const s = plan.settings!;
          const role = me.who ?? "orchestrator";
          expect(s.network.allowUnixSockets, role).toEqual([me.socket]);
          expect(readable(s.filesystem, me.socket), `${role} reads its own socket ${me.socket}`).toBe(true);
          for (const other of all.filter((o) => o !== me)) {
            expect(readable(s.filesystem, other.socket), `${role} reaches ${other.who ?? "the orchestrator"}'s socket ${other.socket}`).toBe(false);
          }
          // No session writes any socket's folder, its own included.
          for (const r of all) expect(s.filesystem.denyWrite.some((d) => under(r.socket, d)), `${role} may write ${r.socket}`).toBe(true);
        }
      });
    }
  }

  it("denies the folders the sockets are placed from, not a copy of them", () => {
    const h = host("linux", "/var/tmp/x");
    const root = path.posix.join(FICTIONAL_HOME, "p", "proj");
    expect(socketFolders(root, h)).toEqual([path.posix.join(root, ".orchid", "run"), ...socketRoots(h)]);
    for (const session of [undefined, roles(root, h)[1]!.session]) {
      const s = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: FICTIONAL_HOME, tmp: "/tmp", platform: "linux", support: { supported: true, missing: [] }, env: {}, places: [], exists: () => true, socketHost: h, ...(session ? { session } : {}) }).settings!;
      expect(s.filesystem.denyRead).toEqual(expect.arrayContaining(socketFolders(root, h)));
    }
  });

  it("names the project's socket folder in the host's own path form, on Windows too", () => {
    // The folder is joined in the host's flavour: a Windows root with posix joins gave
    // C:\...\proj/.orchid/run, which matches no path the rest of the plan makes (Windows CI, #482).
    const win: SocketHost = { platform: "win32", tmpdir: "C:\\Users\\u\\AppData\\Local\\Temp", uid: undefined, real: (p) => p };
    const winRoot = "C:\\Users\\u\\p\\proj";
    expect(socketFolders(winRoot, win)).toEqual(["C:\\Users\\u\\p\\proj\\.orchid\\run"]);
    expect(socketFolders(winRoot, win)).toEqual([path.win32.join(winRoot, ".orchid", "run")]);
    for (const platform of ["linux", "darwin"] as const) {
      const h = host(platform, "/var/tmp/x");
      expect(socketFolders("/home/u/p/proj", h)[0]).toBe("/home/u/p/proj/.orchid/run");
    }
  });

  it("catches what it is meant to catch", () => {
    // The orchestrator's plan as it was before #393: .orchid/run left readable.
    const run = path.posix.join(FICTIONAL_HOME, "p", "proj", ".orchid", "run");
    const fs = { denyRead: [path.posix.join(FICTIONAL_HOME, "p"), `/var/tmp/x/orchid-${UID}`], allowRead: [path.posix.join(FICTIONAL_HOME, "p", "proj"), `${run}/agent.sock`], allowWrite: ["/tmp"] };
    expect(readable(fs, `${run}/w-A.sock`)).toBe(true);
    expect(readable({ ...fs, denyRead: [...fs.denyRead, run] }, `${run}/w-A.sock`)).toBe(false);
    expect(readable({ ...fs, denyRead: [...fs.denyRead, run] }, `${run}/agent.sock`)).toBe(true);
    // An allow at the deny's own depth counts as readable.
    expect(readable({ denyRead: [run], allowRead: [run], allowWrite: [] }, `${run}/w-A.sock`)).toBe(true);
  });
});
