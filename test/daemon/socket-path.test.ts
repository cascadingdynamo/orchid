import { chmodSync, lstatSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callDaemon, serveAgents, type AgentServer } from "../../src/daemon/rpc.js";
import { agentSocketPath, orchidSocketPath, prepareSocketFolder, socketFits, socketLimit, socketRoots, thisHost, workerSocketPath, type SocketHost, type SocketPath } from "../../src/daemon/socket-path.js";
import { tempDir } from "../helpers.js";

/**
 * #304, #317 class 4: every socket path Orchid makes fits the host's limit, whatever the project's
 * path. Simulated hosts resolve no links (real is the identity), so the same expectations hold on
 * every machine the suite runs on.
 */
const same = (p: string) => p;
const PROFILES: Record<string, SocketHost> = {
  // macOS's own temp folder, real: 56 bytes before Orchid's folder.
  darwin: { platform: "darwin", tmpdir: "/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T", uid: 501, real: same },
  // A temp folder too long for any socket in it: /tmp is the last resort.
  "darwin, long TMPDIR": { platform: "darwin", tmpdir: "/Users/someone/" + "t".repeat(120), uid: 501, real: same },
  linux: { platform: "linux", tmpdir: "/tmp", uid: 1000, real: same },
  "linux, XDG-style TMPDIR": { platform: "linux", tmpdir: "/run/user/1000/tmp", uid: 1000, real: same },
  freebsd: { platform: "freebsd", tmpdir: "/tmp", uid: 1001, real: same },
  win32: { platform: "win32", tmpdir: "C:\\Users\\someone\\AppData\\Local\\Temp", uid: undefined, real: same },
};

/** A project path of exactly `bytes` bytes on `host`, with a multi-byte name in it (2 bytes a character). */
function project(host: SocketHost, bytes: number, tail = "p"): string {
  const head = host.platform === "win32" ? "C:\\Users\\someone\\é" : "/Users/someone/é";
  const p = head + "x".repeat(bytes - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
  expect(Buffer.byteLength(p)).toBe(bytes);
  return p;
}

const AGENTS = ["w1", "reviewer-7", "a".repeat(64), "b".repeat(300), "has space/and slash", "é-agent", ".", ".."];

describe("orchidSocketPath (#304)", () => {
  for (const [name, host] of Object.entries(PROFILES)) {
    for (const bytes of [50, 100, 200, 1000]) {
      it(`fits ${name}'s limit for a ${bytes}-byte project, stable for one project and distinct for two`, () => {
        const root = project(host, bytes);
        const other = project(host, bytes, "q");
        const all = [agentSocketPath(root, host), ...AGENTS.map((a) => workerSocketPath(root, a, host))];
        for (const p of all) expect(socketFits(p, host.platform), p).toBe(true);
        expect(socketLimit(host.platform)).toBe(host.platform === "win32" ? 256 : host.platform === "linux" ? 107 : 103);
        // Stable: the same project and agent get the same path.
        expect([agentSocketPath(root, host), ...AGENTS.map((a) => workerSocketPath(root, a, host))]).toEqual(all);
        // Distinct: every socket of a project is its own, and another project shares none.
        expect(new Set(all).size).toBe(all.length);
        const theirs = [agentSocketPath(other, host), ...AGENTS.map((a) => workerSocketPath(other, a, host))];
        for (const p of theirs) expect(all).not.toContain(p);
      });
    }
  }

  it("keeps a project's own .orchid/run while the socket fits there, as before", () => {
    const host = PROFILES.darwin!;
    expect(agentSocketPath("/Users/someone/proj", host)).toBe("/Users/someone/proj/.orchid/run/agent.sock");
    expect(workerSocketPath("/Users/someone/proj", "w1", host)).toBe("/Users/someone/proj/.orchid/run/w-w1.sock");
    // One byte past macOS's limit there, the per-user folder in the temp folder takes it.
    const deep = "/Users/someone/" + "d".repeat(103 - "/Users/someone/".length - "/.orchid/run/agent.sock".length + 1);
    expect(agentSocketPath(deep, host).startsWith(`${host.tmpdir}/orchid-501/`)).toBe(true);
    expect(agentSocketPath(deep, PROFILES["darwin, long TMPDIR"]!).startsWith("/tmp/orchid-501/")).toBe(true);
  });

  it("names a project by its canonical path: a link to it gets its sockets", () => {
    const dir = tempDir();
    const real = path.join(dir, "r".repeat(120));
    mkdirSync(real);
    const link = path.join(dir, "l".repeat(120));
    symlinkSync(real, link, "dir");
    const host = thisHost();
    // Past the limit in the project itself, so both go to the per-user folder, by the real path's hash.
    expect(orchidSocketPath(link, undefined, host)).toBe(orchidSocketPath(real, undefined, host));
  });
});

describe.skipIf(process.platform === "win32")("listening and connecting with a deep project, on disk (#304)", () => {
  const servers: AgentServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  it("serves a 200-byte project's agents and a worker in a private per-user folder", async () => {
    const base = tempDir();
    const root = path.join(base, "p".repeat(200 - Buffer.byteLength(base) - 1));
    expect(Buffer.byteLength(root)).toBe(200);
    mkdirSync(root);
    const shared = agentSocketPath(root);
    const worker = workerSocketPath(root, "w1");
    for (const p of [shared, worker]) {
      expect(socketFits(p)).toBe(true);
      expect(socketRoots().some((r) => p.startsWith(r + "/"))).toBe(true);
    }
    servers.push(await serveAgents(shared, async () => 7));
    servers.push(await serveAgents(worker, async () => 9));
    for (const dir of [path.dirname(shared), path.dirname(path.dirname(shared))]) {
      const st = lstatSync(dir);
      expect(st.isDirectory() && !st.isSymbolicLink()).toBe(true);
      expect(st.mode & 0o777).toBe(0o700);
    }
    expect(statSync(shared).mode & 0o777).toBe(0o600);
    const io = { out: () => {}, err: () => {}, stdin: async () => "" };
    expect(await callDaemon(shared, { argv: ["status"], cwd: root, identity: {} }, io)).toBe(7);
    expect(await callDaemon(worker, { argv: ["status"], cwd: root, identity: {} }, io)).toBe(9);
  });

  /** A host whose temp folder is a fresh one, so its per-user folder can be planted first. */
  function plantedHost(uid = thisHost().uid): { host: SocketHost; root: string; socket: SocketPath } {
    const host = { ...thisHost(), tmpdir: tempDir(), uid };
    const root = socketRoots(host)[0]!;
    // Where orchidSocketPath puts a deep project's socket on this host (its length aside).
    return { host, root, socket: path.join(root, "0123456789abcdef", "agent.sock") as SocketPath };
  }

  it("refuses a per-user folder that is a link, open to others, or another user's, and never repairs it", () => {
    const linked = plantedHost();
    const elsewhere = tempDir();
    symlinkSync(elsewhere, linked.root, "dir");
    expect(() => prepareSocketFolder(linked.socket, linked.host)).toThrow(/is a link/);

    const open = plantedHost();
    mkdirSync(open.root, { mode: 0o700 });
    chmodSync(open.root, 0o755);
    expect(() => prepareSocketFolder(open.socket, open.host)).toThrow(/is open to other users/);
    expect(statSync(open.root).mode & 0o777).toBe(0o755);

    // Made by this user, so to a daemon running as the next uid it is another user's.
    const theirs = plantedHost((thisHost().uid ?? 0) + 1);
    mkdirSync(theirs.root, { mode: 0o700 });
    expect(() => prepareSocketFolder(theirs.socket, theirs.host)).toThrow(/belongs to another user/);

    // The project's own folder inside is checked the same way.
    const inner = plantedHost();
    mkdirSync(inner.root, { mode: 0o700 });
    symlinkSync(elsewhere, path.dirname(inner.socket), "dir");
    expect(() => prepareSocketFolder(inner.socket, inner.host)).toThrow(/is a link/);

    const fine = plantedHost();
    prepareSocketFolder(fine.socket, fine.host);
    expect(statSync(path.dirname(fine.socket)).mode & 0o777).toBe(0o700);
  });
});
