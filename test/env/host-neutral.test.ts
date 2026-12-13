import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SANDBOX_TEMP, SANDBOX_VAR } from "../global-setup.js";

/**
 * Guards for code that behaves differently by host (#317 class 4). Each names a bug that went red
 * on Windows only, and refuses the pattern that caused it anywhere in src/ or test/.
 */

const root = path.join(import.meta.dirname, "..", "..");
const sources = ["src", "test"].flatMap((top) =>
  readdirSync(path.join(root, top), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => path.posix.join(top, f.split(path.sep).join("/"))),
);
/** Code lines of `file` matching `re`, as `file:line: text`; comment lines are passed over. */
function hits(re: RegExp, except: string[] = []): string[] {
  return sources
    .filter((f) => !except.includes(f))
    .flatMap((f) =>
      readFileSync(path.join(root, f), "utf8")
        .split("\n")
        .flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && re.test(l) ? [`${f}:${i + 1}: ${l.trim()}`] : [])),
    );
}

describe("host-dependent patterns (#317 class 4)", () => {
  it("reads a file's inode only through src/fs/identity.ts, which uses exact bigint stats", () => {
    // A number inode is exact only to 2^53; NTFS file ids are routinely past it, so on Windows two
    // different files compared equal (after-edit.test.ts, main run 48205712992).
    expect(hits(/\.ino\b/, ["src/fs/identity.ts", "test/env/host-neutral.test.ts"])).toEqual([]);
  });

  it("never takes a finished child's pid as a dead pid: NO_SUCH_PID from test/helpers.ts", () => {
    // Windows reuses pids within moments; the pid of a process that just exited can name a live one.
    expect(hits(/spawnSync\([^)]*\)\.pid\b/, ["test/env/host-neutral.test.ts"])).toEqual([]);
    expect(hits(/\b2 \*\* 2[0-9]\b/, ["test/env/host-neutral.test.ts"])).toEqual([]);
  });

  it("checks a file's identity in tests only through test/same-file.ts, which fails when it is unknown (#344)", () => {
    // On a file system with no inodes every identity is undefined: before === after held for a
    // replaced file, and "not the same file" held for one file named twice.
    const raw = hits(/\b(fileIdentity|identityOf|fdIdentity|sameFile|sameIdentity)\(/, ["test/same-file.ts", "test/fs/identity.test.ts", "test/env/host-neutral.test.ts"]);
    expect(raw.filter((h) => h.startsWith("test/"))).toEqual([]);
  });

  it("states how to stop another daemon only through otherDaemonProblem, never as a literal for a real process (#274)", () => {
    // The advice follows the other process's cgroup: on a GitHub Ubuntu runner every process is in
    // the runner's systemd service, so a literal "press Ctrl+C" for a spawned process went red there
    // (run 49057551520). Only the wording test, which passes a made-up process view, writes it out.
    const raw = hits(/terminal running it|systemctl (--user )?stop/, ["test/authority/daemon-claim.test.ts", "test/env/host-neutral.test.ts"]);
    expect(raw.filter((h) => h.startsWith("test/"))).toEqual([]);
  });

  it("undoes a test helper's work through onCleanup, never an afterEach of the helper's own", () => {
    // Hooks run last registered first, so a helper module's own afterEach ran before or after
    // test/helpers.ts's folder removal by which module the test file imported first: in
    // lease.test.ts, test/db/contend.ts's other connection was still open when the folder went,
    // and Windows would not delete the file (EBUSY, PR #443 run 48439734829). onCleanup runs it
    // before the folders made before it are removed, whatever the import order.
    const helpers = hits(/^\s*(afterEach|afterAll)\(/, ["test/helpers.ts", "test/setup-env.ts"]).filter((h) => h.startsWith("test/") && !/^test\/[^:]*\.test\.ts:/.test(h));
    expect(helpers).toEqual([]);
  });

  it("hands Orchid a test's environment only through testEnv() in test/helpers.ts, so npm and npx stay offline (#454)", () => {
    // The suite's environment keeps npm offline (isolateEnv), but a PATH-only env drops that: on Windows
    // `npx node -e 0` downloaded the registry's `node` (103 MB) through one, and a failed download
    // showed up as `expected ''`. posix-shell saves and restores PATH, and isolation runs git, not Orchid.
    expect(hits(/\bPATH: process\.env\.PATH\b/, ["test/helpers.ts", "test/shell/posix-shell.test.ts", "test/env/isolation.test.ts", "test/env/host-neutral.test.ts"])).toEqual([]);
  });

  it("checks every `orchid run test` a test awaits on its own: runPassed or runFailed from test/helpers.ts (#454)", () => {
    // A run that should have passed failed on Windows, and the test reported the next assertion's `expected ''`.
    expect(hits(/^\s*await (?!run(Passed|Failed)\().*"run", "test"/, ["test/env/host-neutral.test.ts"])).toEqual([]);
  });

  it("gives this worker a temp folder of its own, so another file's sweep of the temp folder never reaches this one's", () => {
    // A release test's stale tree was removed mid-creation by another worker's release sweep (PR #296 run 48206433743).
    const pool = process.env.VITEST_POOL_ID;
    expect(pool).toMatch(/^\d+$/);
    expect(tmpdir()).toBe(path.join(process.env[SANDBOX_VAR]!, SANDBOX_TEMP + pool));
  });
});
