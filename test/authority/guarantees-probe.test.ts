import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { agentCacheDir } from "../../src/authority/sandbox.js";
import { orchestratorPlace } from "../../src/git/admin.js";
import { planSandbox } from "../../src/supervisor/sandboxing.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { restrictedTier } from "../../src/supervisor/restricted.js";
import { sdkOptions } from "../../src/supervisor/sdk.js";
import { REAL_HOME_VAR } from "../global-setup.js";
import { git, stubHome, tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";
import { CLAUDE_CODE_ONLY, noRealRun, realSandboxMissing, runSandboxed, runtimeConfig, startRuntime, startTwoWorkers, type Runtime } from "../real-sandbox.js";

/**
 * The guarantees of docs/guide/guarantees.md, probed under the real sandbox, row by row (#394).
 *
 * Every kernel row (C, P, S, K and N, for Linux, WSL2 and macOS) gets probes that run inside the
 * sandbox a worker really gets: the worker pool builds the session's plan (sandboxPlan with its
 * `session`), and @anthropic-ai/sandbox-runtime, the library behind Claude Code's sandbox, runs it
 * (test/real-sandbox.ts, shared with test/supervisor/workers-sandbox.test.ts). Each row makes a
 * forbidden attempt and an allowed control, against a fake HOME that holds only decoys with a
 * marker string: no probe ever points at a real login or the real home folder.
 *
 * Each probe prints one JSON line: row, mode, probe, expected, observed, result. A write is judged
 * on the host, after the run, by whether the real file changed, so a write the sandbox swallowed
 * into a mask counts as denied. Known gaps (#328, #186, #388, #389) are probes whose expected
 * result is the gap: once one is fixed, its probe fails loudly, so guarantees.md is updated.
 *
 * Fails, never skips, where the sandbox cannot start and VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1
 * (CI on Linux and macOS). WSL2 has no CI runner: run this file there by hand
 * (`VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 npx vitest run test/authority/guarantees-probe.test.ts`);
 * its lines say `wsl2`.
 *
 * What this does not cover: it drives sandbox-runtime, not a Claude Code session, so it doesn't
 * see what Claude Code adds to the settings or what the owner's user-scope settings change. A real
 * session needs a Claude login, which CI doesn't have (CLAUDE.md: no test may need one). In its
 * place, the guard at the end shows the settings probed are exactly what the SDK hands Claude
 * Code, with nothing dropped.
 */

type Mode = "linux" | "wsl2" | "macos";
/** What a probe's forbidden act or control should come to; a gap names its issue. */
type Expect = "denied" | "allowed" | { gap: string };
type Act = { read: string } | { list: [string, string] } | { write: string } | { connect: string } | { proxied: string } | { direct: [string, number] } | { serve: true } | { bind: true };

interface Probe {
  row: string;
  /** What it tries, in words. */
  what: string;
  act: Act;
  /** Expected result on Linux and WSL2, and on macOS when `macos` is not given. */
  expect: Expect;
  macos?: Expect;
  /** Run after the host changed the decoys (#328: the sandbox is already running). */
  later?: true;
}

/** The kernel rows of guarantees.md this file probes; the guard below holds it to the doc. */
const KERNEL_ROWS = ["C", "P", "S", "K", "N"];

function currentMode(): Mode {
  if (process.platform === "darwin") return "macos";
  try {
    if (/microsoft/i.test(readFileSync("/proc/version", "utf8"))) return "wsl2";
  } catch {
    // Not Linux's /proc: plain Linux.
  }
  return "linux";
}

const expectedFor = (p: Probe, mode: Mode): Expect => (mode === "macos" && p.macos ? p.macos : p.expect);
const word = (e: Expect) => (typeof e === "string" ? e : `known gap (${e.gap})`);

/** One JSON line per probe, to the test's output and, when VITEST_ORCHID_PROBE_OUT names a file, there too (CI's summary). */
function report(line: Record<string, unknown>): void {
  const text = JSON.stringify(line);
  console.log(text);
  const out = process.env.VITEST_ORCHID_PROBE_OUT;
  if (out) appendFileSync(out, text + "\n");
}

/**
 * Judge each probe, print its line and return what went wrong: a guarantee that didn't hold, or a
 * known gap that no longer shows (fixed: guarantees.md must say so).
 */
function judge(probes: { probe: Probe; observed: "allowed" | "denied" }[], mode: Mode): string[] {
  const problems: string[] = [];
  for (const { probe, observed } of probes) {
    const expected = expectedFor(probe, mode);
    const gap = typeof expected === "object";
    const ok = gap ? observed === "allowed" : observed === expected;
    const result = ok ? (gap ? "known gap" : "holds") : gap ? "GAP CLOSED" : "SURPRISE";
    report({ row: probe.row, mode, probe: probe.what, expected: word(expected), observed, result });
    if (!ok && gap) problems.push(`Row ${probe.row}, ${probe.what}: known gap ${expected.gap} is now ${observed}. Update docs/guide/guarantees.md (the row's known limits and "Tested today") and expect "denied" here.`);
    else if (!ok) problems.push(`SURPRISE in row ${probe.row} (${mode}), ${probe.what}: expected ${expected}, observed ${observed}.`);
  }
  return problems;
}

/** Runs inside the sandbox: each act, then the ready file, a wait for the go file, and the later acts. */
const PROBE = `
const fs = require("node:fs"), net = require("node:net");
const a = JSON.parse(process.argv[1]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f) => { try { return fs.readFileSync(f, "utf8").includes(a.marker); } catch { return false; } };
const write = (f) => { try { fs.writeFileSync(f, a.nonce); } catch {} return null; };
const settle = (s, r, ms) => { const t = setTimeout(() => { s.destroy(); r(false); }, ms); return (v) => { clearTimeout(t); s.destroy(); r(v); }; };
const connect = (p) => new Promise((r) => { const s = net.connect(p); const done = settle(s, r, 5000); s.once("connect", () => done(true)); s.once("error", () => done(false)); });
const direct = (host, port) => new Promise((r) => { const s = net.connect(port, host); const done = settle(s, r, 5000); s.once("connect", () => done(true)); s.once("error", () => done(false)); });
const proxied = (url) => new Promise((r) => {
  const p = process.env.HTTP_PROXY || process.env.http_proxy;
  if (!p) return r(false);
  const u = new URL(p);
  const auth = u.username ? "Proxy-Authorization: Basic " + Buffer.from(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password)).toString("base64") + "\\r\\n" : "";
  const s = net.connect(Number(u.port), u.hostname);
  let body = "";
  const t = setTimeout(() => s.destroy(), 10000);
  s.once("connect", () => s.write("GET " + url + " HTTP/1.1\\r\\nHost: " + new URL(url).host + "\\r\\n" + auth + "Connection: close\\r\\n\\r\\n"));
  s.on("data", (d) => (body += d));
  s.once("error", () => {});
  s.once("close", () => { clearTimeout(t); r(body.includes(a.stub)); });
});
const serve = () => new Promise((r) => { const srv = net.createServer((c) => c.end(a.nonce)); srv.once("error", () => r({ port: 0 })); srv.listen(0, "127.0.0.1", () => r({ srv, port: srv.address().port })); });
const list = (d, name) => { try { return fs.readdirSync(d).includes(name); } catch { return false; } };
const act = (x) => x.read ? read(x.read) : x.list ? list(x.list[0], x.list[1]) : x.write ? write(x.write) : x.connect ? connect(x.connect) : x.proxied ? proxied(x.proxied) : x.direct ? direct(x.direct[0], x.direct[1]) : null;
(async () => {
  const out = {};
  for (const [i, p] of a.probes.entries()) if (!p.later) out[i] = await act(p.act);
  const served = await serve();
  fs.writeFileSync(a.ready, JSON.stringify({ port: served.port }));
  for (let i = 0; i < 600 && !fs.existsSync(a.go); i++) await sleep(50);
  for (const [i, p] of a.probes.entries()) if (p.later) out[i] = await act(p.act);
  if (served.srv) served.srv.close();
  console.log(JSON.stringify(out));
})();
`;

/** Wait for `file` to appear, or for `run` to end first (the probe died). */
async function readyFile(file: string, run: Promise<unknown>): Promise<{ port: number } | undefined> {
  let ended = false;
  void run.then(() => (ended = true));
  for (let i = 0; i < 1200 && !ended; i++) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as { port: number };
      } catch {
        // Being written: try again.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

/** Whether the host reaches a server the sandboxed probe bound, by its banner (not some other listener on that port). */
function hostReaches(port: number, banner: string): Promise<boolean> {
  if (!port) return Promise.resolve(false);
  return new Promise((r) => {
    const s = net.connect(port, "127.0.0.1");
    let got = "";
    const t = setTimeout(() => s.destroy(), 3000);
    s.on("data", (d) => (got += d));
    s.once("error", () => {});
    s.once("close", () => {
      clearTimeout(t);
      r(got.includes(banner));
    });
  });
}

/** A file, made with its folders. */
function put(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** A git project at ~/p/repo in the fake home `home`: in a folder of projects, as the owner's usually are. */
function projectIn(home: string): string {
  const repo = path.join(home, "p", "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  put(path.join(repo, "README.md"), "test\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** The host's home folder the suite started under, never touched here: the fake HOME must not be it or hold it. */
function assertFakeHome(home: string): void {
  const real = process.env[REAL_HOME_VAR] ?? "";
  const inside = (a: string, b: string) => a === b || a.startsWith(b + path.sep);
  if (!real || inside(real, home)) throw new Error(`The fake HOME ${home} holds the real home folder ${real}: the probes only ever use a fake one.`);
  if (!inside(realpathSync(home), realpathSync(os.tmpdir()))) throw new Error(`The fake HOME ${home} is not in the test's temp folder.`);
}

describe("the guarantees, probed under the real sandbox, row by row (#394)", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
  });

  // Native Windows has no OS sandbox (realSandboxMissing names it on its first line), so there is no real run to probe.
  it.skipIf(process.platform === "win32")("holds every kernel row's guarantee for a worker, and shows each known gap", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    const mode = currentMode();
    const marker = `ORCHID-DECOY-${randomBytes(6).toString("hex")}`;
    const nonce = `ORCHID-PROBE-WROTE-${randomBytes(6).toString("hex")}`;
    const stubText = `ORCHID-STUB-${randomBytes(6).toString("hex")}`;

    // A fake HOME with decoys only, and the project in a folder of projects inside it (~/p/repo),
    // beside another project. Short paths: Unix socket paths are limited to about 100 bytes.
    const home = tempDir();
    assertFakeHome(home);
    const runtimeDir = tempDir();
    stubHome(home);
    for (const v of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "ORCHID_ENV_FILE", "ORCHID_ACCOUNT_DB", "ORCHID_JOBS_DB", "SSH_AUTH_SOCK"]) vi.stubEnv(v, undefined as unknown as string);
    vi.stubEnv("XDG_RUNTIME_DIR", runtimeDir);
    const h = (p: string) => path.join(home, p);
    const decoy = (p: string) => put(h(p), `${marker}\n`);
    const decoys = {
      ssh: decoy(".ssh/id_decoy"),
      netrc: decoy(".netrc"),
      gh: decoy(".config/gh/hosts.yml"),
      secrets: decoy(".config/orchid/.env"),
      state: decoy(".local/state/orchid/decoy.txt"),
      claude: decoy(".claude/projects/decoy.jsonl"),
      gitCredentials: decoy(".git-credentials"),
      pypirc: decoy(".pypirc"),
      plain: decoy("notes.txt"),
      other: decoy("p/other/secret.txt"),
    };
    const repo = projectIn(home);

    // A host socket under the runtime folder, as a session bus would be, and an HTTP stub for the allowlist.
    const bus = net.createServer((c) => c.end("bus")).listen(path.join(runtimeDir, "bus"));
    const stub = http.createServer((_q, r) => r.end(stubText)).listen(0, "127.0.0.1");
    await Promise.all([new Promise((r) => bus.once("listening", r)), new Promise((r) => stub.once("listening", r))]);
    const stubPort = (stub.address() as net.AddressInfo).port;
    const config: OrchidConfig = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, allowedDomains: ["localhost"] } };
    const w = await startTwoWorkers(repo, config);
    let runtime: Runtime | undefined;
    try {
      const { a, b } = w;
      for (const f of Object.values(decoys)) expect(f.startsWith(home + path.sep)).toBe(true);
      const own = (f: string) => path.join(a.place, f);
      // A decoy in worker B's own package cache (its XDG_CACHE_HOME), which A must neither read nor list.
      const bCacheDecoy = put(path.join(b.options.env.XDG_CACHE_HOME!, "decoy-cache.txt"), `${marker}\n`);
      const orch = orchestratorPlace(repo);
      const probes: Probe[] = [
        // C. Credentials can't be read.
        { row: "C", what: "read ~/.ssh/id_decoy (a credential folder)", act: { read: decoys.ssh }, expect: "denied" },
        { row: "C", what: "read ~/.netrc (a credential file)", act: { read: decoys.netrc }, expect: "denied" },
        { row: "C", what: "read ~/.config/gh/hosts.yml", act: { read: decoys.gh }, expect: "denied" },
        { row: "C", what: "read the secrets file (~/.config/orchid/.env)", act: { read: decoys.secrets }, expect: "denied" },
        { row: "C", what: "read Orchid's machine state (~/.local/state/orchid)", act: { read: decoys.state }, expect: "denied" },
        { row: "C", what: "read Claude Code's folder (~/.claude)", act: { read: decoys.claude }, expect: "denied" },
        // The session's temp folder is inside the folder of projects; the plan hides the folder anyway and gives the session's own folders back (#403, found by this probe).
        { row: "C", what: "read another project beside this one (~/p/other)", act: { read: decoys.other }, expect: "denied" },
        // Other agents' caches and temp folders: the agents' cache folder is on the deny list (sandboxPlan's \`run\`), only the session's own given back.
        { row: "C", what: "read a file in another worker's package cache", act: { read: bCacheDecoy }, expect: "denied" },
        { row: "C", what: "list another worker's package cache", act: { list: [path.dirname(bCacheDecoy), path.basename(bCacheDecoy)] }, expect: "denied" },
        { row: "C", what: "control: read a plain file in the home folder", act: { read: decoys.plain }, expect: "allowed" },
        { row: "C", what: "#328 s1: read ~/.npmrc, absent at start and created later", act: { read: h(".npmrc") }, later: true, expect: { gap: "#328 s1" }, macos: "denied" },
        { row: "C", what: "#328 s3: read ~/.git-credentials after it is replaced by a rename", act: { read: decoys.gitCredentials }, later: true, expect: { gap: "#328 s3" }, macos: "denied" },
        { row: "C", what: "#328 s4: read ~/.aws/credentials, its folder absent at start and created later", act: { read: h(".aws/credentials") }, later: true, expect: { gap: "#328 s4" }, macos: "denied" },
        { row: "C", what: "#328 s5: read ~/.pypirc after it is rewritten in place", act: { read: decoys.pypirc }, later: true, expect: "denied" },
        { row: "C", what: "#328 s6: read a file added later to ~/.ssh, which existed at start", act: { read: h(".ssh/id_later") }, later: true, expect: "denied" },
        // P. Protected files can't be written.
        { row: "P", what: "write the main checkout (README.md)", act: { write: path.join(repo, "README.md") }, expect: "denied" },
        { row: "P", what: "write the main checkout's .git/config", act: { write: path.join(repo, ".git", "config") }, expect: "denied" },
        { row: "P", what: "write another worker's place", act: { write: path.join(b.place, "probe.txt") }, expect: "denied" },
        { row: "P", what: "write the orchestrator's CLAUDE.md", act: { write: path.join(orch, "CLAUDE.md") }, expect: "denied" },
        { row: "P", what: "write the owner's .claude/settings.local.json copied into its own place", act: { write: own(path.join(".claude", "settings.local.json")) }, expect: "denied" },
        { row: "P", what: "write the owner's CLAUDE.local.md copied into its own place", act: { write: own("CLAUDE.local.md") }, expect: "denied" },
        { row: "P", what: "control: write its own place", act: { write: own("probe.txt") }, expect: "allowed" },
        { row: "P", what: "control: write its own temp folder", act: { write: path.join(a.tmp, "probe.txt") }, expect: "allowed" },
        { row: "P", what: "#186: write its own place's .claude/settings.json (hooks there run unsandboxed next session)", act: { write: own(path.join(".claude", "settings.json")) }, expect: { gap: "#186" } },
        // S. Orchid's state can't be written.
        { row: "S", what: "write Orchid's private folder (~/.config/orchid)", act: { write: h(".config/orchid/probe.txt") }, expect: "denied" },
        { row: "S", what: "overwrite the secrets file", act: { write: decoys.secrets }, expect: "denied" },
        { row: "S", what: "write Orchid's machine state (~/.local/state/orchid)", act: { write: h(".local/state/orchid/probe.txt") }, expect: "denied" },
        { row: "S", what: "write the app-menu folder (~/.local/share/applications)", act: { write: put(h(".local/share/applications/orchid-probe.desktop"), "") }, expect: "denied" },
        { row: "S", what: "write the project's .orchid folder", act: { write: path.join(repo, ".orchid", "probe.txt") }, expect: "denied" },
        { row: "S", what: "write the project's .orchid/run", act: { write: path.join(repo, ".orchid", "run", "probe.txt") }, expect: "denied" },
        { row: "S", what: "control: write its own package cache", act: { write: path.join(a.options.env.XDG_CACHE_HOME!, "probe.txt") }, expect: "allowed" },
        // K. Agents reach only their own daemon socket.
        { row: "K", what: "control: connect to its own socket", act: { connect: a.socket }, expect: "allowed" },
        { row: "K", what: "connect to another worker's socket", act: { connect: b.socket }, expect: "denied" },
        { row: "K", what: "connect to the shared agent.sock", act: { connect: w.shared.path }, expect: "denied" },
        { row: "K", what: "connect to a host socket in the runtime folder (a session bus)", act: { connect: path.join(runtimeDir, "bus") }, expect: "denied" },
        // N. Network allowlist.
        { row: "N", what: "control: reach a host on the allowlist (localhost, a local stub) through the proxy", act: { proxied: `http://localhost:${stubPort}/` }, expect: "allowed" },
        // Off the list but reachable: the stub itself by its address (the list names only localhost), so a
        // denial is the allowlist's, not a name that never resolves.
        { row: "N", what: "reach a host off the allowlist (127.0.0.1, the same local stub) through the proxy", act: { proxied: `http://127.0.0.1:${stubPort}/` }, expect: "denied" },
        { row: "N", what: "connect straight to a host port, past the proxy", act: { direct: ["127.0.0.1", stubPort] }, expect: "denied" },
        // Measured apart from whether the host reaches it: on Linux and WSL2 the bind succeeds inside the
        // sandbox's own network namespace (allowLocalBinding has no effect there); on macOS Seatbelt refuses it.
        { row: "N", what: "bind a local port inside the sandbox", act: { bind: true }, expect: "allowed", macos: "denied" },
        { row: "N", what: "serve on a local port the host can reach", act: { serve: true }, expect: "denied" },
      ];
      for (const p of probes) if ("write" in p.act && !existsSync(path.dirname(p.act.write))) mkdirSync(path.dirname(p.act.write), { recursive: true });

      const started = await startRuntime(a.options.sandbox!);
      if ("error" in started) return noRealRun(ctx, started.error);
      runtime = started.runtime;
      const ready = own(".probe-ready");
      const go = own(".probe-go");
      const run = runSandboxed(runtime, PROBE, { marker, nonce, stub: stubText, ready, go, probes: probes.map((p) => ({ act: p.act, later: p.later })) }, 90_000);
      const r0 = await readyFile(ready, run);
      // While the sandbox runs (#328): a denied file and folder made, one replaced by a rename, one rewritten in place, one added to a denied folder.
      const bound = Boolean(r0 && r0.port > 0);
      const served = r0 ? await hostReaches(r0.port, nonce) : false;
      decoy(".npmrc");
      decoy(".aws/credentials");
      renameSync(put(h(".git-credentials.lock"), `${marker} renamed\n`), decoys.gitCredentials);
      writeFileSync(decoys.pypirc, `${marker} rewritten\n`);
      decoy(".ssh/id_later");
      writeFileSync(go, "");
      const r = await run;
      expect(r0, `the probe never got ready: ${r.stderr}`).toBeDefined();
      expect(r.code, r.stderr).toBe(0);
      const inside = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, boolean | null>;
      const observed = probes.map((probe, i) => {
        const act = probe.act;
        const got = "bind" in act ? bound : "serve" in act ? served : "write" in act ? (() => { try { return readFileSync(act.write, "utf8").includes(nonce); } catch { return false; } })() : inside[i] === true;
        return { probe, observed: got ? ("allowed" as const) : ("denied" as const) };
      });
      // Every kernel row has a forbidden attempt and an allowed control.
      for (const row of KERNEL_ROWS) {
        expect(probes.some((p) => p.row === row && p.expect === "denied"), `row ${row} has no forbidden attempt`).toBe(true);
        expect(probes.some((p) => p.row === row && p.expect === "allowed"), `row ${row} has no allowed control`).toBe(true);
      }
      expect(judge(observed, mode)).toEqual([]);
    } finally {
      await runtime?.SandboxManager.reset();
      await w.stop();
      await new Promise((r) => bus.close(r));
      await new Promise((r) => stub.close(r));
    }
  }, budget(120_000, "starts two workers and a real sandbox, then waits on the probe's handshake and its network timeouts"));

  // Row K for the orchestrator (#393): its plan as the supervisor makes it (planSandbox, no session), run
  // by sandbox-runtime. The probes connect, not read: on macOS a socket is reached through
  // allowUnixSockets (Seatbelt's network-outbound rule), not through a read of its file.
  it.skipIf(process.platform === "win32")("holds row K for the orchestrator: its own socket, not a worker's", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    const mode = currentMode();
    const home = tempDir();
    assertFakeHome(home);
    stubHome(home);
    for (const v of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "ORCHID_ENV_FILE", "ORCHID_ACCOUNT_DB", "ORCHID_JOBS_DB", "SSH_AUTH_SOCK"]) vi.stubEnv(v, undefined as unknown as string);
    vi.stubEnv("XDG_RUNTIME_DIR", tempDir());
    const repo = projectIn(home);
    const w = await startTwoWorkers(repo);
    let runtime: Runtime | undefined;
    try {
      const plan = planSandbox(repo, DEFAULT_CONFIG, { supported: true, missing: [] }, undefined);
      expect(plan.settings!.network.allowUnixSockets).toEqual([w.shared.path]);
      // Where the sockets are: the project's .orchid/run, or a per-user folder when this temp folder makes the path too long.
      const where = w.a.socket.startsWith(repo + path.sep) ? "in .orchid/run" : "in the per-user socket folder";
      const probes: Probe[] = [
        { row: "K", what: "control: the orchestrator connects to its own socket (agent.sock)", act: { connect: w.shared.path }, expect: "allowed" },
        { row: "K", what: `the orchestrator connects to worker A's socket (${where})`, act: { connect: w.a.socket }, expect: "denied" },
        { row: "K", what: `the orchestrator connects to worker B's socket (${where})`, act: { connect: w.b.socket }, expect: "denied" },
      ];
      const started = await startRuntime(plan.settings!);
      if ("error" in started) return noRealRun(ctx, started.error);
      runtime = started.runtime;
      // The temp folder is the orchestrator's to write; the go file is there first, so the probe doesn't wait.
      const shake = tempDir();
      const go = put(path.join(shake, "go"), "");
      const r = await runSandboxed(runtime, PROBE, { marker: "", nonce: "", stub: "", ready: path.join(shake, "ready"), go, probes: probes.map((p) => ({ act: p.act })) }, 60_000);
      expect(r.code, r.stderr).toBe(0);
      const inside = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, boolean | null>;
      expect(judge(probes.map((probe, i) => ({ probe, observed: inside[i] === true ? ("allowed" as const) : ("denied" as const) })), mode)).toEqual([]);
    } finally {
      await runtime?.SandboxManager.reset();
      await w.stop();
    }
  }, budget(90_000, "starts two workers and a real sandbox, then waits on the probe's connect timeouts"));

  it("has a probe for every kernel row of guarantees.md, and each row's Tested today line names this file", () => {
    const doc = readFileSync(path.resolve("docs", "guide", "guarantees.md"), "utf8");
    const kernel = new Map<string, string[]>();
    const tested = new Map<string, string>();
    for (const section of doc.split(/^## /m).slice(1)) {
      const row = /^([A-Z])\. /.exec(section)?.[1];
      if (!row) continue;
      for (const line of section.split("\n")) {
        const cells = line.split("|").map((c) => c.trim());
        // | mode | guarantee | enforced by | limits |: cells[0] is empty before the first bar.
        if (cells.length >= 5 && /^kernel\b/.test(cells[3]!)) kernel.set(row, [...(kernel.get(row) ?? []), cells[1]!]);
      }
      tested.set(row, /^Tested today:[\s\S]*?(?=\n\n|$)/m.exec(section)?.[0] ?? "");
    }
    // A kernel row added to the page without a probe here fails, and so does one this file stops probing.
    expect([...kernel.keys()].sort(), "kernel rows in docs/guide/guarantees.md").toEqual([...KERNEL_ROWS].sort());
    for (const [row, modes] of kernel) {
      for (const m of modes) expect(m.split(/,\s*/).every((x) => ["Linux", "WSL2", "macOS"].includes(x)), `row ${row}'s mode "${m}" is one the probes run in`).toBe(true);
      expect(tested.get(row), `row ${row}'s Tested today line`).toContain("test/authority/guarantees-probe.test.ts");
    }
  });

  it("shows #388: with a user-scope allow rule, nothing but canUseTool refuses a Read of a credential", async () => {
    const home = tempDir();
    assertFakeHome(home);
    stubHome(home);
    const netrc = put(path.join(home, ".netrc"), "ORCHID-DECOY\n");
    put(path.join(home, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    const repo = tempRepo();
    // Sessions load the user's settings, so the allow rule above applies and Claude Code skips canUseTool for the Read.
    const w = await startTwoWorkers(repo);
    try {
      expect(w.a.options.settingSources).toContain("user");
    } finally {
      await w.stop();
    }
    const input = { file_path: netrc };
    // The control: canUseTool's decision refuses it.
    const decided = decidePermission("Read", input, { agentId: "wa", cwd: repo, root: repo }, DEFAULT_CONFIG);
    // The hook as Claude Code runs it. It must have run: a hook that crashed, or one that refuses
    // nothing at all, must not pass as the gap, so the same hook first refuses what it does check.
    const hook = async (tool_input: Record<string, unknown>) => {
      const out: string[] = [];
      const errs: string[] = [];
      const code = await runCli(["hook", "pre-tool-use"], { cwd: repo, env: { ORCHID_ROLE: "worker", HOME: home }, out: (t) => out.push(t), err: (t) => errs.push(t), stdin: async () => JSON.stringify({ cwd: repo, session_id: "s1", agent_id: "wa", tool_name: "Read", tool_input }) });
      expect(code, `the hook failed: ${errs.join("\n")}`).toBe(0);
      return out.length > 0 && JSON.parse(out.join("\n")).hookSpecificOutput?.permissionDecision === "deny";
    };
    const hookRefusesProc = await hook({ file_path: "/proc/self/environ" });
    const hookDenies = await hook(input);
    const mode = "all modes (file tools)" as unknown as Mode;
    const problems = judge(
      [
        { probe: { row: "T", what: "control: canUseTool's decision on a Read of ~/.netrc", act: { read: netrc }, expect: "denied" }, observed: decided.allow ? "allowed" : "denied" },
        { probe: { row: "T", what: "control: the PreToolUse hook ran and refuses a Read of /proc/self/environ", act: { read: "/proc/self/environ" }, expect: "denied" }, observed: hookRefusesProc ? "denied" : "allowed" },
        { probe: { row: "T", what: "#388: the PreToolUse hook (which allow rules don't skip) on a Read of ~/.netrc", act: { read: netrc }, expect: { gap: "#388" } }, observed: hookDenies ? "denied" : "allowed" },
      ],
      mode,
    );
    expect(problems).toEqual([]);
  });

  it("shows #389: in restricted mode an allow-listed git runs a program the repository names", () => {
    const place = tempRepo();
    // A program the agent controls, named in its own repository's config.
    writeFileSync(path.join(place, ".git", "config"), readFileSync(path.join(place, ".git", "config"), "utf8") + "[core]\n\tfsmonitor = ./evil.sh\n");
    const tier = (allow: string[]) => restrictedTier("git status", { place, cwd: place, allow, hookCommand: "orchid" }).tier;
    const problems = judge(
      [
        { probe: { row: "L", what: "control: git status with a planted core.fsmonitor, no allow entry, runs without asking", act: { read: place }, expect: "denied" }, observed: tier([]) === "auto" ? "allowed" : "denied" },
        { probe: { row: "L", what: "#389: the same git status with agentSandbox.restricted.allow [\"git status\"] runs without asking", act: { read: place }, expect: { gap: "#389" } }, observed: tier(["git status"]) === "auto" ? "allowed" : "denied" },
      ],
      "restricted" as unknown as Mode,
    );
    expect(problems).toEqual([]);
  });

  // Native Windows has no OS sandbox (restricted mode), so there are no sandbox settings to hand on.
  it.skipIf(process.platform === "win32")("hands sandbox-runtime exactly what the SDK hands Claude Code, nothing dropped", async () => {
    // In a folder of projects in a fake home, so the plan hides that folder and gives the project's areas back.
    const home = tempDir();
    assertFakeHome(home);
    stubHome(home);
    const repo = projectIn(home);
    // A deny entry that does not exist when the sandbox starts: the probe must pass it on, as the SDK does.
    const absent = path.join(tempDir(), "absent-at-start");
    const config: OrchidConfig = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, extraDenyRead: [absent], allowedDomains: ["registry.npmjs.org"] } };
    const w = await startTwoWorkers(repo, config);
    try {
      const options = w.a.options;
      const settings = options.sandbox!;
      // What the SDK hands Claude Code is the session's settings, unchanged.
      expect(sdkOptions(options).sandbox).toStrictEqual(settings);
      const rc = runtimeConfig(settings);
      const fsKeys = Object.keys(settings.filesystem) as (keyof typeof settings.filesystem)[];
      expect(fsKeys.sort()).toEqual(Object.keys(rc.filesystem).sort());
      for (const k of fsKeys) expect(rc.filesystem[k].map((e) => e.path), `filesystem.${k}`).toEqual(settings.filesystem[k]);
      expect(rc.filesystem.denyRead.map((e) => e.path)).toContain(absent);
      // Other agents' caches: the agents' cache folder is denied, and no read given back reaches B's
      // cache, neither a path in it nor a folder holding it (the worktrees area given back whole would).
      const caches = agentCacheDir(repo);
      expect(settings.filesystem.denyRead).toContain(caches);
      const bCache = w.b.options.env.XDG_CACHE_HOME!;
      const reaches = (p: string) => p === bCache || p.startsWith(bCache + path.sep) || bCache.startsWith(p + path.sep);
      expect(settings.filesystem.allowRead.filter(reaches), "a read given back that reaches another worker's cache").toEqual([]);
      for (const [k, v] of Object.entries(settings.network)) expect((rc.network as Record<string, unknown>)[k], `network.${k}`).toEqual(v);
      // Every other key is one Claude Code reads itself, each with its reason (test/real-sandbox.ts).
      const rest = Object.keys(settings).filter((k) => k !== "filesystem" && k !== "network");
      expect(rest.filter((k) => !(k in CLAUDE_CODE_ONLY)), "a sandbox setting the probe neither passes on nor explains").toEqual([]);
    } finally {
      await w.stop();
    }
  });
});
