import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan, sessionCacheDir, worktreesRoot } from "../../src/authority/sandbox.js";
import { otherWorkerTmps, prepareWorkerTmp, removeWorkerTmp, SANDBOX_SOCKET_NAME, tmpFits, tmpLimit, workerTmpDir, workerTmpRoots } from "../../src/authority/worker-tmp.js";
import { socketFits, thisHost, type SocketHost } from "../../src/daemon/socket-path.js";
import { onCleanup, tempDir } from "../helpers.js";

/**
 * #498, #317 class 4 (a path Orchid chooses must fit every limit of what goes in it): a worker's
 * TMPDIR always leaves room for the network bridge sockets Claude Code's sandbox makes in it, however
 * deep the project and whatever its folder names hold. Simulated hosts resolve no links.
 */
const same = (p: string) => p;
const HOSTS: Record<string, SocketHost> = {
  linux: { platform: "linux", tmpdir: "/tmp", uid: 1000, real: same },
  "linux, long TMPDIR": { platform: "linux", tmpdir: "/home/someone/.cache/" + "t".repeat(60), uid: 1000, real: same },
  darwin: { platform: "darwin", tmpdir: "/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T", uid: 501, real: same },
  freebsd: { platform: "freebsd", tmpdir: "/tmp", uid: 1001, real: same },
};

/** The owner's project from #498, and deeper ones, with spaces and a multi-byte name. */
const PROJECTS = [
  "/home/deck/Desktop/claude-test/lint checker tests/orchid-full",
  "/Users/someone/Library/Mobile Documents/com~apple~CloudDocs/Projects/client é work/a long project name",
  "/home/someone/" + "deep folder/".repeat(30) + "repo",
];
const AGENTS = ["worker-1", "w1", "a".repeat(64)];

describe("a worker's temp folder (#498)", () => {
  it("leaves room for every socket sandbox-runtime makes in TMPDIR: its bridges, its mux and its violation monitor", () => {
    // If sandbox-runtime renames a socket it makes in TMPDIR, or adds one, this fails, so the room left follows it.
    const require = createRequire(import.meta.url);
    const dir = path.join(path.dirname(require.resolve("@anthropic-ai/sandbox-runtime")), "sandbox");
    const src = (f: string) => readFileSync(path.join(dir, f), "utf8");
    const linux = src("linux-sandbox-utils.js");
    const mux = src("mux-proxy.js");
    const monitor = src("linux-violation-monitor.js");
    expect(linux).toContain("const socketId = randomBytes(8).toString('hex');");
    const bridges = [...linux.matchAll(/join\(tmpdir\(\), `(claude-[a-z]+-)\$\{socketId\}(\.sock)`\)/g)].map((m) => m[1]! + "f".repeat(16) + m[2]!);
    expect(bridges).toEqual(["claude-http-ffffffffffffffff.sock", "claude-socks-ffffffffffffffff.sock"]);
    // A pid is at most 7 digits on Linux (pid_max 4194304), the sequence a few base-36 digits.
    expect(mux).toContain("join(tmpdir(), `srt-mux-${process.pid}-${(backendSeq++).toString(36)}.sock`)");
    // mkdtemp adds 6 characters.
    expect(monitor).toContain("mkdtempSync(join(tmpdir(), 'srt-obs-'))");
    expect(monitor).toContain("join(sockDir, `s${randomBytes(4).toString('hex')}.sock`)");
    const names = [...bridges, `srt-mux-${"9".repeat(7)}-zzz.sock`, `srt-obs-XXXXXX/s${"f".repeat(8)}.sock`];
    for (const n of names) expect(n.length, n).toBeLessThanOrEqual(SANDBOX_SOCKET_NAME.length);
    // No other socket name in the sandbox code than these.
    const all = readdirSync(dir).filter((f) => f.endsWith(".js")).flatMap((f) => [...src(f).matchAll(/\.sock`/g)].map(() => f));
    expect(all.sort()).toEqual(["linux-sandbox-utils.js", "linux-sandbox-utils.js", "linux-violation-monitor.js", "mux-proxy.js"]);
  });

  it("is too long in the agent cache of the owner's project, which is why every command failed there", () => {
    const owner = "/home/deck/Desktop/claude-test/lint checker tests/orchid-full-worktrees/.agent-cache/worker-1/tmp";
    expect(Buffer.byteLength(owner)).toBe(97);
    expect(tmpFits(owner, "linux")).toBe(false);
    expect(tmpLimit("linux")).toBe(72);
    expect(tmpLimit("darwin")).toBe(68);
  });

  for (const [name, host] of Object.entries(HOSTS)) {
    it(`leaves room for the bridge sockets on ${name}, for every project and agent, stable and distinct`, () => {
      for (const root of PROJECTS) {
        const all = AGENTS.map((a) => workerTmpDir(root, a, host));
        for (const t of all) {
          expect(socketFits(path.posix.join(t, SANDBOX_SOCKET_NAME), host.platform), t).toBe(true);
          expect(t).not.toMatch(/ /);
        }
        expect(AGENTS.map((a) => workerTmpDir(root, a, host))).toEqual(all);
        expect(new Set(all).size).toBe(all.length);
        for (const other of PROJECTS.filter((p) => p !== root)) for (const a of AGENTS) expect(all).not.toContain(workerTmpDir(other, a, host));
      }
    });
  }

  it("stays in the agent cache while it fits there, as before", () => {
    const host = HOSTS.linux!;
    expect(workerTmpDir("/home/u/p", "w1", host)).toBe(path.join(sessionCacheDir("/home/u/p", "w1"), "tmp"));
    // The owner's project: in the per-user folder under the daemon's temp folder.
    expect(workerTmpDir(PROJECTS[0]!, "worker-1", host)).toMatch(/^\/tmp\/orchid-tmp-1000\/[0-9a-f]{16}\/worker-1$/);
    // macOS's own temp folder is too long for it: /tmp.
    expect(workerTmpDir(PROJECTS[1]!, "worker-1", HOSTS.darwin!)).toMatch(/^\/tmp\/orchid-tmp-501\/[0-9a-f]{16}\/worker-1$/);
    // An id too long to fit is hashed.
    expect(workerTmpDir(PROJECTS[0]!, "a".repeat(64), host)).toMatch(/\/h-[0-9a-f]{16}$/);
  });

  it("is the agent cache's on Windows, which has no bridge sockets", () => {
    const host: SocketHost = { platform: "win32", tmpdir: "C:\\Temp", uid: undefined, real: same };
    const root = "C:\\Users\\someone\\" + "deep folder\\".repeat(20) + "repo";
    expect(workerTmpDir(root, "w1", host)).toBe(path.join(sessionCacheDir(root, "w1"), "tmp"));
    expect(workerTmpRoots(host)).toEqual([]);
  });
});

// Native Windows has no worker temp roots (no agent sandbox there; workerTmpRoots returns []), so these run off Windows only.
describe.skipIf(process.platform === "win32")("preparing and removing a worker's temp folder (#498)", () => {
  // A host whose temp folder is a fresh test folder: its first root is there, so nothing touches /tmp.
  const host = (): SocketHost => ({ ...thisHost(), tmpdir: tempDir() });
  const inRoot = (h: SocketHost, project = "p".repeat(16), agent = "w1") => path.posix.join(workerTmpRoots(h)[0]!, project, agent);

  it("makes it fresh and 0700, in a root and a project folder that are 0700, and removes it when the session ends", () => {
    const h = host();
    const t = inRoot(h);
    prepareWorkerTmp(t, h);
    for (const d of [path.dirname(path.dirname(t)), path.dirname(t), t]) expect(lstatSync(d).mode & 0o777, d).toBe(0o700);
    writeFileSync(path.join(t, "left.txt"), "from the last session");
    prepareWorkerTmp(t, h);
    expect(readdirSync(t)).toEqual([]);
    removeWorkerTmp(t, h);
    expect(existsSync(t)).toBe(false);
    // Its project's folder goes with its last worker's, and stays while another's is there.
    expect(existsSync(path.dirname(t))).toBe(false);
    const [a, b] = [inRoot(h, "q".repeat(16), "w1"), inRoot(h, "q".repeat(16), "w2")];
    prepareWorkerTmp(a, h);
    prepareWorkerTmp(b, h);
    removeWorkerTmp(a, h);
    expect(existsSync(path.dirname(a))).toBe(true);
    removeWorkerTmp(b, h);
    expect(existsSync(path.dirname(a))).toBe(false);
  });

  it("refuses a root that is a link or open to others, and replaces a link in the worker's place without following it", () => {
    const h = host();
    const root = workerTmpRoots(h)[0]!;
    const elsewhere = tempDir();
    symlinkSync(elsewhere, root);
    expect(() => prepareWorkerTmp(inRoot(h), h)).toThrow(/is a link.*Remove/);

    const h2 = host();
    mkdirSync(workerTmpRoots(h2)[0]!, { mode: 0o755 });
    chmodSync(workerTmpRoots(h2)[0]!, 0o755);
    expect(() => prepareWorkerTmp(inRoot(h2), h2)).toThrow(/open to other users/);

    const h3 = host();
    const t = inRoot(h3);
    mkdirSync(path.dirname(t), { recursive: true, mode: 0o700 });
    chmodSync(workerTmpRoots(h3)[0]!, 0o700);
    const target = tempDir();
    writeFileSync(path.join(target, "keep.txt"), "not Orchid's");
    symlinkSync(target, t);
    prepareWorkerTmp(t, h3);
    expect(lstatSync(t).isDirectory()).toBe(true);
    expect(readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("not Orchid's");
  });

  it("never removes a temp folder in the agent cache", () => {
    const h = host();
    const cacheTmp = path.join(tempDir(), "x-worktrees", ".agent-cache", "w1", "tmp");
    mkdirSync(cacheTmp, { recursive: true });
    prepareWorkerTmp(cacheTmp, h);
    removeWorkerTmp(cacheTmp, h);
    expect(existsSync(cacheTmp)).toBe(true);
  });

  it("lists every other worker's folder in the roots: other projects whole, and this project's other workers", () => {
    const h = host();
    const own = inRoot(h, "a".repeat(16), "w1");
    for (const t of [own, inRoot(h, "a".repeat(16), "w2"), inRoot(h, "b".repeat(16), "w1")]) prepareWorkerTmp(t, h);
    const root = realpathSync(workerTmpRoots(h)[0]!);
    expect(otherWorkerTmps(own, h).filter((p) => p.startsWith(root)).sort()).toEqual([path.posix.join(root, "a".repeat(16), "w2"), path.posix.join(root, "b".repeat(16))].sort());
  });
});

// Native Windows has no worker temp roots (no agent sandbox there; workerTmpRoots returns []), so these run off Windows only.
describe.skipIf(process.platform === "win32")("workers' temp folders in the sandbox plan (#498)", () => {
  /** A project and two workers whose temp folders are in the root this machine's plans use (the run's own, test/setup-env.ts). */
  function setup() {
    const root = path.join(tempDir(), "repo");
    const wt = worktreesRoot(root);
    for (const d of [path.join(wt, "A"), path.join(wt, "B"), path.join(root, ".orchid", "run")]) mkdirSync(d, { recursive: true });
    const tmpRoot = workerTmpRoots()[0]!;
    const [mine, theirs] = [randomBytes(8).toString("hex"), randomBytes(8).toString("hex")];
    const tmpA = path.posix.join(tmpRoot, mine, "A");
    const tmpB = path.posix.join(tmpRoot, mine, "B");
    const otherProject = path.posix.join(tmpRoot, theirs, "A");
    for (const t of [tmpA, tmpB, otherProject]) prepareWorkerTmp(t);
    onCleanup(() => {
      for (const t of [tmpA, tmpB, otherProject]) removeWorkerTmp(t);
    });
    const session = { place: path.join(wt, "A"), socket: path.join(root, ".orchid", "run", "w-A.sock"), cache: sessionCacheDir(root, "A"), tmp: tmpA };
    const plan = (withSession: boolean, extraWrite: string[] = [], tmp = tmpA) =>
      sandboxPlan({ root, config: { ...DEFAULT_AGENT_SANDBOX, extraWrite }, base: "main", remote: "origin", home: tempDir(), platform: "linux", support: { supported: true, missing: [] }, env: {}, ...(withSession ? { session: { ...session, tmp } } : {}) }).settings!.filesystem;
    return { tmpRoot, tmpA, tmpB, otherProject, plan, cacheTmp: path.join(session.cache, "tmp") };
  }

  it("uses the run's own root in tests, never the machine's orchid-tmp-<uid>", () => {
    expect(path.basename(workerTmpRoots()[0]!)).toMatch(/^orchid-wt-/);
  });

  it("hides every worker's temp folder from a worker but its own, which it reads and writes", () => {
    const t = setup();
    const fs = t.plan(true);
    expect(fs.denyRead).toContain(t.tmpRoot);
    expect(fs.allowRead).toContain(t.tmpA);
    expect(fs.allowWrite).toContain(t.tmpA);
    for (const other of [t.tmpB, path.posix.dirname(t.otherProject)]) {
      expect(fs.allowRead).not.toContain(other);
      expect(fs.allowWrite).not.toContain(other);
    }
    expect(fs.denyWrite).not.toContain(t.tmpA);
  });

  it("keeps a worker that may write the whole temp folder out of the others' temp folders", () => {
    const t = setup();
    const fs = t.plan(true, [path.dirname(t.tmpRoot)]);
    expect(fs.denyWrite).toEqual(expect.arrayContaining([t.tmpB, path.posix.dirname(t.otherProject)]));
    expect(fs.denyWrite).not.toContain(t.tmpA);
  });

  it("denies a worker whose own temp folder is in its cache every root whole, so a folder made there later is covered too", () => {
    const t = setup();
    const fs = t.plan(true, [path.dirname(t.tmpRoot)], t.cacheTmp);
    expect(fs.denyWrite).toContain(t.tmpRoot);
    expect(fs.denyRead).toContain(t.tmpRoot);
  });

  it("lets the orchestrator neither read nor write any worker's temp folder there", () => {
    const t = setup();
    const fs = t.plan(false);
    expect(fs.denyRead).toContain(t.tmpRoot);
    expect(fs.denyWrite).toContain(t.tmpRoot);
  });
});
