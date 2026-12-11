import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#304, part of #317 class 4): every socket or pipe Orchid listens on or connects to has a
 * path made by src/daemon/socket-path.ts, which fits the host's limit. Four layers:
 *
 * 1. Only the files listed below open sockets at all (they take from node:net, http, tls and the
 *    like more than a type or isIP), each for the reason given; a new one fails until it is listed.
 * 2. In those files, every listen and connect takes `socketPath`, and every function with that
 *    parameter types it SocketPath; a TCP server listens on a port and host, never a path.
 * 3. A SocketPath is made only in socket-path.ts: no `as SocketPath` elsewhere in src, and no socket
 *    file name or pipe name written out anywhere else (the sandbox's list of system sockets aside).
 * 4. No file-system probe (exists, stat, access) of a socket path, but serveAgents' check for a stale
 *    socket file, which runs on Unix only. On Windows the path is a named pipe, and probing it opens
 *    it as a client, taking one of the daemon's waiting pipe instances: probes in a row made a
 *    listening pipe look gone (#304, Windows CI). Lists of paths that may hold a socket keep it
 *    without probing it (test/authority/sandbox-plan.test.ts checks the sandbox plan's). This layer
 *    knows a probe by "socket" in its argument; test/authority/socket-no-probe.test.ts records
 *    every file-system call the sandbox plan makes, so a probe of the own socket under any name fails.
 *
 * TypeScript then holds every caller: a plain string is not a SocketPath.
 */
const ROOT = path.resolve(__dirname, "../..");
const files = (rel: string): string[] => {
  const full = path.join(ROOT, rel);
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).flatMap((n) => files(path.posix.join(rel, n)));
};
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const SRC = files("src").filter((f) => f.endsWith(".ts"));
const MAKER = "src/daemon/socket-path.ts";

/** Files that open sockets, and why. */
const SOCKET_FILES: Record<string, string> = {
  "src/daemon/rpc.ts": "the daemon's agent sockets: serveAgents listens, answers and callDaemon connect",
};
/** Files that run a TCP server (a port and host, never a socket path). */
const TCP_FILES: Record<string, string> = {
  "src/dashboard.ts": "the dashboard's HTTP server",
};
/** Socket names other than Orchid's own, allowed where they are written: the sandbox hides these system sockets. */
const SYSTEM_SOCKETS: Record<string, string[]> = {
  "src/authority/sandbox.ts": ["/run/docker.sock", "/var/run/docker.sock"],
  // The longest name Claude Code's sandbox gives a socket in a worker's TMPDIR, to leave room for it (#498).
  "src/authority/worker-tmp.ts": ["claude-socks-0123456789abcdef.sock"],
};

/** A file-system probe whose argument names a socket. */
const PROBE = /\b(?:existsSync|statSync|lstatSync|accessSync|exists|stat|lstat|access)\(\s*[^)]*[sS]ocket/g;

const NET_MODULES = "net|http|https|http2|tls|dgram";
/** What a file may take from those modules without opening anything. */
const HARMLESS = new Set(["isIP", "isIPv4", "isIPv6"]);

/** Whether `text` takes from node's network modules anything that opens a socket or server (types and HARMLESS aside). */
export function opensSockets(text: string): boolean {
  for (const m of text.matchAll(new RegExp(`^\\s*import\\s+(?!type\\s)([^;]*?)\\s+from\\s+["'](?:node:)?(?:${NET_MODULES})["']`, "gm"))) {
    const clause = m[1]!.trim();
    const braces = /^\{([^}]*)\}$/.exec(clause);
    if (!braces) return true;
    const names = braces[1]!.split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type "));
    if (names.some((n) => !HARMLESS.has(n.split(/\s+as\s+/)[0]!))) return true;
  }
  // require() and a dynamic import(), unless it only names a type: import("node:http").Server.
  return new RegExp(`(?:require|import)\\(\\s*["'](?:node:)?(?:${NET_MODULES})["']\\s*\\)(?!\\.[A-Z])`).test(text);
}

describe("socket paths come from one function (#304)", () => {
  it("lets only the listed files open sockets or servers", () => {
    const users = SRC.filter((f) => opensSockets(read(f)));
    expect(users.sort()).toEqual([...Object.keys(SOCKET_FILES), ...Object.keys(TCP_FILES)].sort());
  });

  it("listens and connects only on a SocketPath in the socket files", () => {
    for (const f of Object.keys(SOCKET_FILES)) {
      const text = read(f);
      const calls = [...text.matchAll(/\b(?:net\.)?(?:connect|createConnection)\s*\(\s*([^,)]*)|\.listen\s*\(\s*([^,)]*)/g)].filter((m) => !/^\s*(?:async\s+)?(?:function\s+)?(?:connect|createConnection)\s*\(/.test(m[0]));
      expect(calls.length, f).toBeGreaterThan(0);
      for (const m of calls) expect((m[1] ?? m[2])!.trim(), `${f}: ${m[0]}`).toBe("socketPath");
      // Every function taking socketPath types it SocketPath, so its callers must hold one.
      const params = [...text.matchAll(/\bsocketPath\s*:\s*([A-Za-z]+)/g)].map((m) => m[1]);
      expect(params.length, f).toBeGreaterThan(0);
      for (const t of params) expect(t, f).toBe("SocketPath");
    }
    for (const f of Object.keys(TCP_FILES)) {
      for (const m of read(f).matchAll(/\.listen\s*\(\s*([^,)]*)/g)) expect(m[1]!.trim(), `${f}: ${m[0]}`).toBe("port");
    }
  });

  it("makes a SocketPath, a socket file name or a pipe name only in socket-path.ts", () => {
    for (const f of SRC.filter((f) => f !== MAKER)) {
      const text = read(f);
      expect(/\bas\s+SocketPath\b|<SocketPath>/.test(text), `${f} casts to SocketPath`).toBe(false);
      const names = [...text.matchAll(/[^"'`\s]*\.sock\b(?=["'`])/g)].map((m) => m[0]).filter((n) => !(SYSTEM_SOCKETS[f] ?? []).includes(n));
      expect(names, `${f} writes a socket path out`).toEqual([]);
      expect(/\\\\\\\\\.\\\\pipe|\\\\\\\\\?\\\\pipe/i.test(text), `${f} writes a pipe name out`).toBe(false);
    }
  });

  it("probes a socket path on the file system only where it is a file (Unix), never a pipe", () => {
    for (const f of SRC) {
      const text = read(f);
      const probes = [...text.matchAll(PROBE)].map((m) => m[0]);
      if (f !== "src/daemon/rpc.ts") {
        expect(probes, `${f} probes a socket path`).toEqual([]);
        continue;
      }
      // serveAgents' stale-file check, inside its Unix branch.
      expect(probes).toEqual(["existsSync(socket"]);
      const at = text.indexOf("existsSync(socketPath");
      expect(text.lastIndexOf("if (unix) {", at), "the stale-file check is Unix-only").toBeGreaterThan(text.lastIndexOf("\n}", at));
    }
  });

  it("catches what it is meant to catch", () => {
    // The patterns above, on lines a careless change would add.
    expect(opensSockets('import net from "node:net";')).toBe(true);
    expect(opensSockets('import { createServer } from "http";')).toBe(true);
    expect(opensSockets('import { isIP, connect } from "node:net";')).toBe(true);
    expect(opensSockets('const net = await import("node:net");')).toBe(true);
    expect(opensSockets('import { isIP } from "node:net";')).toBe(false);
    expect(opensSockets('import type { Server } from "node:http";')).toBe(false);
    expect(opensSockets('let s: import("node:http").Server;')).toBe(false);
    expect([...'s.listen(path.join(root, "x"))'.matchAll(/\.listen\s*\(\s*([^,)]*)/g)][0]![1]).not.toBe("socketPath");
    expect([...'const p = path.join(root, ".orchid", "run", "agent.sock");'.matchAll(/[^"'`\s]*\.sock\b(?=["'`])/g)].map((m) => m[0])).toEqual(["agent.sock"]);
    expect(/\\\\\\\\\.\\\\pipe/i.test("`\\\\\\\\.\\\\pipe\\\\orchid`")).toBe(true);
    expect([...'if (existsSync(own.socket)) x;'.matchAll(PROBE)].length).toBe(1);
    expect([...'existsSync(path.join(root, "x"))'.matchAll(PROBE)].length).toBe(0);
  });
});
