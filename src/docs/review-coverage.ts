import type { DocArea } from "./docs-config.js";
import { ownsPath } from "../streams/next.js";

/**
 * The code that feeds a security or authority decision, in one place (#340, part of #317). Each
 * entry says why. Every file it covers must sit in a doc-map area marked `"review": "before-merge"`,
 * so a PR that changes it waits for a blind review before it merges (src/streams/pre-merge.ts).
 * test/docs/review-coverage.test.ts holds Orchid's own map to it, and to every src/ file being in
 * some area, so a new file or a new area can't slip past unheld.
 *
 * The list is kept by hand, so a second rule doesn't rely on it: a file that uses a gate primitive
 * (GATE_PRIMITIVES: an owner or caller check, the dashboard's access check, the CI verdict, the
 * agent-clone git entry, the sandbox plan) is security code wherever it sits (gateUsers).
 *
 * This file sits in a before-merge area itself: dropping an entry is held like any other change here.
 */
export interface SecurityCode {
  code: string[];
  why: string;
}

export const SECURITY_CODE: SecurityCode[] = [
  { code: ["src/authority/**"], why: "who may do what: the caller's role, owner-only checks, protected paths, destructive-command checks, the OS sandbox settings, approval and undo" },
  { code: ["src/shell/**"], why: "the command reader the protected-path, read-only, landing and destructive checks judge every agent command with" },
  { code: ["src/hooks/**"], why: "the hooks that apply those checks to every agent tool call" },
  { code: ["src/daemon/**", "src/cli/agent-client.ts"], why: "the socket agents act through: what an agent's call may do with the owner's credentials" },
  { code: ["src/jobs/exec.ts"], why: "keeps project code, which agents can write, out of the daemon's process" },
  { code: ["src/supervisor/permissions.ts", "src/supervisor/readonly.ts"], why: "which tool calls and commands an agent may run without asking" },
  { code: ["src/supervisor/sandboxing.ts", "src/supervisor/restricted.ts"], why: "starts agents under the OS sandbox, and decides what needs the owner's yes without it" },
  { code: ["src/supervisor/auth.ts"], why: "keeps API keys out of the orchestrator's environment" },
  { code: ["src/backup/**"], why: "the snapshots before agent commands that undo restores" },
  { code: ["src/git/**"], why: "every git Orchid runs (agent-controlled git config), agents' clones, the base's full ref names, the gate reader and the git safety checks" },
  { code: ["src/streams/bring-back.ts"], why: "the only way agents' work reaches the main repository: one stream can't move another's branch or the base" },
  { code: ["src/streams/landing.ts"], why: "refuses landing work on main outside a PR" },
  { code: ["src/streams/land.ts", "src/streams/merge.ts", "src/streams/pre-merge.ts", "src/streams/blind-review.ts", "src/streams/rereview.ts"], why: "the landing check and the holds a PR passes before it merges" },
  { code: ["src/maintenance/imports.ts"], why: "the import reader that decides whether a passed pre-merge review still covers a head that merges the base (rereview.ts)" },
  { code: ["src/streams/next.ts"], why: "ownsPath, the glob matcher that decides which before-merge areas a PR touches" },
  { code: ["src/streams/lane.ts"], why: "which lane a task and a stream work in, which usage pacing and the roadmap-done Idle judge (#315)" },
  { code: ["src/docs/docs-config.ts", "src/docs/review-coverage.ts"], why: "the review field's meaning, and this list" },
  { code: ["src/release/**", "src/cli/release.ts"], why: "releases: taking over a release, tagging and publishing" },
  { code: ["src/fs/identity.ts"], why: "which file a name is (device and inode), behind protected-file and snapshot comparisons" },
  { code: ["src/fs/program.ts"], why: "the one resolver that names every program Orchid starts by its absolute path, so none is found in an agent's working folder" },
  { code: ["src/fs/daemon-write.ts"], why: "the one way the daemon writes where agents could leave a link: an agent's place and the protected files" },
  { code: ["src/setup/private-file.ts", "src/setup/env.ts", "src/setup/user-paths.ts"], why: "the secrets file and Orchid's private files, and the home paths the sandbox keeps agents out of" },
  { code: ["src/dashboard-access.ts", "src/dashboard-link.ts"], why: "who may use the dashboard: the access key, sessions and the one-time link" },
  { code: ["src/ledger/agent-images.ts", "src/ledger/images.ts", "src/ledger/artifacts.ts", "src/ledger/artifact-scan.ts", "src/ledger/artifact-scan-child.ts", "src/ledger/artifact-scan-worker.ts", "src/ledger/embedded.ts", "src/ledger/scan-budget.ts"], why: "the share check: which files and pictures may leave the machine, and the secrets found in them" },
  { code: ["src/ledger/override.ts"], why: "the owner's way past a gate that blocks by default" },
  { code: ["src/ledger/questions.ts"], why: "which questions are Orchid's own (isReservedTag) and who may add a finding to its escalation card" },
  { code: ["src/cli/owner-confirm.ts"], why: "confirms in Discord that an owner-only command typed in a terminal is the owner's" },
  { code: ["src/dashboard.ts"], why: "the dashboard's router: sign-in and sign-out, local against network access, acting against read-only" },
  { code: ["src/discord/control.ts", "src/discord/hello.ts"], why: "the bots obey only the owner's Discord id" },
  { code: ["src/github/ci.ts"], why: "the CI verdict that merging and landing gate on" },
  { code: ["src/sandbox/**"], why: "container and remote command hosts: the shell strings, mounts and environment an agent's commands reach" },
  { code: ["plugin/hooks/hooks.json"], why: "which hooks Claude Code runs: removing one switches its checks off" },
  { code: ["plugin/agents/blind-reviewer.md"], why: "the blind reviewer's brief, which the before-merge hold waits on" },
  { code: ["test/docs/review-coverage.test.ts"], why: "the guard on this list and the doc map" },
  { code: ["package.json", "package-lock.json", "vitest.config.ts"], why: "the scripts, dependencies and test selection every check runs through" },
];

/**
 * The primitives a security or authority decision is made with, by the module that exports them.
 * Kept small: each is a check (or the one way across a boundary), not a helper. `via` lists the
 * barrels that re-export them.
 */
export interface GatePrimitive {
  module: string;
  via?: string[];
  names: string[];
  why: string;
}

export const GATE_PRIMITIVES: GatePrimitive[] = [
  { module: "src/authority/owner-only.ts", via: ["src/authority/index.ts"], names: ["requireOwner", "ownerOnlyProblem", "withOwnerActionLog"], why: "the owner-only check" },
  { module: "src/authority/actor.ts", via: ["src/authority/index.ts"], names: ["actor", "callerOf", "isOwner", "discordActor", "isAgentEnv", "runsIn", "isReservedTag", "isAgentLabel"], why: "who is calling: owner, orchestrator or worker, and which ids are Orchid's own" },
  { module: "src/authority/session-record.ts", via: ["src/authority/index.ts"], names: ["sessionRecord", "recordSession", "forgetSession", "forgetAllSessions"], why: "the supervisor's session records and the liveness check that decide whether a session key still names a caller" },
  { module: "src/streams/lane.ts", names: ["streamLane", "taskLane"], why: "the lane a stream or task works in, which usage pacing lets through or holds (#315)" },
  { module: "src/authority/review-gate.ts", via: ["src/authority/index.ts"], names: ["requireReviewRegistrar", "requireIdentityEdit", "sessionHolder"], why: "who may register a reviewer or edit an agent's identity" },
  { module: "src/discord/hello.ts", names: ["isFromOwner"], why: "whether a Discord message is the owner's" },
  { module: "src/dashboard-access.ts", via: ["src/dashboard.ts"], names: ["Sessions", "WrongKeys", "keyMatches", "sameSecret", "newAccessKey", "localRequest", "sameOrigin", "readableHost", "loopbackAddress", "loopbackHost", "overHttps"], why: "the dashboard's access check" },
  { module: "src/github/ci.ts", names: ["ciVerdict"], why: "the CI verdict merging and landing gate on" },
  { module: "src/git/daemon-git.ts", names: ["spawnGit", "agentRepoGit", "hardened", "gitInvocation", "HARDENED_FETCH", "historyCopy", "makePlace", "syncMirror", "bringBack", "placeEnv"], why: "git whose exit status a check reads as an answer, git run in an agent-writable repository, and the way into agents' clones" },
  { module: "src/git/gate-read.ts", names: ["changedFiles", "sameTree", "treeDiff", "isAncestor"], why: "what a hold or a landing decides on: the files a branch changes, whether two trees match, the change a yes binds, whether a commit is on the base. The quality gates read through the same module (mergeBase, changes, blobAt, commits) and are kept from failing open by test/git/git-failure-guard.test.ts, not held" },
  { module: "src/git/agent-git.ts", names: ["agentGitOut", "agentConfig", "agentConfigValues"], why: "reads git settings an agent controls, for the checks that judge them" },
  { module: "src/git/remote-url.ts", names: ["judgeUrl", "urlAccepted", "judgeRewrite", "judgeRemoteName"], why: "whether a remote, a URL rewrite or a remote name is local or may be reached" },
  { module: "src/authority/git-repo.ts", names: ["discoveredRepoProblem", "namedRepoProblem"], why: "refuses git in a repository planted outside the agent's own checkout" },
  { module: "src/authority/sandbox.ts", via: ["src/authority/index.ts"], names: ["sandboxPlan"], why: "the OS sandbox plan an agent starts under" },
  { module: "src/fs/program.ts", names: ["programPath", "tryProgramPath"], why: "which program file Orchid starts for a name: never one found in an agent's working folder or a relative PATH entry" },
  { module: "src/fs/daemon-write.ts", names: ["replaceFile", "safeFolder", "removeName"], why: "the daemon's writes where agents could leave a link: never through one" },
];

/** A comparison with the owner's Discord id, wherever it is written. */
const OWNER_ID_COMPARE = /\bownerId\b\s*[!=]==|[!=]==\s*[\w.]*\bownerId\b/;

const IMPORT = /\b(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Where a relative import from `file` points, as a src path ending in .ts. */
function resolveImport(file: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const parts = file.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/").replace(/\.js$/, ".ts");
}

/** The names a clause like `{ a, type B, c as d }` or `* as x` brings in; `*` for a namespace or a star re-export. */
function importedNames(clause: string): string[] {
  const names: string[] = [];
  if (/(^|,)\s*\*/.test(clause)) names.push("*");
  const braces = clause.match(/\{([\s\S]*)\}/);
  if (braces) {
    for (const part of braces[1]!.split(",")) {
      const t = part.trim();
      if (!t || t.startsWith("type ")) continue;
      names.push(t.split(/\s+as\s+/)[0]!.trim());
    }
  }
  return names;
}

/**
 * The gate primitives `file` (a src path) uses, as `module:name`, read from its imports, re-exports
 * and dynamic imports (type-only imports aside), plus an owner-id comparison. A module that defines
 * a primitive doesn't count as using it.
 */
export function gateUses(file: string, text: string, primitives: GatePrimitive[] = GATE_PRIMITIVES): string[] {
  const used = new Set<string>();
  for (const m of text.matchAll(IMPORT)) {
    const spec = m[3] ?? m[4]!;
    const target = resolveImport(file, spec);
    if (!target) continue;
    const names = m[4] ? ["*"] : m[1] ? [] : importedNames(m[2]!);
    for (const p of primitives) {
      if (p.module === file || p.via?.includes(file)) continue;
      if (target !== p.module && !p.via?.includes(target)) continue;
      for (const n of names) {
        if (n === "*") used.add(`${p.module}:*`);
        else if (p.names.includes(n)) used.add(`${p.module}:${n}`);
      }
    }
  }
  if (OWNER_ID_COMPARE.test(text)) used.add("ownerId comparison");
  return [...used].sort();
}

/** The src files that use a gate primitive, with what they use. */
export function gateUsers(files: { file: string; text: string }[], primitives: GatePrimitive[] = GATE_PRIMITIVES): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of files) {
    const uses = gateUses(f.file, f.text, primitives);
    if (uses.length) out.set(f.file, uses);
  }
  return out;
}

/** Whether `file` feeds a security decision, by SECURITY_CODE. */
export const isSecurityCode = (file: string, set: SecurityCode[] = SECURITY_CODE) => set.some((s) => ownsPath(s.code, file));

/**
 * What the map leaves uncovered among `files`: a file in no area at all, and a security file (by
 * SECURITY_CODE, or a gate user) in no before-merge area. One in an unheld area too is fine: any
 * held area holds the PR.
 */
export function reviewGaps(areas: DocArea[], files: string[], set: SecurityCode[] = SECURITY_CODE, gateUserFiles: Iterable<string> = []): { unmapped: string[]; unheld: string[] } {
  const users = new Set(gateUserFiles);
  const unmapped: string[] = [];
  const unheld: string[] = [];
  for (const file of new Set([...files, ...users])) {
    const owners = areas.filter((a) => ownsPath(a.code ?? [], file));
    if (!owners.length) unmapped.push(file);
    if ((isSecurityCode(file, set) || users.has(file)) && !owners.some((a) => a.review === "before-merge")) unheld.push(file);
  }
  return { unmapped, unheld };
}
