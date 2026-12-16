import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claimDaemon, claimHolder, DAEMON_CLAIM, otherDaemonProblem, releaseDaemonClaim } from "../../src/authority/daemon-claim.js";
import type { ProcessView } from "../../src/authority/os.js";
import { NO_SUCH_PID, tempDir, testLedger } from "../helpers.js";
import { budget } from "../time-budget.js";

const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const LEDGER_MODULE = path.resolve("src/ledger/ledger.ts");
const CLAIM_MODULE = path.resolve("src/authority/daemon-claim.ts");

const row = (pid: number) => JSON.stringify({ pid, host: os.hostname(), start: "", token: "ab12" });
/** A Linux view where the daemon (pid 4242) is in `cgroup` and its parent (pid 4000) in `parentCgroup`. */
const view = (cgroup: string, parentCgroup: string): ProcessView => ({
  linux: true,
  self: () => 1,
  parent: (pid) => (pid === 4242 ? 4000 : 1),
  environ: () => undefined,
  cgroup: (pid) => (pid === 4242 ? cgroup : pid === 4000 ? parentCgroup : "/init.scope"),
});

/**
 * A child that, once `go` exists, claims the project on the ledger at `file`, prints won or lost,
 * and stays alive until `done` exists (a winner must be live while the others check). Between its
 * read and its write it marks `read-<n>` in the folder of `go` and waits up to 300 ms for all `of`
 * claimers to have read: claims that are not one transaction then all read before any writes, every run.
 */
function claimer(file: string, go: string, done: string, n: number, of: number): { ready: Promise<void>; out: Promise<string>; exited: Promise<number> } {
  const script = path.join(tempDir(), "claim.ts");
  const wait = `const until = (f: string) => { while (!existsSync(f)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); };`;
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from "node:fs";\nimport path from "node:path";\nimport { Ledger } from ${JSON.stringify(LEDGER_MODULE)};\nimport { claimDaemon } from ${JSON.stringify(CLAIM_MODULE)};\n${wait}\n` +
      `const [file, go, done, n, of] = process.argv.slice(2) as [string, string, string, string, string];\nconst dir = path.dirname(go);\nconst ledger = new Ledger(file);\nconsole.log("ready");\nuntil(go);\n` +
      `const allRead = () => Array.from({ length: Number(of) }, (_, i) => path.join(dir, "read-" + i)).every((f) => existsSync(f));\n` +
      `const hook = () => { writeFileSync(path.join(dir, "read-" + n), ""); const end = Date.now() + 300; while (!allRead() && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); };\n` +
      `console.log("other" in claimDaemon(ledger, hook) ? "lost" : "won");\nuntil(done);\nledger.close();\n`,
  );
  const child = spawn(process.execPath, [TSX, script, file, go, done, String(n), String(of)], { stdio: ["ignore", "pipe", "ignore"] });
  let text = "";
  let readyNow = () => {};
  const ready = new Promise<void>((resolve) => (readyNow = resolve));
  const out = new Promise<string>((resolve) =>
    child.stdout!.on("data", (d: Buffer) => {
      text += d.toString();
      if (text.includes("ready")) readyNow();
      if (/won|lost/.test(text)) resolve(text);
    }),
  );
  const exited = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));
  return { ready, out, exited };
}

describe("one daemon claims a project, in one ledger write transaction (#274)", () => {
  it(
    "guard: of daemons claiming together in separate processes exactly one wins; a claim from a dead process is taken over",
    async () => {
      const dir = tempDir();
      const file = path.join(dir, "orchid.db");
      const seed = testLedger(file);
      // A claim left by a daemon that crashed: no one holds it.
      seed.setSetting(DAEMON_CLAIM, row(NO_SUCH_PID));
      seed.close();
      const go = path.join(dir, "go");
      const done = path.join(dir, "done");
      const kids = Array.from({ length: 4 }, (_, n) => claimer(file, go, done, n, 4));
      // Every child is ready before any claims, so the claims race.
      await Promise.all(kids.map((k) => k.ready));
      writeFileSync(go, "");
      const results = await Promise.all(kids.map((k) => k.out));
      writeFileSync(done, "");
      expect(await Promise.all(kids.map((k) => k.exited))).toEqual([0, 0, 0, 0]);
      expect(results.filter((r) => r.includes("won"))).toHaveLength(1);
      expect(results.filter((r) => r.includes("lost"))).toHaveLength(3);
    },
    budget(40_000, "four child processes start tsx and claim the project at once"),
  );

  it("refuses beside a live daemon and names it; takes its own leftover claim; release drops only its own claim", () => {
    const file = path.join(tempDir(), "orchid.db");
    const ledger = testLedger(file);
    // Live: the test runner's parent, with no start recorded (judged by pid alone).
    ledger.setSetting(DAEMON_CLAIM, row(process.ppid));
    expect(claimDaemon(ledger)).toEqual({ other: expect.objectContaining({ pid: process.ppid }) });
    expect(claimHolder(ledger)?.pid).toBe(process.ppid);
    // The counterpart: a claim this process left (an earlier start in it) is no other daemon's.
    ledger.setSetting(DAEMON_CLAIM, undefined);
    const first = claimDaemon(ledger);
    expect("mine" in first).toBe(true);
    expect(claimHolder(ledger)).toBeUndefined();
    const second = claimDaemon(ledger) as { mine: string };
    expect(second.mine).toBeDefined();
    releaseDaemonClaim(file, (first as { mine: string }).mine);
    expect(ledger.getSetting(DAEMON_CLAIM)).toBe(second.mine);
    releaseDaemonClaim(file, second.mine);
    expect(ledger.getSetting(DAEMON_CLAIM)).toBeUndefined();
    ledger.close();
  });

  const LEAD = "Another Orchid daemon already supervises this project; a second one would end the agents it runs. To stop it, ";
  const PID_ADVICE = `${LEAD}press Ctrl+C in the terminal running it, or run \`kill 4242\`.`;
  /** Inside a service the daemon is not the top of: nothing named to stop, only the read-only place to look. */
  const IN_SERVICE = `${LEAD}press Ctrl+C in the terminal running it, or run \`kill 4242\`; if a service starts it again, \`systemctl status 4242\` names that service.`;
  /** The same under this user's systemd, whose units the system manager would name only as user@<uid>.service. */
  const IN_USER_SERVICE = IN_SERVICE.replace("systemctl status", "systemctl --user status");
  const MANAGER = "/user.slice/user-1000.slice/user@1000.service/init.scope";

  it("names the daemon's unit when systemd started it: systemctl --user for this user's unit, sudo systemctl for a system unit", () => {
    const h = { pid: 4242 };
    expect(otherDaemonProblem(h, view("/user.slice/user-1000.slice/user@1000.service/app.slice/orchid.service", MANAGER), 1000)).toBe(`${LEAD}run \`systemctl --user stop orchid.service\`.`);
    expect(otherDaemonProblem(h, view("/system.slice/orchid.service", "/init.scope"), 1000)).toBe(`${LEAD}run \`sudo systemctl stop orchid.service\`.`);
  });

  it("guard: a daemon whose parent shares its service is not that service, so the advice never names the unit (#274)", () => {
    const h = { pid: 4242 };
    // KDE starts each app as a transient service: stopping Konsole's would end the owner's terminal.
    const konsole = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.kde.konsole@a1b2.service";
    expect(otherDaemonProblem(h, view(konsole, konsole), 1000)).toBe(IN_USER_SERVICE);
    // A CI runner's agent, with the daemon spawned somewhere under it.
    expect(otherDaemonProblem(h, view("/system.slice/hosted-compute-agent.service", "/system.slice/hosted-compute-agent.service"), 1000)).toBe(IN_SERVICE);
    // The keeper's child, as the documented `ExecStart=… orchid supervise` runs it (and npx): its parent is the unit's top.
    expect(otherDaemonProblem(h, view("/system.slice/orchid.service", "/system.slice/orchid.service"), 1000)).toBe(IN_SERVICE);
    // The same as the docs' user unit (docs/guide/updates.md): systemctl --user status, or it names the user manager.
    const user = "/user.slice/user-1000.slice/user@1000.service/app.slice/orchid.service";
    expect(otherDaemonProblem(h, view(user, user), 1000)).toBe(IN_USER_SERVICE);
    // tmux run from a user unit, its server in a child cgroup of the unit.
    const tmux = "/user.slice/user-1000.slice/user@1000.service/app.slice/tmux.service";
    expect(otherDaemonProblem(h, view(tmux, `${tmux}/server`), 1000)).toBe(IN_USER_SERVICE);
    // Another user's user unit: neither systemctl --user nor sudo systemctl stops it; this user's systemd does not hold it either.
    expect(otherDaemonProblem(h, view("/user.slice/user-1001.slice/user@1001.service/app.slice/orchid.service", MANAGER.replaceAll("1000", "1001")), 1000)).toBe(IN_SERVICE);
    // A terminal scope, and a host with no cgroups (macOS under launchd, nohup): no terminal assumed.
    expect(otherDaemonProblem(h, view("/user.slice/user-1000.slice/session-3.scope", "/user.slice/user-1000.slice/session-3.scope"), 1000)).toBe(PID_ADVICE);
    expect(otherDaemonProblem(h, { ...view("", ""), linux: false }, 1000)).toBe(PID_ADVICE);
  });
});
