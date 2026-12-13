import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cacheLikeIn } from "./cache-scan.js";

/**
 * Guard (#324; #317 class 3, caches that answer after what they describe has changed): every
 * answer about files, git or config that Orchid keeps in memory goes through StampCache
 * (src/fs/stamp-cache.ts), which keeps it only while a stamp of every input is unchanged. This
 * reads all of src as syntax trees (cache-scan.ts says exactly what it reports) and fails on any
 * state kept past one call that is not a StampCache: module-level lets, containers that are empty
 * or changed (through imports too), objects holding containers, closures made by state-keeping
 * factories, class statics and container fields, and anything named for a cache.
 *
 * Each one that is not a cache is in ALLOWED below with why. An entry that no longer matches
 * anything fails too, so the list stays true.
 */
const SRC = path.join(__dirname, "..", "..", "src");

/** Why a thing that looks like a cache is not one, by kind. */
const CONSTANT = "a pure function of constants in the code: nothing on disk can change its answer";
const OWN_STATE = "this process's own state (what it did, started or was told), not an answer about files, git or config";
const FAKE = "a test fake's store, not used by Orchid itself";
const HANDLE = "open handles reused, not answers";
const ONE_CALL = "lives for one call (or one judged command's object), so nothing it describes can change while it is kept";

/** `<file under src> <name>` -> why it is not a cache that needs a stamp. */
const ALLOWED: Record<string, string> = {
  // Constant tables and lookups built from them.
  "authority/git-args.ts tables": `${CONSTANT}: each subcommand's option table, built from the tables above it once`,
  // This process's own records.
  "authority/applied.ts notes": `${OWN_STATE}: the daemon's own writes, the proof an owner answer came from it`,
  "authority/applied.ts rounds": OWN_STATE,
  "authority/place-jail.ts scratches": "not a cache: the scratch folders of the jailed gits running now, each added when made and taken out when removed",
  "git/process.ts jailer": "a setting, not a cache: the place jail's judge daemon-git.ts sets once when it loads (setJailer), never read from disk",
  "authority/place-jail.ts forced": "a setting, not a cache: the jail a test runs as if the machine had (forceJail), never read from disk",
  "authority/worker-tmp-root.ts rootForTests": "a setting, not a cache: the test suite's own root for workers' temp folders, set once per test file (test/setup-env.ts), never read from disk",
  "authority/trusted-config.ts baselines": `${OWN_STATE}: the running watch's own baseline getter per checkout, registered at its start and removed at its stop; never read from disk`,
  "authority/protected-write.ts notes": `${OWN_STATE}: the exact text the daemon itself wrote, so its own writes are not taken for forged ones`,
  "git/base-kept.ts held": `${OWN_STATE}: the base branch this daemon resolved at its start and was told to hold until it stops (#497)`,
  "git/scratch.ts pins": `${OWN_STATE}: the admin folder Orchid found for a worktree it made itself, for that call`,
  "db/ticks.ts running": OWN_STATE,
  "supervisor/sdk.ts bashCalls": `${OWN_STATE}: one session's Bash tool call ids, so only a Bash result is read as the sandbox's start failure (#500); it ends with the session`,
  "cli/main.ts closed": OWN_STATE,
  "cli/main.ts logFile": OWN_STATE,
  "cli/pipes.ts secured": `${OWN_STATE}: log files this process opened and set to 0o600 (made with that mode)`,
  "dashboard.ts running": OWN_STATE,
  "ledger/artifact-scan.ts queue": `${OWN_STATE}: the one-at-a-time queue of scans`,
  "ledger/artifact-scan.ts waiting": OWN_STATE,
  "dashboard-access.ts fails": `${OWN_STATE}: failed sign-ins, for the rate limit`,
  "db/sqlite.ts lockDeadline": "the deadline of the waitingUntil call running now in this process, set and restored in the same call; it describes nothing outside the process",
  "db/sqlite.ts writeTransactions": "a count of this process's own open write transactions (inWriteTransaction refuses git reads under the write lock), raised and lowered in the same call; it describes nothing outside the process",
  "ledger/ledger.ts reservations": "the tokens of the place reservations this Ledger instance made itself during stream open, so addStream takes only its own; the claims on disk are read fresh each time",
  "fs/daemon-write.ts raceHook": "a hook tests set to make a race happen at a fixed point; empty in Orchid itself",
  "fs/process-holder.ts own": "this process's own start, read once: a process's start never changes",
  "ledger/lease.ts held": `${OWN_STATE}: the tokens of the leases this process holds now, added on a claim and dropped on its release in the same call, so a row it failed to delete never shuts it out`,
  "ledger/lease.ts waiting": `${OWN_STATE}: the tokens of this process's places in a lease's line now, added when a claim takes its place and dropped when it claims or gives up in the same call, so a place it failed to remove never holds it up (#549)`,
  "backup/snapshot.ts leased": `${OWN_STATE}: the roots whose backup.git lease this process holds now, added and dropped in the same call (withBackupLease); bgit refuses a write outside it`,
  "git/gate-read.ts settings": "the gate-read timeout, a setting tests shorten (setGateReadTimeout), not a remembered answer",
  "git/process.ts budgets": "the git and helper time budgets, settings tests shorten, not a remembered answer",
  "process/deadline.ts startDeadline": "the start path's deadline (#526), a setting tests shorten, not a remembered answer",
  "process/deadline.ts passDeadline": "a background pass's deadline per forge call (#686), a setting tests shorten, not a remembered answer",
  "git/process.ts gitsRun": `${OWN_STATE}: a count of the gits this process started`,
  "git/gate-read.ts shared": `${ONE_CALL}: the reads of one sharedReads call (one gate judgment, #662), dropped when it returns and as soon as any other git starts`,
  "git/process.ts watcher": "a hook tests set to count the gits Orchid starts; unset in Orchid itself",
  "shell/process-tree.ts terminalForTests": "a hook tests set to answer as if there were a terminal or none; empty in Orchid itself",
  "supervisor/fake.ts claudeVersion": FAKE,
  "supervisor/fake.ts loaded": FAKE,
  "dashboard-access.ts waits": OWN_STATE,
  "discord/agent-images.ts groups": OWN_STATE,
  "discord/acks.ts open": OWN_STATE,
  "discord/control.ts alertPosts": OWN_STATE,
  "discord/control.ts mergeRetry": OWN_STATE,
  "discord/control.ts pendingInbox": OWN_STATE,
  "discord/control.ts runningActions": OWN_STATE,
  "discord/control.ts tickets": OWN_STATE,
  "discord/discordjs.ts webhooks": `${HANDLE}: webhooks this process made`,
  "authority/watch.ts granted": OWN_STATE,
  "authority/watch.ts stuck": OWN_STATE,
  "authority/watch.ts roadmapDue": OWN_STATE,
  "ledger/ledger.ts malformedPending": `${OWN_STATE}: malformed rows already reported once`,
  "ledger/ledger.ts malformedLogged": OWN_STATE,
  "supervisor/workers.ts running": OWN_STATE,
  "supervisor/workers.ts unwinding": OWN_STATE,
  "supervisor/supervisor.ts silentTold": OWN_STATE,
  "supervisor/supervisor.ts intentionalClose": OWN_STATE,
  "supervisor/supervisor.ts deniedKeys": OWN_STATE,
  "supervisor/supervisor.ts reminded": OWN_STATE,
  "supervisor/session-start.ts skills": OWN_STATE,
  "supervisor/session-start.ts approved": OWN_STATE,
  "supervisor/supervisor.ts alerted": OWN_STATE,
  "supervisor/supervisor.ts spendSeen": OWN_STATE,
  "jobs/process-probe.ts darwinReading": `${OWN_STATE}: free memory read half a second ago (vm_stat), not a file or git answer`,
  // Handles.
  "streams/account.ts open": `${HANDLE}: one open account database per file, dropped when closed`,
  "db/sqlite.ts statements": `${HANDLE}: prepared statements of this connection`,
  // Kept for one call or one object.
  "git/agent-git.ts gitDirs": `${ONE_CALL}: the git folder per AgentGitWhere, made for one judged command`,
  "ledger/scan-budget.ts texts": `${ONE_CALL}: decoded text per buffer of one scan`,
  "docs/docs.ts anchorCache": `${ONE_CALL}: anchors per file within one docs check`,
  "maintenance/modularity.ts entryCache": `${ONE_CALL}: each area's entry files within one modularity check`,
  "authority/real-path.ts look": `${ONE_CALL}: the disk as one decision (decidePermission, shellAuthorityProblem) reads it, made when the decision starts and dropped when it returns (oneLook, #442)`,
  "shell/glob.ts memo": `${ONE_CALL}: the meet of a glob component and a protected name per token position, made and dropped inside one meetName call`,
  // Answers about something that cannot be stamped.
  "discord/projects.ts routes": "where a Discord channel sits, asked of Discord (nothing on disk to stamp): kept a minute, cleared on every claim; it decides which project answers, never what an agent may do",
  "dashboard.ts view": "the read-only dashboard's view (cachedEvery), built at most every few seconds for every viewer; feeds no decision",
  "dashboard.ts status": "the read-only dashboard's status (cachedEvery), as the view",
  // Fakes.
  "discord/fake.ts forums": FAKE,
  "discord/fake.ts info": FAKE,
  "discord/fake.ts reactionsOn": FAKE,
  "discord/fake.ts files": FAKE,
  "discord/fake.ts formChannels": FAKE,
  "discord/fake.ts apiErrors": FAKE,
  "github/issues.ts issues": FAKE,
  "github/issues.ts pulls": FAKE,
  "github/record.ts items": FAKE,
  "github/record.ts made": FAKE,
  "forge/pulls.ts protection": FAKE,
  "forge/pulls.ts conversation": FAKE,
  "forge/pulls.ts reviews": FAKE,
  "forge/pulls.ts outsiders": FAKE,
  // In files open pull requests are changing: a cache to move to StampCache there (follow-ups on #324).
  "git/daemon-git.ts carried": "Windows: the system git config settings carried into Orchid's git, read once per process; to stamp the system config file (#367, after #359)",
};

/** Files whose caches are the helper itself. */
const SKIP = new Set(["fs/stamp-cache.ts"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const names = (src: Record<string, string> | string) => cacheLikeIn(typeof src === "string" ? { "a.ts": src } : src).map((f) => `${f.file === "a.ts" ? "" : `${f.file} `}${f.name}`);

describe("every long-lived cache in src is a StampCache (#324, #317 class 3)", () => {
  it("finds module-level, class, closure and object caches however they are written", () => {
    // Module-level lets, with or without a type.
    expect(names(`let found;`)).toEqual(["found"]);
    expect(names(`let last: string | undefined;\nvar n = 0;`)).toEqual(["last", "n"]);
    // A container on the next line, or behind a type assertion.
    expect(names(`const seen =\n  new Map<string, number>();`)).toEqual(["seen"]);
    expect(names(`const kept = new Map() as Map<string, string>;`)).toEqual(["kept"]);
    // An UPPER_CASE table is a constant only while nothing changes it.
    expect(names(`const KNOWN = new Map([["a", 1]]);\nexport const lookup = (k: string) => KNOWN.get(k);`)).toEqual([]);
    expect(names(`const KNOWN = new Map([["a", 1]]);\nexport function learn(k: string) {\n  KNOWN.set(k, 2);\n}`)).toEqual(["KNOWN"]);
    expect(names(`const LIST = ["a"];\nexport const more = () => LIST.push("b");`)).toEqual(["LIST"]);
    // Object.create(null), empty literals, WeakRef.
    expect(names(`const table = Object.create(null);`)).toEqual(["table"]);
    expect(names(`export const answers: Record<string, string> = {};\nconst list: string[] = [];`)).toEqual(["answers", "list"]);
    expect(names(`const ref = new WeakRef({});`)).toEqual(["ref"]);
    // A property on an exported object, changed in another file, through a re-export too.
    const state = { "a.ts": `export const state = { last: "" };`, "index.ts": `export { state } from "./a.js";`, "b.ts": `import { state } from "./index.js";\nexport const note = (s: string) => {\n  state.last = s;\n};` };
    expect(names(state)).toEqual(["state"]);
    expect(names({ ...state, "b.ts": `import { state } from "./index.js";\nexport const read = () => state.last;` })).toEqual([]);
    expect(names({ "a.ts": `export const box = { n: 0 };`, "b.ts": `import * as a from "./a.js";\nexport const bump = () => a.box.n++;` })).toEqual(["box"]);
    // An object holding a container.
    expect(names(`export const registry = { seen: new Set<string>() };`)).toEqual(["registry"]);
    // A factory closure not named for a cache, here or imported.
    const factory = `export function remember() {\n  let v: number | undefined;\n  return () => (v ??= Math.random());\n}`;
    expect(names(`${factory}\nconst value = remember();`)).toEqual(["value"]);
    expect(names({ "f.ts": factory, "b.ts": `import { remember } from "./f.js";\nexport const value = remember();` })).toEqual(["b.ts value"]);
    expect(names(`const value = (() => {\n  const m = new Map();\n  return (k: string) => m.get(k);\n})();`)).toEqual(["value"]);
    expect(names(`export function pure() {\n  return () => 1;\n}\nconst f = pure();`)).toEqual([]);
    // Classes: container fields, and statics that are not readonly.
    expect(names(`class A {\n  private readonly hits = new Map();\n  static count = 0;\n  static readonly MAX = 3;\n  run() {\n    const local = new Map();\n  }\n}`)).toEqual(["hits", "count"]);
    // Closures and calls named for a cache, at any depth.
    expect(names(`function f() {\n  const memo = new Map();\n  const view = cachedEvery(10, build);\n  const dir = agentCacheDir(root);\n  const memory = new Map();\n}`)).toEqual(["memo", "view"]);
    // The sanctioned form, and text that only looks like code.
    expect(names(`const kept = new StampCache<string>("x");`)).toEqual([]);
    expect(names(`const re = /[{"'\`]/;\nconst s = "let x = new Map()";\n// let y\n/* const z = new Map() */\nconst t = \`\${1}{\`;`)).toEqual([]);
    expect(names(`const BIG = new Set(\n  ["a"],\n);\nexport const DEFAULTS = { extra: [] as string[], on: false };`)).toEqual([]);
  });

  it("finds none in src that is not a StampCache or allowed with a reason", () => {
    const all: Record<string, string> = {};
    for (const file of files(SRC)) all[path.relative(SRC, file).split(path.sep).join("/")] = readFileSync(file, "utf8");
    const seen = new Set<string>();
    const offenders: string[] = [];
    for (const { file, name, line, why } of cacheLikeIn(all)) {
      if (SKIP.has(file)) continue;
      const key = `${file} ${name}`;
      if (ALLOWED[key]) seen.add(key);
      else offenders.push(`${key} (${why}): ${line}`);
    }
    expect(offenders).toEqual([]);
    // An entry that matches nothing any more is dropped from the list.
    expect(Object.keys(ALLOWED).filter((k) => !seen.has(k))).toEqual([]);
  });
});
