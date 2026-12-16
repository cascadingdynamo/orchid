import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DocArea } from "../../src/docs/docs-config.js";
import { gateUsers } from "../../src/docs/review-coverage.js";
import { ownsPath } from "../../src/streams/next.js";

/**
 * Guard (#322, #307, part of #317): a git read that fails is never "nothing changed". Gate and
 * decision code reads git through src/git/gate-read.ts, whose answers are `ok` with what git said or
 * not ok with why: there is no empty value to fall back on.
 *
 * Gate code is every src file in a doc-map area held before merge, every file that uses a gate
 * primitive (src/docs/review-coverage.ts), and the gate readers #322 names. Two layers:
 *
 * 1. Structural, through the import graph: gate code imports no raw git runner. Each import is
 *    resolved to its module and the names it takes. A raw runner is node:child_process's process
 *    starters, and every export of a src/git module (gate-read aside) that runs git: worked out
 *    from the modules themselves (a declaration that uses a process starter, or another runner, is
 *    one), so a new helper is caught the day it is written. Gate code outside src/git takes only
 *    gate-read's typed readers, unless the file and the names are listed with the decision they
 *    feed and why a failed read can't pass it (RAW_OK, CHILD_OK).
 * 2. Patterns, for what a listed file does with a runner: no git error swallowed into an empty
 *    answer (try/catch, `?? ""`, `|| []`, `.catch(() => [])`, `{ stdout = "" }`, a `spawnGit`
 *    whose status is never read, a read whose failure becomes `false`).
 *
 * A file listed here that no longer does what it is listed for is taken off the list.
 */
const ROOT = path.resolve(__dirname, "../..");
const files = (rel: string): string[] => {
  const full = path.join(ROOT, rel);
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).flatMap((n) => files(path.posix.join(rel, n)));
};
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const SRC = files("src").filter((f) => f.endsWith(".ts"));

/** The gate readers #322 names. */
const GATE_READERS = ["src/streams/**", "src/ledger/**", "src/docs/**", "src/bugs/**", "src/identity/**", "src/attribution/**", "src/maintenance/**", "src/checks/**", "src/authority/real-base.ts"];

const areas = (JSON.parse(read("docs/doc-map.json")) as { areas: DocArea[] }).areas;
const held = areas.filter((a) => a.review === "before-merge").flatMap((a) => a.code ?? []);
const users = gateUsers(SRC.map((file) => ({ file, text: read(file) })));
const GATE_CODE = SRC.filter((f) => ownsPath(held, f) || users.has(f) || ownsPath(GATE_READERS, f));
/** The git layer: where git is run. Its own modules are held to the patterns, not the import rule. */
const GIT_LAYER = SRC.filter((f) => f.startsWith("src/git/"));

/** One import: the module it resolves to and the names it takes ([exported, local]; "*" for all). */
interface Import {
  from: string;
  names: [string, string][];
  /** A re-export (`export { x } from`, `export * from`): the module hands these on as its own. */
  reexport?: boolean;
}

/** Every value import of `text` (in `file`): static, re-exports and dynamic, type-only ones left out. */
export function importsOf(file: string, text: string): Import[] {
  // "child_process" and "node:child_process" are one module.
  const resolve = (s: string) => (s === "child_process" ? CHILD : s.startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(file), s)).replace(/\.js$/, ".ts") : s);
  const out: Import[] = [];
  for (const m of text.matchAll(/^\s*(import|export)\s+(?!type\s)([\s\S]*?)\s+from\s+["']([^"']+)["']/gm)) {
    const clause = m[2]!;
    const names: [string, string][] = [];
    const braces = /\{([^}]*)\}/.exec(clause);
    if (braces)
      for (const part of braces[1]!.split(",").map((p) => p.trim()).filter((p) => p && !p.startsWith("type "))) {
        const [a, b] = part.split(/\s+as\s+/);
        names.push([a!, b ?? a!]);
      }
    const star = /\*\s+as\s+([\w$]+)/.exec(clause);
    if (star) names.push(["*", star[1]!]);
    else if (clause.trim() === "*") names.push(["*", "*"]);
    const def = /^([\w$]+)\s*(?:,|$)/.exec(clause.trim());
    if (def && m[1] === "import") names.push(["default", def[1]!]);
    out.push({ from: resolve(m[3]!), names, reexport: m[1] === "export" });
  }
  for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push({ from: resolve(m[1]!), names: [["*", "*"]] });
  return out;
}

/** node:child_process's process starters. */
const STARTERS = ["execFileSync", "spawnSync", "spawn", "execFile", "exec", "execSync", "fork"];
const CHILD = "node:child_process";
const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

/** `text`'s top-level declarations, each with the text up to the next. */
function declarations(text: string): { name: string; body: string }[] {
  const marks = [...text.matchAll(/^(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)];
  return marks.map((m, i) => ({ name: m[1]!, body: text.slice(m.index! + m[0].length, marks[i + 1]?.index ?? text.length) }));
}

/** Whether `name` (as imported from `from`) runs git, given the runners found so far. */
const isRunner = (runners: Map<string, Set<string>>, from: string, name: string) =>
  (from === CHILD && STARTERS.includes(name)) || runners.get(from)?.has(name) === true || (name === "*" && (from === CHILD || (runners.get(from)?.size ?? 0) > 0));

/**
 * Each module's declarations that run git, gate-read's aside, worked out until nothing more is
 * found. A module re-exports a runner as a runner of its own. In a module `wraps` says yes to, a
 * declaration that uses a runner (or, in the git layer, a process starter) is one too.
 */
export function gitRunners(modules: Record<string, string>, wraps: (file: string) => boolean = () => true): Map<string, Set<string>> {
  const runners = new Map<string, Set<string>>(Object.keys(modules).map((f) => [f, new Set()]));
  const parsed = Object.entries(modules).map(([f, text]) => ({ f, imports: importsOf(f, text), decls: declarations(code(text)) }));
  for (let grew = true; grew; ) {
    grew = false;
    for (const { f, imports, decls } of parsed) {
      const mine = runners.get(f)!;
      // What it re-exports from a runner is a runner of its own, under the name it is handed on as.
      for (const i of imports.filter((x) => x.reexport))
        for (const [n, local] of i.names) {
          const handed = n === "*" ? [...(runners.get(i.from) ?? [])] : isRunner(runners, i.from, n) ? [local] : [];
          for (const h of handed.filter((x) => !mine.has(x))) {
            mine.add(h);
            grew = true;
          }
        }
      if (!wraps(f)) continue;
      // A process starter is git inside the git layer; elsewhere one that starts git is refused on its own (below).
      const atoms = [...imports.filter((i) => !i.reexport).flatMap((i) => i.names.filter(([n]) => (i.from !== CHILD || f.startsWith("src/git/")) && isRunner(runners, i.from, n)).map(([, local]) => local)).filter((l) => l !== "*"), ...mine];
      for (const d of decls)
        if (!mine.has(d.name) && atoms.some((a) => new RegExp(`(?<![\\w$.])${a.replace(/\$/g, "\\$")}\\b`).test(d.body))) {
          mine.add(d.name);
          grew = true;
        }
    }
  }
  return runners;
}

const MODULES = Object.fromEntries(SRC.filter((f) => f !== "src/git/gate-read.ts").map((f) => [f, read(f)]));
/**
 * The raw runners: the git layer's, and what any module hands on of them by re-export. Importing
 * one outside the git layer makes a file a wrapper, listed below with the decision it feeds.
 */
const RUNNERS = gitRunners(MODULES, (f) => f.startsWith("src/git/"));
/**
 * Every file that starts git, directly or through any runner (a wrapper of a wrapper included):
 * each is held to the patterns.
 */
const RUNNER_FILES = [...gitRunners(MODULES)].filter(([, names]) => names.size > 0).map(([f]) => f);

/** The raw git runners `file` imports, as `module: name`. */
export function rawImports(file: string, text: string, runners = RUNNERS): string[] {
  return importsOf(file, text).flatMap((i) => i.names.filter(([n]) => i.from !== CHILD && isRunner(runners, i.from, n)).map(([n]) => `${i.from}: ${n}`));
}

/**
 * `<file>` -> the raw runners it may import, the decision each read feeds, and why a failed read
 * can't pass it. Writes (fetch, push, worktree and branch upkeep) are listed as writes: their
 * reads, where they decide, go through gate-read.
 */
const RAW_OK: Record<string, { names: string[]; why: string }> = {
  "src/authority/actor.ts": { names: ["execGit"], why: "toplevel(): where a pinned check's call runs. A folder git can't place runs in no checkout, so runsIn() says no and the pinned check refuses" },
  "src/authority/places.ts": { names: ["execGit"], why: "projectPlaces(): the places the daemon may act in. Without the worktree list it acts only in the main checkout: fewer places, never more" },
  "src/authority/real-base.ts": { names: ["spawnGit"], why: "a fetch of the base (a write); whether the commit arrived is read through gate-read (commitAt), and one it can't read is reported" },
  "src/archive/archive.ts": { names: ["execGit"], why: "`git mv` when archiving a tracked path (a write); git refusing it moves the file on disk instead, which the index then shows as a delete and an add" },
  "src/archive/referrers.ts": { names: ["execGit"], why: "projectFiles(): the files searched for links to an archived path; a list git can't give is replaced by a walk of the folder (more files, never none)" },
  "src/cli/docs.ts": { names: ["execGit"], why: "gitRoot(): the folder `orchid docs` works in; one git can't place is the folder itself, whose files the docs check then reads (its own tracked-file read throws where .git exists)" },
  "src/streams/local-land.ts": { names: ["runGit", "spawnGit"], why: "the owner-approved merge into local main: merge --ff-only, update-index, commit-tree and update-ref (writes), each held when git refuses, with main read back through gate-read before it counts as merged; and the worktree list, the git folder, ls-tree and hash-object, whose failure holds the merge" },
  "src/direction/not-now.ts": { names: ["archiveBranch"], why: "parks a stream's branch (a write); its reads go through gate-read and throw when they fail" },
  "src/measure/run.ts": { names: ["execGit"], why: "the measuring run's own scratch repository; a failed git throws and stops the measure" },
  "src/setup/adopt.ts": { names: ["execGit"], why: "adopt's draft of the project (tags, commit count, origin) for the owner to review; a failed read leaves that line out of the draft, and nothing is gated on it" },
  "src/setup/hotspots.ts": { names: ["execGit"], why: "adopt's suggested foundation tasks from recent history; a failed read suggests none, and nothing is gated on it" },
  "src/backup/snapshot.ts": { names: ["agentRepoGit", "execGit", "syncMirror"], why: "backups (writes). worktreeHead(): no HEAD makes the destructive check ask before any history edit (gitWorkState); a for-each-ref that fails throws, never an empty tip list" },
  "src/cli/app.ts": { names: ["execGit", "spawnGit", "addStreamWorktree", "checkWorktree", "cleanupMerged", "restoreBranch", "tidyBranches"], why: "orchidVersion() (the commit shown next to the version); fullCommit(): a ref git can't read resolves to nothing and `ci sync` refuses, a full id names itself; a fetch before review (a write); stream places and branch upkeep (writes, whose reads go through gate-read in branches.ts)" },
  "src/cli/release.ts": { names: ["execGit"], why: "gitRoot(): the folder a release runs from; one git can't place is the folder itself, where each release step's git then fails on its own. The tags and commits a release reads go through its throwing git()" },
  "src/cli/regenerate.ts": { names: ["runGit"], why: "`orchid stream regenerate` on a stopped merge in the agent's worktree, through the agent-repo entry (agentRepo: true). runGit is Checked: a read that fails fails the command, never \"no conflicts\"; what it stages is then checked to leave nothing unmerged" },
  "src/cli/setup.ts": { names: ["execGit"], why: "setup's report of the checkout it runs in; it decides nothing" },
  "src/daemon.ts": { names: ["mainRepoRoot", "ownerGlobalConfig", "tidyBranches"], why: "mainRepoRoot() throws when git can't find the repository; ownerGlobalConfig() is the owner's settings for Orchid's own git (#317); branch upkeep reads through gate-read" },
  "src/forge/forge.ts": { names: ["execGit"], why: "originUrl(): the remote a forge is guessed from, for setup's advice; the forge Orchid acts on comes from orchid.config.json (forgeNamingProblem)" },
  "src/hooks/handlers.ts": { names: ["execGit"], why: "hookRole(): a folder git can't place is a worker's, the stricter role; linkedWorktree(): a folder git can't place is the main checkout, where every check is the strictest" },
  "src/ledger/project.ts": { names: ["GitWorktreeSource", "mainRepoRoot"], why: "the project's root (mainRepoRoot throws when git can't find it) and the worktree list reconcile reports from; the list throws on a failed read" },
  "src/release/through-pr.ts": { names: ["cleanupMerged"], why: "branch upkeep after a release PR merged (a write); its reads go through gate-read and keep the branch when they fail" },
  "src/streams/bring-back.ts": { names: ["bringBack"], why: "brings agents' work into the main repository: a write" },
  "src/streams/land.ts": { names: ["cleanupMerged"], why: "branch upkeep after a merge (a write); its reads go through gate-read and keep the branch when they fail" },
  "src/streams/landed.ts": { names: ["spawnGit"], why: "a fetch whose exit isn't read (a write): the refs are read through gate-read after it" },
  "src/streams/landing.ts": { names: ["agentConfig", "agentConfigValues", "agentGitOut"], why: "the landing check reads an agent's own clone through the agent-clone entry. A setting it can't read refuses the command (agentConfig is Checked); a HEAD it can't read counts as main; a reset target it can't place lands; a FETCH_HEAD it can't read is not main's upstream" },
  "src/streams/merge.ts": { names: ["execGit"], why: "writes only (fetch, update-ref, push, a fast-forward); its reads go through gate-read" },
  "src/streams/revert.ts": { names: ["spawnGit"], why: "an owner's revert: it writes a branch, and every read checks git's exit (git().ok); a merge it can't read is not found, so the revert refuses" },
  "src/streams/rework.ts": { names: ["historyCopy", "spawnGit"], why: "how much of a commit later work rewrote: a number in reports and grades, never a gate; a failed read counts no rework" },
  "src/streams/spike.ts": { names: ["archiveBranch"], why: "archives a finished spike's branch (a write); its reads go through gate-read and stop the archive when they fail" },
  "src/supervisor/restricted.ts": { names: ["configFileKeys"], why: "restricted mode's look at a place's git config: a file git can't read is itself reported as found, so the place is treated as unsafe" },
  "src/supervisor/sandboxing.ts": { names: ["ensureOrchestratorPlace"], why: "makes the orchestrator's place (a write)" },
  "src/update/update.ts": { names: ["spawnGit"], why: "Orchid's own update runs git as a shell step and reads its exit code (code: status ?? 1); never a gate on a project" },
};

/** `<file>` -> the programs it starts with node:child_process; never git, which goes through the git layer. */
const CHILD_OK: Record<string, string> = {
  "src/authority/place-jail.ts": "the jail (bwrap or sandbox-exec) around cat reading a clone's HEAD or index as data; git itself it never starts (#537 review)",
  "src/cli/app.ts": "Orchid itself (process.execPath), for the supervised child",
  "src/dashboard-link.ts": "the system's opener for the dashboard link",
  "src/forge/cli.ts": "the forge's CLI",
  "src/fs/process-holder.ts": "ps (macOS), to read a process's start the same way for a lease's holder and for the process checking it",
  "src/jobs/exec.ts": "the POSIX shell for `orchid run`",
  "src/jobs/process-probe.ts": "the OS's memory tools (vm_stat) for the job queue",
  "src/ledger/artifact-scan.ts": "Orchid's own artifact scanner, forked",
  "src/maintenance/health.ts": "the POSIX shell for a health command",
  "src/measure/grade.ts": "the graded command and taskkill",
  "src/process/mac-worker-orphans.ts": "macOS lsof for working folders after a crash. A failed lookup holds affected worker places for retry (#685)",
  "src/setup/private-file.ts": "the OS's permission tools (icacls, whoami)",
  "src/shell/process-tree.ts": "Windows PowerShell (the process list) and taskkill, to stop what a killed git started",
  "src/supervisor/auth.ts": "the agent CLI's `auth status`",
  "src/update/update.ts": "the update's shell steps other than git",
  "src/update/versions.ts": "the agent CLI's `--version`",
};

/**
 * `<file>` -> why it uses createRequire. Nothing else may: a require built at run time loads a
 * module the import graph never sees. None of these may load node:child_process.
 */
const REQUIRE_OK: Record<string, string> = {
  "src/db/sqlite.ts": "loads node:sqlite, which has no static import on every supported Node",
  "src/ledger/artifact-scan.ts": "resolves tsx's loader path for the scanner it forks",
  "src/reuse/catalog.ts": "resolves the project's own packages for the reuse catalog",
};

/** Lines (1-based) of an `import()` whose module is not one plain string, and of createRequire. */
export function hiddenImports(source: string): number[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/^([ \t]*)\/\/.*$/gm, (l) => " ".repeat(l.length));
  const out: number[] = [];
  const lineOf = (at: number) => text.slice(0, at).split("\n").length;
  for (const m of text.matchAll(/\bimport\s*\(\s*/g)) {
    const rest = text.slice(m.index! + m[0].length);
    if (!/^(["'])[^"'`$\n]*\1\s*\)/.test(rest)) out.push(lineOf(m.index!));
  }
  for (const m of text.matchAll(/\bcreateRequire\b/g)) out.push(lineOf(m.index!));
  return [...new Set(out)];
}

/** A call that runs git: Orchid's git entries, git by name, or a local wrapper named for git. */
const GIT_CALL = /(?<!function\s+)\b(?:execGit|spawnGit|agentRepoGit|agentGitOut|gitProcess|gitProcessOut|runGit|shellGit|bgit|git|gitOut|gitTry|gitDo|gitIn\(\w+\))\s*\(|\b(?:execFileSync|spawnSync|execFile|spawn)\(\s*(?:["'`]git["'`]|gitProgram\(\))|this\.git\(/;
/** A call that starts git and hands back its exit instead of throwing: its status must be read. */
const SPAWN_CALL = /\b(?:spawnGit|gitProcess(?!Out)|spawnSync\(\s*(?:["'`]git["'`]|gitProgram\(\)))/;
/** A read subcommand. */
const READS = /["'`](diff|diff-tree|diff-index|log|ls-files|ls-tree|merge-base|rev-parse|rev-list|show|cat-file|for-each-ref|show-ref|status|symbolic-ref|blame|remote|branch|tag|config)["'`]/;
/** What a failed read turns into when it is swallowed. */
const EMPTY = /^\s*(?:return\s+)?(?:""|''|``|\[\]|undefined|null|new (?:Set|Map)(?:<[^>]*>)?\(\)|\{\s*\})?\s*;?\s*$/;
/** ...and, after a read, an answer. */
const ANSWER = /^\s*return\s+(?:false|true|0)\s*;?\s*$/;
/** An output defaulted to empty, or a rejection caught into one. */
const DEFAULTED = /(?:\?\?|\|\|)\s*(?:""|''|``|\[\])|\.catch\(\s*(?:\([^)]*\)|\w+)\s*=>\s*(?:""|''|``|\[\]|undefined|null|false)\s*\)/;

/** The index of the brace that closes the one at `open` (quotes and comments ignored: the code here is plain enough). */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return text.length;
}

/** The statement that starts at `at`: to the `;` that ends it at the same depth. */
function statement(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (--depth < 0) return text.slice(at, i);
    } else if (c === ";" && depth === 0) return text.slice(at, i);
  }
  return text.slice(at);
}

/** Lines (1-based) where a git error is swallowed into an empty answer. */
export function swallowedGitErrors(source: string): number[] {
  // Comments blanked, lines kept.
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/^([ \t]*)\/\/.*$/gm, (l) => " ".repeat(l.length));
  const out: number[] = [];
  const lineOf = (at: number) => text.slice(0, at).split("\n").length;
  // try { <git> } catch { <empty> }, or catch { return false } after a read.
  for (const m of text.matchAll(/\btry\s*\{/g)) {
    const open = m.index! + m[0].length - 1;
    const end = closing(text, open);
    const handler = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(text.slice(end + 1));
    if (!handler) continue;
    const hOpen = end + 1 + handler[0].length - 1;
    const body = text.slice(hOpen + 1, closing(text, hOpen));
    const tried = text.slice(open + 1, end);
    if (GIT_CALL.test(tried) && (EMPTY.test(body) || (READS.test(tried) && ANSWER.test(body)))) out.push(lineOf(m.index!));
  }
  // A git call whose statement defaults its output to empty, catches into empty, or takes its stdout
  // (`.stdout`, `{ stdout = "" }`) without its status.
  const git = new RegExp(GIT_CALL.source, "g");
  for (const m of text.matchAll(git)) {
    const at = m.index!;
    const lineStart = text.lastIndexOf("\n", at) + 1;
    const stmt = statement(text, lineStart);
    if (DEFAULTED.test(stmt)) out.push(lineOf(at));
    if (!SPAWN_CALL.test(text.slice(at, at + 60))) continue;
    const after = statement(text, at);
    if (/\)\s*\??\.\s*stdout\b/.test(after)) out.push(lineOf(at));
    const destructured = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*$/.exec(text.slice(lineStart, at));
    if (destructured && !/\b(status|error)\b/.test(destructured[1]!)) out.push(lineOf(at));
    const named = /(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?$/.exec(text.slice(lineStart, at));
    if (named) {
      const rest = text.slice(at);
      const v = named[1]!.replace(/\$/g, "\\$");
      // A run that didn't end 0 read as an empty answer: `if (r.status !== 0) return [];` (#375).
      const bail = new RegExp(`\\bif\\s*\\(\\s*${v}\\.status\\s*!==?\\s*0\\s*\\)\\s*(?:\\{\\s*)?return\\s+(?:""|''|\`\`|\\[\\]|undefined|null)\\s*;`).exec(rest);
      if (bail) out.push(lineOf(at + bail.index));
      if (!new RegExp(`\\b${v}\\.(?:status|error)\\b|\\b${v}\\s*\\)`).test(rest)) out.push(lineOf(at));
      const def = new RegExp(`\\b${v}\\??\\.stdout\\s*(?:\\?\\?|\\|\\|)\\s*(?:""|''|\`\`|\\[\\])`).exec(rest);
      // Read with its status in one statement (`{ ok: r.status === 0, out: r.stdout ?? "" }`), or not at all.
      if (def && !new RegExp(`\\b${v}\\.status\\b`).test(statement(text, text.lastIndexOf("\n", at + def.index) + 1))) out.push(lineOf(at + def.index));
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** `<file>` -> why its swallowed git error decides nothing, or fails closed where it is read. */
const SWALLOW_OK: Record<string, string> = {
  "src/authority/actor.ts": RAW_OK["src/authority/actor.ts"]!.why,
  "src/authority/places.ts": RAW_OK["src/authority/places.ts"]!.why,
  "src/backup/snapshot.ts": RAW_OK["src/backup/snapshot.ts"]!.why,
  "src/archive/archive.ts": RAW_OK["src/archive/archive.ts"]!.why,
  "src/cli/app.ts": "orchidVersion(): the commit shown next to Orchid's version",
  "src/cli/setup.ts": RAW_OK["src/cli/setup.ts"]!.why,
  "src/forge/forge.ts": RAW_OK["src/forge/forge.ts"]!.why,
  "src/git/agent-git.ts":
    "agentGitOut(): undefined is 'git refused or failed', and the landing check takes the stricter side each time: a HEAD it can't read is main, a reset target it can't place lands, a FETCH_HEAD it can't read is not main's upstream, a repository it can't name is the project's own; config reads are Checked (agentConfig)",
  "src/git/daemon-git.ts":
    "carriedSystemSettings(): a system config git can't read (or one that times out) carries no line-ending, long-path, SSL or credential setting into Orchid's own git, which then fails to fetch rather than reading more; worksInArea(): a repository git can't place counts as in an agent's area, the hardened side",
  "src/hooks/handlers.ts": RAW_OK["src/hooks/handlers.ts"]!.why,
  "src/setup/adopt.ts": RAW_OK["src/setup/adopt.ts"]!.why,
  "src/setup/hotspots.ts": RAW_OK["src/setup/hotspots.ts"]!.why,
  "src/streams/rework.ts": RAW_OK["src/streams/rework.ts"]!.why,
};

/** The nine ways #359's review got a swallowed read past the first guard, each its own mutation. */
const EVASIONS = [
  `const out = await git(root, ["ls-files"]).catch(() => []);`,
  `const out = spawnGit(["-C", root, "ls-files"], { cwd: root, encoding: "utf8" }).stdout ?? "";`,
  `const out = spawnGit(["-C", root, "log"], { cwd: root, encoding: "utf8" })?.stdout ?? "";`,
  `const r = spawnSync("git", ["-C", root, "diff", "--name-only"], { encoding: "utf8" });\nreturn r.stdout.split("\\n");`,
  `const out = execGit(["-C", root, "ls-files"], { cwd: root, encoding: "utf8" })\n  || "";`,
  `const { stdout = "" } = spawnGit(["-C", root, "ls-files"], { cwd: root, encoding: "utf8" });`,
  `const r = spawnGit(["-C", root, "log"], { cwd: root, encoding: "utf8" });\nif (r.status === 0) seen++;\nconst out = r.stdout ?? "";`,
  `const r = spawnGit(["-C", root, "diff"], { cwd: root, encoding: "utf8" });\nreturn r.stdout.trim().split("\\n");`,
  `function on(a, b) {\n  try {\n    execGit(["merge-base", "--is-ancestor", a, b], {});\n    return true;\n  } catch {\n    return false;\n  }\n}`,
];

describe("a failed git read is a failure, never 'nothing changed' (#322, #307)", () => {
  it("knows a swallowed git error when it sees one", () => {
    const bad = [
      `function git(cwd) {\n  try {\n    return execGit(["-C", cwd, "log"], {});\n  } catch {\n    return "";\n  }\n}`,
      `function g() {\n  try {\n    return execGit(["ls-files"], {}).split("\\n");\n  } catch {\n    return [];\n  }\n}`,
      `function g() {\n  try {\n    return execGit(["rev-parse", "HEAD"], {});\n  } catch {\n    return undefined;\n  }\n}`,
      `function g() {\n  try {\n    mergeBase = git("merge-base", "HEAD", b);\n  } catch {\n    // Next.\n  }\n}`,
      `const out = (git(root, ["ls-files"]) ?? "").split(GIT_OUTPUT);`,
      `const t = this.git(["ls-tree", head]) || [];`,
      ...EVASIONS,
    ];
    for (const s of bad) expect(swallowedGitErrors(s), s).not.toEqual([]);
    const ok = [
      `const r = changedFiles(root, a, b);\nreturn r.ok ? r.out : [];`,
      `try {\n  return JSON.parse(text);\n} catch {\n  return undefined;\n}`,
      `function gitDo(cwd) {\n  try {\n    execGit(["fetch"], {});\n    return true;\n  } catch {\n    return false;\n  }\n}`,
      `try {\n  execGit(["push"], {});\n} catch (err) {\n  throw new Error(String(err));\n}`,
      `const r = spawnGit(["-C", root, "ls-files"], { cwd: root, encoding: "utf8" });\nif (r.status !== 0) return fail(r.stderr);\nreturn r.stdout.split("\\n");`,
      `const r = spawnGit(["-C", root, "rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });\nreturn { ok: r.status === 0, out: (r.stdout ?? "").trim() };`,
      `// const out = spawnGit(["ls-files"]).stdout ?? "";`,
    ];
    for (const s of ok) expect(swallowedGitErrors(s), s).toEqual([]);
  });

  it("finds the git runners from the modules themselves, and every import of one", () => {
    const runners = gitRunners({
      "src/git/a.ts": `import { spawnSync } from "node:child_process";\nexport function run(args) {\n  return spawnSync("git", args);\n}\nexport const NAME = "a";\nexport function wrapped(x) {\n  return run([x]);\n}`,
      "src/git/b.ts": `import { wrapped as w } from "./a.js";\nexport function deeper() {\n  return w("log");\n}\nexport function pure() {\n  return 1;\n}`,
    });
    expect([...runners.get("src/git/a.ts")!].sort()).toEqual(["run", "wrapped"]);
    expect([...runners.get("src/git/b.ts")!]).toEqual(["deeper"]);
    expect(rawImports("src/streams/x.ts", `import { deeper, pure } from "../git/b.js";\nimport type { run } from "../git/a.js";`, runners)).toEqual(["src/git/b.ts: deeper"]);
    expect(rawImports("src/streams/x.ts", `export { run } from "../git/a.js";`, runners)).toEqual(["src/git/a.ts: run"]);
    expect(rawImports("src/streams/x.ts", `const m = await import("../git/a.js");`, runners)).toEqual(["src/git/a.ts: *"]);
    expect(rawImports("src/streams/x.ts", `import { NAME } from "../git/a.js";\nimport { pure } from "../git/b.js";`, runners)).toEqual([]);
    // The real git layer: its runners are found, gate-read's readers are not among them.
    for (const name of ["execGit", "spawnGit", "agentRepoGit"]) expect(RUNNERS.get("src/git/daemon-git.ts")).toContain(name);
    expect(RUNNERS.get("src/git/agent-git.ts")).toContain("agentGitOut");
    expect(RUNNERS.has("src/git/gate-read.ts")).toBe(false);
  });

  it("covers the held areas, the gate primitives' users and the gate readers", () => {
    for (const f of ["src/git/gate-read.ts", "src/streams/pre-merge.ts", "src/maintenance/diff.ts", "src/attribution/attribution.ts", "src/ledger/spec.ts", "src/authority/destructive.ts", "src/backup/snapshot.ts"]) expect(GATE_CODE).toContain(f);
  });

  it("imports no raw git runner outside the git layer: only gate-read's typed readers, or a listed one with the decision it feeds", () => {
    const outside = SRC.filter((f) => !GIT_LAYER.includes(f));
    const found = outside.flatMap((f) => rawImports(f, read(f)).filter((r) => !RAW_OK[f]?.names.includes(r.slice(r.indexOf(": ") + 2))).map((r) => `${f} -> ${r}`));
    expect(found).toEqual([]);
    const children = outside.filter((f) => importsOf(f, read(f)).some((i) => i.from === CHILD) && !(f in CHILD_OK));
    expect(children).toEqual([]);
    // A listed file still imports every name it is listed for; one that stopped is taken off.
    const stale = Object.entries(RAW_OK).flatMap(([f, { names }]) => (!SRC.includes(f) || GIT_LAYER.includes(f) ? [f] : names.filter((n) => !rawImports(f, read(f)).some((r) => r.endsWith(`: ${n}`))).map((n) => `${f}: ${n}`)));
    expect(stale).toEqual([]);
    expect(Object.keys(CHILD_OK).filter((f) => !SRC.includes(f) || !importsOf(f, read(f)).some((i) => i.from === CHILD))).toEqual([]);
  });

  it("starts no git with node:child_process outside the git layer", () => {
    const found = SRC.filter((f) => !GIT_LAYER.includes(f)).flatMap((f) =>
      code(read(f))
        .split("\n")
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => /\b(?:execFileSync|spawnSync|execFile|spawn|exec|execSync)\(\s*(?:["'`]git(?:\.exe)?["'`]|gitProgram\(\))/.test(l))
        .map(({ l, i }) => `${f}:${i + 1}: ${l.trim()}`),
    );
    expect(found).toEqual([]);
  });

  it("loads no module the import graph can't see: every import() names one plain string, and createRequire is listed", () => {
    const found = SRC.flatMap((f) => (f in REQUIRE_OK ? hiddenImports(read(f)).filter((l) => !/createRequire/.test(read(f).split("\n")[l - 1]!)) : hiddenImports(read(f))).map((l) => `${f}:${l}`));
    expect(found).toEqual([]);
    for (const [f] of Object.entries(REQUIRE_OK)) expect(read(f), f).toMatch(/\bcreateRequire\b/);
    // node:child_process is named only in a static import, which the import rule reads.
    const named = SRC.flatMap((f) =>
      code(read(f))
        .split("\n")
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => /["'`](?:node:)?child_process["'`]/.test(l) && !/^\s*import\s.*\sfrom\s+["'](?:node:)?child_process["'];?\s*$/.test(l) && !/\bimport\(["'](?:node:)?child_process["']\)/.test(l))
        .map(({ l, i }) => `${f}:${i + 1}: ${l.trim()}`),
    );
    expect(named).toEqual([]);
  });

  it("catches the second review's evasions of the import rule (mutation)", () => {
    expect(hiddenImports(`const m = await import("../git/" + "daemon-git.js");`)).toEqual([1]);
    expect(hiddenImports("const m = await import(`../git/${name}.js`);")).toEqual([1]);
    expect(hiddenImports(`import { createRequire } from "node:module";\nconst cp = createRequire(import.meta.url)("node:child_process");`)).not.toEqual([]);
    expect(hiddenImports(`const m = await import("../git/gate-read.js");`)).toEqual([]);
    // Both spellings of node:child_process are one module: in the import graph, the runner search and the child-process rule.
    for (const spelling of ["child_process", "node:child_process"]) {
      expect(importsOf("src/text/x.ts", `import { execFileSync } from "${spelling}";`)).toEqual([{ from: CHILD, names: [["execFileSync", "execFileSync"]], reexport: false }]);
      expect(importsOf("src/text/x.ts", `const cp = await import("${spelling}");`)).toEqual([{ from: CHILD, names: [["*", "*"]] }]);
      expect([...gitRunners({ "src/git/a.ts": `import { spawnSync } from "${spelling}";\nexport function run(args) {\n  return spawnSync("git", args);\n}` }).get("src/git/a.ts")!]).toEqual(["run"]);
    }
    const unlisted = (f: string, text: string) => importsOf(f, text).some((i) => i.from === CHILD) && !(f in CHILD_OK);
    expect(unlisted("src/maintenance/diff.ts", `import { execFileSync } from "child_process";\n${read("src/maintenance/diff.ts")}`)).toBe(true);
    expect(unlisted("src/maintenance/diff.ts", `const cp = await import("child_process");\n${read("src/maintenance/diff.ts")}`)).toBe(true);
    // A re-export through a module outside the git layer is an import there, and a runner to whoever imports it.
    const runners = gitRunners(
      {
        "src/git/a.ts": `import { spawnSync } from "node:child_process";\nexport function run(args) {\n  return spawnSync("git", args);\n}`,
        "src/text/b.ts": `export { run as quiet } from "../git/a.js";`,
        "src/text/c.ts": `import { run } from "../git/a.js";\nexport function wrap(x) {\n  return run([x]);\n}`,
      },
      (f) => f.startsWith("src/git/"),
    );
    expect(rawImports("src/text/b.ts", `export { run as quiet } from "../git/a.js";`, runners)).toEqual(["src/git/a.ts: run"]);
    expect(rawImports("src/streams/x.ts", `import { quiet } from "../text/b.js";`, runners)).toEqual(["src/text/b.ts: quiet"]);
    // A wrapper outside the git layer: its own import is the one listed; and it runs git, so its patterns are scanned.
    expect(rawImports("src/text/c.ts", `import { run } from "../git/a.js";`, runners)).toEqual(["src/git/a.ts: run"]);
    expect([...gitRunners({ "src/git/a.ts": `import { spawnSync } from "node:child_process";\nexport function run(args) {\n  return spawnSync("git", args);\n}`, "src/text/c.ts": `import { run } from "../git/a.js";\nexport function wrap(x) {\n  try {\n    return run(["ls-files", x]);\n  } catch {\n    return [];\n  }\n}` }).get("src/text/c.ts")!]).toEqual(["wrap"]);
    expect(RUNNER_FILES).toContain("src/archive/archive.ts");
    // The live hole the review found: case-collision's index read swallowed into [] (now through gate-read).
    const old = `import { execGit } from "../git/daemon-git.js";\nexport function gitIndex(root: string): string[] {\n  try {\n    return execGit(["-C", root, "ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\\0").filter(Boolean);\n  } catch {\n    return [];\n  }\n}`;
    expect(rawImports("src/archive/case-collision.ts", old)).toEqual(["src/git/daemon-git.ts: execGit"]);
    expect(swallowedGitErrors(old)).not.toEqual([]);
    expect(rawImports("src/archive/case-collision.ts", read("src/archive/case-collision.ts"))).toEqual([]);
  });

  it("swallows no git error into an empty answer in gate code, the git layer, or any file that runs git", () => {
    const scanned = [...new Set([...GATE_CODE, ...GIT_LAYER, ...RUNNER_FILES])];
    const found = scanned.filter((f) => !(f in SWALLOW_OK)).flatMap((f) => swallowedGitErrors(read(f)).map((l) => `${f}:${l}`));
    expect(found).toEqual([]);
    expect(Object.keys(SWALLOW_OK).filter((f) => !scanned.includes(f) || !swallowedGitErrors(read(f)).length)).toEqual([]);
  });

  it("catches each of the review's nine evasions, planted in a real gate file (mutation)", () => {
    const file = "src/maintenance/diff.ts";
    expect(swallowedGitErrors(read(file))).toEqual([]);
    for (const e of EVASIONS) expect(swallowedGitErrors(`${read(file)}\nfunction planted(root: string) {\n${e}\n}\n`), e).not.toEqual([]);
    const mutant = `${read(file)}\nfunction git(cwd: string, ...args: string[]) {\n  try {\n    return execGit(["-C", cwd, ...args], {});\n  } catch {\n    return "";\n  }\n}\n`;
    expect(swallowedGitErrors(mutant)).not.toEqual([]);
    // The import rule: a gate file that takes a raw runner fails until it is listed.
    expect(rawImports(file, `import { spawnGit } from "../git/daemon-git.js";\n${read(file)}`)).toEqual(["src/git/daemon-git.ts: spawnGit"]);
    expect(rawImports(file, `import { agentGitOut } from "../git/agent-git.js";\n${read(file)}`)).toEqual(["src/git/agent-git.ts: agentGitOut"]);
    expect(rawImports(file, `import { GitWorktreeSource } from "../git/worktrees.js";\n${read(file)}`)).toEqual(["src/git/worktrees.ts: GitWorktreeSource"]);
  });
});

/**
 * Guard (#364, #375; #317 class 5, a rule in one path only): every git process Orchid starts is
 * timed, killable, and its failure is a typed failure. src/git/process.ts is the one place a git
 * process starts; daemon-git.ts hardens what it starts; everything else reaches git through
 * daemon-git.ts's entries (runGit, execGit, spawnGit, agentRepoGit) or a Shell's shellGit.
 */
const PROCESS = "src/git/process.ts";

/** `<file>` -> why it may hand a checked git result on as an empty answer when the read failed. */
const CHECKED_EMPTY_OK: Record<string, string> = {
  "src/docs/docs.ts": "staleDocs(): advice on which docs fell behind their code; a log git can't read counts no commits and holds nothing",
  "src/docs/hits.ts": "checkHits(): a tracked list git can't give inside a checkout throws first; outside a checkout there is nothing tracked, and the doc map is checked against the folder",
};

/** Lines (1-based) where a checked result's failure becomes an empty answer: `r.ok ? r.out : []`, `if (!r.ok) return "";`. */
export function defaultedChecked(source: string): number[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/^([ \t]*)\/\/.*$/gm, (l) => " ".repeat(l.length));
  const empty = `(?:""|''|\`\`|\\[\\]|new (?:Set|Map)(?:<[^>]*>)?\\(\\))`;
  const lineOf = (at: number) => text.slice(0, at).split("\n").length;
  const out: number[] = [];
  for (const m of text.matchAll(new RegExp(`\\b([\\w$]+)\\??\\.ok\\s*\\?\\s*\\1\\.out\\b[^:;?]*:\\s*${empty}`, "g"))) out.push(lineOf(m.index!));
  for (const m of text.matchAll(new RegExp(`\\bif\\s*\\(\\s*!\\s*([\\w$]+)\\??\\.ok\\s*\\)\\s*(?:\\{\\s*)?return\\s+${empty}\\s*;`, "g"))) out.push(lineOf(m.index!));
  for (const m of text.matchAll(new RegExp(`\\b([\\w$]+)\\??\\.ok\\s*===?\\s*false\\s*\\)\\s*(?:\\{\\s*)?return\\s+${empty}\\s*;`, "g"))) out.push(lineOf(m.index!));
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Calls of a Shell's run() whose program is git, or a variable that could be: `shell.run("git", ...)`, `o.shell.run(cmd, ...)`. */
export function shellRuns(source: string): { line: number; program: string }[] {
  const text = code(source);
  return [...text.matchAll(/\bshell\.run\(\s*([^,]+),/g)].map((m) => ({ line: text.slice(0, m.index!).split("\n").length, program: m[1]!.trim() }));
}

/** `<file>` -> the variables its Shell runs as programs, with why none is git. */
const SHELL_PROGRAMS: Record<string, Record<string, string>> = {
  "src/update/update.ts": { '"git"': "shellGit(): the one checked git through a Shell", cmd: "must(): git is sent to shellGit before this line" },
  "src/forge/cli.ts": { bin: "the forge's CLI (gh, glab)" },
  "src/release/tree.ts": { "posixShell()": "release.checks commands, through the POSIX shell" },
  "src/setup/wizard.ts": { claude: "the agent CLI" },
  "src/setup/doctor.ts": { 'process.platform === "win32" ? "where" : "which"': "which/where, to find a program", claude: "the agent CLI" },
};

/** Bare modules src may import: none of them starts git. A package that can start a process is added here only with its reason. */
const PACKAGES: Record<string, string> = {
  commander: "the CLI's argument parser",
  "discord.js": "the Discord bot's client",
  "@anthropic-ai/claude-agent-sdk": "starts the agent CLI (by its absolute path, test/fs/program-guard.test.ts), never git",
};

describe("every git process is timed and checked (#364, #375)", () => {
  const imports = (f: string) => importsOf(f, read(f));

  it("starts git processes only in src/git/process.ts, and only daemon-git.ts asks it to", () => {
    // In the git layer, only process.ts takes node:child_process's process starters.
    expect(GIT_LAYER.filter((f) => f !== PROCESS && imports(f).some((i) => i.from === CHILD && i.names.some(([n]) => STARTERS.includes(n) || n === "*")))).toEqual([]);
    // Its process starters, by import: daemon-git.ts alone (tests aside), which hardens each run first.
    const starters = ["gitProcess", "gitProcessOut", "*"];
    expect(SRC.filter((f) => f !== "src/git/daemon-git.ts" && imports(f).some((i) => i.from === PROCESS && !i.reexport && i.names.some(([n]) => starters.includes(n))))).toEqual([]);
    expect(SRC.filter((f) => imports(f).some((i) => i.from === PROCESS && i.reexport && i.names.some(([n]) => starters.includes(n))))).toEqual([]);
    // daemon-git.ts imports no process starter of its own.
    expect(imports("src/git/daemon-git.ts").filter((i) => i.from === CHILD && i.names.some(([n]) => STARTERS.includes(n) || n === "*"))).toEqual([]);
  });

  it("times every git process it starts and stops it with SIGKILL", () => {
    const text = code(read(PROCESS));
    // Two starts, each of git by its absolute path (or the place jail with git after it, started()) with the options through timed().
    expect([...text.matchAll(/\b(?:spawnSync|execFileSync|execFile|spawn|exec|execSync|fork)\(/g)].length).toBe(2);
    expect([...text.matchAll(/\b(?:spawnSync|execFileSync)\(program, words, timed\(\{ \.\.\.options, cwd \}, group\)\)/g)].length).toBe(2);
    expect([...text.matchAll(/const \[program, words, cwd\] = started\(args, options\);/g)].length).toBe(2);
    // started(): git itself, or the jail's words then git; the jail is asked of every start (#537 review).
    expect(text).toMatch(/const jail = jailer\?\.\(args, options\.env, options\.cwd\);\n\s*return jail \? \[jail\[0\]!, \[\.\.\.jail\.slice\(1\), gitProgram\(\), \.\.\.args\], "\/"\] : \[gitProgram\(\), args, options\.cwd\];/);
    expect(text).toMatch(/timeout: budgetOf\(options\.timeout\), killSignal: "SIGKILL"/);
    // In its own process group when Orchid has no terminal (POSIX; ownGroup, decided once per start and
    // used for both the start and the stop), and nothing it started outlives a stop: each start answers through settled().
    expect([...text.matchAll(/const group = ownGroup\(\);/g)].length).toBe(2);
    expect(text).toMatch(/killSignal: "SIGKILL", \.\.\.\(group \? \{ detached: true \} : \{\}\)/);
    expect(text).not.toMatch(/detached: (?!true \})/);
    expect(text).toMatch(/return settled\(spawnSync\(program, words, timed\(\{ \.\.\.options, cwd \}, group\)\)[^;]*, startedAt, group\);/);
    expect(text).toMatch(/return execFileSync\(program, words, timed\(\{ \.\.\.options, cwd \}, group\)\);\n\s*\} catch \(err\) \{\n\s*throw settled\([^;]*, startedAt, group\);/);
    // Both ways node stops a git count as a stop, and what the stop left is said in the failure.
    expect(text).toMatch(/const STOPPED = new Set\(\["ETIMEDOUT", "ENOBUFS"\]\);/);
    expect(text).toMatch(/if \(!STOPPED\.has\([^)]*\)\)\) return r;\n\s*const left = stopLeftovers\(r\.pid, startedAt, group\);/);
    expect(text).toMatch(/cause: `git took longer than \$\{inWords\(budget\)\} and was stopped\$\{left\}`/);
    expect(text).toMatch(/cause: `git printed more than Orchid reads \(64 MB\) and was stopped\$\{left\}`/);
    // The mode is the terminal test (/dev/tty opens), and a POSIX git in Orchid's group is never sent a group kill.
    const tree = code(read("src/shell/process-tree.ts"));
    expect(tree).toMatch(/if \(platform === "win32"\) return false;\n\s*return !\(terminalForTests \?\? terminalNow\(\)\);/);
    expect(tree).toMatch(/terminalNow: \(\) => boolean = controllingTerminal\)/);
    expect(tree).toMatch(/tryOpen\("\/dev\/tty"\)/);
    expect(tree).toMatch(/if \(!group\) return SHARED_GROUP;\n\s*try \{\n\s*process\.kill\(-pid, "SIGKILL"\)/);
    // ...and says what it started may still be running, never "gone".
    expect(tree).toMatch(/const SHARED_GROUP: Leftovers = \{ gone: false, note: "what it started may still be running[^"]*" \};/);
    // taskkill walks no tree by parent id (/T): a reused id's children would go too.
    expect(tree).not.toMatch(/"\/T"/);
    // A budget of 0 or none is never passed on: node reads 0 as "wait forever".
    expect(text).toMatch(/timeout > 0 \? timeout : budgets\.git/);
  });

  it("loads no package or binding that could start git behind the import graph's back", () => {
    // A package name (the import graph also reads `from "..."` in prose and templates, which no package name matches).
    const pkg = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\/[a-z0-9-._~]+)*$/;
    const bare = SRC.flatMap((f) => imports(f).filter((i) => !i.from.startsWith("src/") && pkg.test(i.from) && !(i.from in PACKAGES)).map((i) => `${f}: ${i.from}`));
    expect(bare).toEqual([]);
    const hidden = SRC.flatMap((f) =>
      code(read(f))
        .split("\n")
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => /\bprocess\.(?:binding|_linkedBinding|dlopen)\b|\bModule\._load\b|\.prototype\.require\b|(?<![\w$.])require\s*\(/.test(l))
        .map(({ l, i }) => `${f}:${i + 1}: ${l.trim()}`),
    );
    expect(hidden).toEqual([]);
  });

  it("runs git through a Shell only by shellGit, the checked form", () => {
    const found = SRC.flatMap((f) =>
      shellRuns(read(f))
        .filter((r) => (/^["'`]git(?:\.exe)?["'`]$/.test(r.program) || !/^["'`]/.test(r.program)) && !(r.program in (SHELL_PROGRAMS[f] ?? {})))
        .map((r) => `${f}:${r.line}: ${r.program}`),
    );
    expect(found).toEqual([]);
    // The one literal git through a Shell is in shellGit itself.
    const literal = SRC.flatMap((f) => shellRuns(read(f)).filter((r) => /^["'`]git/.test(r.program)).map(() => f));
    expect(literal).toEqual(["src/update/update.ts"]);
    expect(read("src/update/update.ts")).toMatch(/export function shellGit\([^)]*\): ShellGit \{\n\s*const r = shell\.run\("git", args, cwd, o\.env\);/);
    // A listed variable still appears.
    const stale = Object.entries(SHELL_PROGRAMS).flatMap(([f, vars]) => Object.keys(vars).filter((v) => !shellRuns(read(f)).some((r) => r.program === v)).map((v) => `${f}: ${v}`));
    expect(stale).toEqual([]);
  });

  it("sends every spelling of git through the runner from the real Shell (#382 review)", async () => {
    const { isGitProgram } = await import("../../src/update/update.js");
    for (const g of ["git", "GIT", "git.exe", "Git.EXE", "/usr/bin/git", "C:\\Program Files\\Git\\cmd\\git.exe", "./git"]) expect(isGitProgram(g), g).toBe(true);
    for (const other of ["npm", "gitk", "git-lfs", "/usr/bin/legit", "git.cmd", "github"]) expect(isGitProgram(other), other).toBe(false);
    // The real Shell and its step runner decide by isGitProgram, never by comparing to "git".
    const text = code(read("src/update/update.ts"));
    expect(text.match(/if \(isGitProgram\(cmd\)\)/g)?.length).toBe(2);
    expect(text).not.toMatch(/cmd\s*===?\s*["'`]git["'`]/);
    // Mutation: the old exact comparison is caught.
    expect(text.replace("if (isGitProgram(cmd))", 'if (cmd === "git")')).toMatch(/cmd\s*===?\s*["'`]git["'`]/);
  });

  it("turns no failed checked git result into an empty answer, except where listed with why", () => {
    const found = SRC.filter((f) => !(f in CHECKED_EMPTY_OK)).flatMap((f) => defaultedChecked(read(f)).map((l) => `${f}:${l}`));
    expect(found).toEqual([]);
    expect(Object.keys(CHECKED_EMPTY_OK).filter((f) => !SRC.includes(f) || !defaultedChecked(read(f)).length)).toEqual([]);
  });

  it("knows each way a failed run becomes an empty answer (mutation)", () => {
    const bad = [
      `const out = r.ok ? r.out : [];`,
      `return listed?.ok ? listed.out.split("\\n") : "";`,
      `if (!r.ok) return [];`,
      `if (!r.ok) {\n  return "";\n}`,
      `if (date?.ok === false) return [];`,
      `const tracked = files.ok ? files.out : new Set<string>();`,
    ];
    for (const b of bad) expect(defaultedChecked(b), b).not.toEqual([]);
    for (const good of [`const head = r.ok ? r.out : undefined;`, `if (!r.ok) throw new Error(r.why);`, `return r.ok ? r.out : fail(r.why);`]) expect(defaultedChecked(good), good).toEqual([]);
    // The old release read (#364): a failed describe was "no tag".
    expect(swallowedGitErrors(`const r = gitProcess(["describe"], { cwd });\nif (r.status !== 0) return undefined;\nreturn r.stdout;`)).not.toEqual([]);
    expect(shellRuns(`const r = shell.run("git", ["describe"], root);`)).toEqual([{ line: 1, program: '"git"' }]);
    expect(shellRuns(`const r = o.shell.run(cmd, args, root);`)).toEqual([{ line: 1, program: "cmd" }]);
    // A new process start in the git layer, or an untimed one in process.ts, is caught.
    const untimed = read(PROCESS).replace("spawnSync(program, words, timed({ ...options, cwd }, group))", "spawnSync(program, words, options)");
    expect(untimed).not.toBe(read(PROCESS));
    expect([...code(untimed).matchAll(/\b(?:spawnSync|execFileSync)\(program, words, timed\(\{ \.\.\.options, cwd \}, group\)\)/g)].length).toBe(1);
    // A git always detached (no terminal test), a stop that forgets ENOBUFS, or a group kill of a git in Orchid's own group, is caught.
    const always = code(read(PROCESS).replace("...(group ? { detached: true } : {})", "detached: true"));
    expect(always).not.toMatch(/killSignal: "SIGKILL", \.\.\.\(group \? \{ detached: true \} : \{\}\)/);
    const onlyTimeout = code(read(PROCESS).replace('new Set(["ETIMEDOUT", "ENOBUFS"])', 'new Set(["ETIMEDOUT"])'));
    expect(onlyTimeout).not.toMatch(/const STOPPED = new Set\(\["ETIMEDOUT", "ENOBUFS"\]\);/);
    const tree = read("src/shell/process-tree.ts");
    const anyGroup = code(tree.replace("    if (!group) return SHARED_GROUP;\n", ""));
    expect(anyGroup).not.toBe(code(tree));
    expect(anyGroup).not.toMatch(/if \(!group\) return SHARED_GROUP;\n\s*try \{\n\s*process\.kill\(-pid, "SIGKILL"\)/);
    // A git in Orchid's group reported as "gone" is caught.
    const silent = code(tree.replace("    if (!group) return SHARED_GROUP;\n", "    if (!group) return GONE;\n"));
    expect(silent).not.toBe(code(tree));
    expect(silent).not.toMatch(/if \(!group\) return SHARED_GROUP;/);
    expect(importsOf("src/git/worktrees.ts", `import { spawnSync } from "node:child_process";`).some((i) => i.from === CHILD)).toBe(true);
    expect(importsOf("src/streams/x.ts", `import { gitProcess } from "../git/process.js";`)).toEqual([{ from: PROCESS, names: [["gitProcess", "gitProcess"]], reexport: false }]);
  });
});
