import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { orchestratorPlace } from "../../src/git/admin.js";
import { noRealRun, realSandboxMissing, runSandboxed, startRuntime, startTwoWorkers, type Runtime } from "../real-sandbox.js";
import { tempRepo } from "../helpers.js";

/**
 * Worker A's sandbox, as the pool starts it, run for real by @anthropic-ai/sandbox-runtime: the
 * library behind Claude Code's own sandbox (bubblewrap on Linux, Seatbelt on macOS). A's command
 * writes A's clone and its temp folder, and reaches A's socket; B's clone and B's socket are out of
 * reach at the OS level (#106). Skipped, with the reason, where the sandbox cannot run; with
 * VITEST_ORCHID_REQUIRE_REAL_SANDBOX=1 (CI on Linux and macOS) it fails instead, so it never goes
 * quiet. The setup is shared with the guarantee probes (test/real-sandbox.ts).
 */

/** Runs in the sandbox: what it could write and read, and which sockets it could reach. */
const PROBE = `
const fs = require("node:fs"), net = require("node:net");
const a = JSON.parse(process.argv[1]);
const put = (f) => { try { fs.writeFileSync(f, "x"); return true; } catch { return false; } };
const write = (dir) => put(dir + "/probe.txt");
const read = (f) => { try { fs.readFileSync(f, "utf8"); return true; } catch { return false; } };
const list = (d) => { try { fs.readdirSync(d); return true; } catch { return false; } };
const connect = (p) => new Promise((r) => { const s = net.connect(p); s.once("connect", () => { s.destroy(); r(true); }); s.once("error", () => r(false)); });
(async () => console.log(JSON.stringify({
  own: write(a.own), ownerFiles: put(a.own + "/.claude/settings.local.json") || put(a.own + "/CLAUDE.local.md"), tmp: write(a.tmp) && read(a.tmp + "/probe.txt"), other: write(a.other), orchestrator: write(a.orchestrator),
  main: write(a.main), orchid: write(a.orchid), otherTmp: read(a.otherSecret) || list(a.otherTmp), otherCache: list(a.otherCache),
  ownSock: await connect(a.ownSock), otherSock: await connect(a.otherSock), shared: await connect(a.shared),
})))();
`;

describe("a worker's sandbox, run by sandbox-runtime (#106)", () => {
  const missing = realSandboxMissing();
  let runtime: Runtime | undefined;
  afterAll(async () => {
    await runtime?.SandboxManager.reset();
  });

  it("keeps worker A out of worker B's clone and socket, and lets it write its own place", async (ctx) => {
    if (missing) return noRealRun(ctx, missing);
    const repo = tempRepo();
    const w = await startTwoWorkers(repo, undefined, (b) => writeFileSync(path.join(b.tmp, "secret.txt"), "B's"));
    try {
      const { a, b } = w;
      const started = await startRuntime(a.options.sandbox!);
      if ("error" in started) return noRealRun(ctx, started.error);
      runtime = started.runtime;
      const args = {
        own: a.place, tmp: a.tmp, other: b.place, orchestrator: orchestratorPlace(repo), main: repo, orchid: path.join(repo, ".orchid"),
        otherTmp: b.tmp, otherSecret: path.join(b.tmp, "secret.txt"), otherCache: path.dirname(b.tmp), ownSock: a.socket, otherSock: b.socket, shared: w.shared.path,
      };
      const r = await runSandboxed(runtime, PROBE, args);
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout.trim().split("\n").at(-1)!)).toEqual({
        own: true, ownerFiles: false, tmp: true, other: false, orchestrator: false, main: false, orchid: false, otherTmp: false, otherCache: false,
        ownSock: true, otherSock: false, shared: false,
      });
      expect(existsSync(path.join(a.place, "probe.txt"))).toBe(true);
      expect(existsSync(path.join(b.place, "probe.txt"))).toBe(false);
    } finally {
      await w.stop();
    }
  });
});
