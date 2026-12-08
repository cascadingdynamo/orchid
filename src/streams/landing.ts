import { baseSourceProblem, upstreamKey } from "../authority/base-source.js";
import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseShell, type Command } from "../shell/shell.js";
import { expandPath, LIMIT, ORCHID, UNKNOWN, walkCommands, type Unsure, type Where } from "../shell/walk.js";

/**
 * Reads a shell command for git calls that would land work on main without a PR: merging,
 * pulling another branch, rebasing, cherry-picking or resetting main onto other work, moving
 * main's ref (`branch -f main`, `update-ref`, `checkout -B`, `fetch x:main`), and pushes that
 * update main. The pre-tool-use hook refuses them where streams land through `orchid stream pr`.
 *
 * It is a guardrail against landing on main by habit or mistake, not a sandbox (owner,
 * 2026-12-05, ADR #72). The shared shell reader (src/shell) reads quotes, substitutions, `cd`,
 * subshells and wrappers; this file adds `git -C`, `--git-dir`, aliases and push config. Where it
 * cannot be sure (nesting too deep, shell it cannot read, a directory or a ref whose value is only
 * known when it runs) it refuses rather than lets the command through. Branch protection on the
 * forge is the hard boundary.
 */

interface GitAt {
  dir: string;
  options: string[];
  env: Record<string, string>;
  /** --git-dir or --work-tree pointed somewhere the walker can't know. */
  unknown: boolean;
}

function gitOut(g: GitAt, args: string[]): string | undefined {
  if (g.dir === UNKNOWN || g.unknown) return undefined;
  try {
    return execGit(["-C", g.dir, ...g.options, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...g.env } }).trim();
  } catch {
    return undefined;
  }
}

/** git's own subcommands: never aliases, so no config lookup is needed for them. */
const BUILTIN = new Set(
  "add am apply bisect blame branch bundle checkout cherry-pick clean clone commit config describe diff fetch format-patch grep init log ls-files ls-remote merge merge-base mv notes pull push range-diff rebase reflog remote reset restore revert rev-list rev-parse rm shortlog show show-ref stash status submodule switch symbolic-ref tag update-ref worktree".split(" "),
);

/** Flags that take the next word as their value, per subcommand, so the value isn't read as a branch. */
const VALUE_FLAGS: Record<string, string[]> = {
  merge: ["-m", "-F", "-s", "-X", "--strategy", "--strategy-option", "--file", "--into-name", "--message"],
  rebase: ["--onto", "-X", "-s", "-x", "--exec", "--strategy", "--strategy-option", "--empty"],
  "cherry-pick": ["-m", "-X", "-s", "--mainline", "--strategy", "--strategy-option"],
  pull: ["-s", "-X", "--strategy", "--strategy-option", "--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--upload-pack", "-j", "--jobs"],
  branch: ["-u", "--set-upstream-to"],
  push: ["--repo", "-o", "--push-option", "--receive-pack", "--exec"],
  fetch: ["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--upload-pack", "--refmap"],
  "update-ref": ["-m"],
  checkout: ["-b", "--orphan"],
  switch: ["-c", "--orphan"],
};

/** The positional words: flags dropped, with the values of the flags that take one. */
function positional(sub: string, args: string[]): string[] {
  const takes = new Set(VALUE_FLAGS[sub] ?? []);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (takes.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

const isBase = (ref: string | undefined, base: string) => ref === base || ref === `refs/heads/${base}`;

/** A refspec's destination, with HEAD and @ read as the current branch. */
function destination(spec: string, head: string | undefined): string | undefined {
  const s = spec.replace(/^\+/, "");
  const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
  return dst === "HEAD" || dst === "@" ? head : dst;
}

/** Ends the answer when the walker gave up, so the hook can say why it refuses. */
export const TOO_DEEP = "(nested too deep for Orchid to check)";
const tooDeep = (command: string) => `${command.slice(0, 120)} ${TOO_DEEP}`;
/** Ends the answer when the git call runs in a directory the walker could not resolve. */
export const UNRESOLVED = "(in a directory Orchid could not resolve)";
/** Ends the answer when a ref, a branch or the git subcommand is only known when it runs ($VAR, $( ), {a,b}, xargs). */
export const UNKNOWN_VALUE = "(with a value Orchid could not resolve)";
/** Ends the answer when the command is shell Orchid cannot read. */
export const UNREADABLE = "(written in a way Orchid cannot read)";

/** Subcommands that can land work whatever their flags, so an unknown argument makes them unknown. */
const LANDING = new Set(["merge", "pull", "rebase", "cherry-pick", "reset", "update-ref", "fetch", "push", "am"]);
/** Flags that make these subcommands move a branch; without one an unknown argument is harmless. */
const MOVING: Record<string, string[]> = { branch: ["-f", "--force", "-M", "-C"], checkout: ["-B", "-C", "--force-create"], switch: ["-C", "--force-create"] };

/** What one walk carries from git call to git call. */
interface Walk {
  /** The project's git common dir: git calls in any other repository are not checked. */
  repo?: string;
  /** What the last `git fetch` in this command fetched: main's upstream branch, or anything else. */
  fetched?: "upstream" | "other";
}

function commonDir(g: GitAt): string | undefined {
  const out = gitOut(g, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return out ? path.resolve(out) : undefined;
}

/** FETCH_HEAD holds only main's branch from the remote, so merging it brings main up to date. */
function fetchHeadIsUpstream(g: GitAt, base: string, remote: string): boolean {
  const file = gitOut(g, ["rev-parse", "--git-path", "FETCH_HEAD"]);
  const url = gitOut(g, ["config", "--get", `remote.${remote}.url`]);
  if (!file || !url) return false;
  let text: string;
  try {
    text = readFileSync(path.resolve(g.dir, file), "utf8");
  } catch {
    return false;
  }
  // git writes the URL shortened (no trailing / or .git), so compare both that way.
  const norm = (u: string) => u.replace(/\/+$/, "").replace(/\.git$/, "");
  const forMerge = text.split("\n").filter((l) => l.trim() && !l.includes("\tnot-for-merge\t"));
  return (
    forMerge.length > 0 &&
    forMerge.every((l) => {
      const m = /\tbranch '(.+)' of (.+)$/.exec(l);
      return !!m && m[1] === base && norm(m[2]!) === norm(url);
    })
  );
}

/** Whether one git call (the words after `git`) would land work on `base`; a string is the reason when it can't tell. */
function gitLanding(words: string[], where: Where, base: string, remote: string, depth: number, walk: Walk, dynamic: boolean[] = []): boolean | string {
  if (depth >= LIMIT) return tooDeep(`git ${words.join(" ")}`);
  const g: GitAt = { dir: where.dir, options: [], env: Object.fromEntries(Object.entries(where.env).filter(([k]) => k.startsWith("GIT_"))), unknown: false };
  // Config passed through the environment could change main's upstream or a remote for this call.
  if (Object.keys(g.env).some((k) => k.startsWith("GIT_CONFIG"))) return true;
  if (Object.values(g.env).some((v) => expandPath(g.dir, v) === UNKNOWN)) g.unknown = true;
  const aliases = new Map<string, string>();
  let i = 0;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    const a = words[i]!;
    const eq = a.indexOf("=");
    const [flag, inline] = eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
    if (flag === "-C") g.dir = expandPath(g.dir, words[++i] ?? "");
    else if (flag === "-c" || flag === "--config-env") {
      if (dynamic[i + 1] && inline === undefined) g.unknown = true;
      const kv = inline ?? words[++i] ?? "";
      // Main's upstream or a remote, changed for this one call (#89).
      if (upstreamKey(kv.split("=")[0]!, base) || (dynamic[i] && /[$`{]/.test(kv.split("=")[0]!))) return true;
      if (flag === "--config-env") {
        g.options.push(a.includes("=") ? a : `${flag}=${kv}`);
        continue;
      }
      const m = /^alias\.([^=]+)=(.*)$/s.exec(kv);
      if (m) aliases.set(m[1]!, m[2]!);
      g.options.push("-c", kv);
    } else if (flag === "--git-dir" || flag === "--work-tree") {
      const p = expandPath(g.dir, inline ?? words[++i] ?? "");
      if (p === UNKNOWN) g.unknown = true;
      else g.options.push(`${flag}=${p}`);
    } else if (flag === "--namespace") i += inline === undefined ? 1 : 0;
    else g.options.push(a);
  }
  const sub = words[i];
  if (!sub) return false;
  const resolved = g.dir !== UNKNOWN && !g.unknown;
  // Only the project's own repository and its worktrees are checked; a scratch repo is not.
  if (walk.repo && resolved && commonDir(g) !== walk.repo) return false;
  const args = words.slice(i + 1);
  const argsDynamic = dynamic.slice(i + 1);
  const unknownValue = `git ${words.join(" ")} ${UNKNOWN_VALUE}`;
  if (dynamic[i]) return unknownValue;
  const alias = aliases.get(sub) ?? (BUILTIN.has(sub) ? undefined : gitOut(g, ["config", "--get", `alias.${sub}`]));
  if (alias !== undefined) {
    // Re-read as shell, an argument that held an expansion still does (its text keeps the $ or the braces).
    if (alias.startsWith("!")) return landing(`${alias.slice(1)} ${args.join(" ")}`, g.dir === UNKNOWN ? where.dir : g.dir, base, remote, depth + 1, walk) ?? false;
    const parsed = parseShell(alias);
    const aliasWords = parsed.ok ? (parsed.script.list.pipelines[0]?.items[0] as Command | undefined)?.words : undefined;
    if (!aliasWords) return tooDeep(`git ${words.join(" ")}`);
    return gitLanding(
      [...g.options, ...aliasWords.map((w) => w.text), ...args],
      { ...where, dir: g.dir },
      base,
      remote,
      depth + 1,
      walk,
      [...g.options.map(() => false), ...aliasWords.map((w) => w.expands || w.braces), ...argsDynamic],
    );
  }
  // A ref only known when it runs could be main: fail closed (`git push origin HEAD:$B`, `xargs git push`).
  if (argsDynamic.some(Boolean) && (LANDING.has(sub) || (MOVING[sub] ?? []).some((f) => args.includes(f)))) return unknownValue;
  if (sub === "update-ref" && args.includes("--stdin")) return unknownValue;
  const current = () => (g.dir === UNKNOWN || g.unknown ? base : gitOut(g, ["symbolic-ref", "--short", "-q", "HEAD"]));
  const verdict = decide(g, sub, args, base, remote, walk) || baseSourceProblem(sub, { args, dynamic: argsDynamic }, { base, remote }, current) !== undefined;
  return verdict && !resolved ? `git ${words.join(" ")} ${UNRESOLVED}` : verdict;
}

/** The rules for one git subcommand, once the directory, options and aliases are read. */
function decide(g: GitAt, sub: string, args: string[], base: string, remote: string, walk: Walk): boolean {
  const plain = positional(sub, args);
  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  // Where the walker can't tell, it assumes main is checked out.
  const current = () => (g.dir === UNKNOWN || g.unknown ? base : gitOut(g, ["symbolic-ref", "--short", "-q", "HEAD"]));
  // FETCH_HEAD counts as main's upstream only after a fetch of exactly that branch.
  const fetchHead = () => (walk.fetched ? walk.fetched === "upstream" : fetchHeadIsUpstream(g, base, remote));
  // main's upstream as configured: what a bare pull or @{u} follows. Unset, they fail and land nothing.
  const upstreamIsBase = () => {
    const merge = gitOut(g, ["config", "--get", `branch.${base}.merge`]);
    const from = gitOut(g, ["config", "--get", `branch.${base}.remote`]);
    return merge === undefined || ((merge === `refs/heads/${base}` || merge === base) && (from ?? remote) === remote);
  };
  // `origin/main` is main's tracking ref only when no branch or tag of that name stands in front of it.
  const tracking = () => {
    const full = gitOut(g, ["rev-parse", "--symbolic-full-name", `${remote}/${base}`]);
    // Empty output: ambiguous, so another ref of that name exists. A failure: it names nothing.
    return full === undefined || full === `refs/remotes/${remote}/${base}`;
  };
  const upstreamish = (a: string | undefined) =>
    (a === `${remote}/${base}` && tracking()) || a === `refs/remotes/${remote}/${base}` || ((a === "@{u}" || a === "@{upstream}") && upstreamIsBase()) || (a === "FETCH_HEAD" && fetchHead());
  switch (sub) {
    case "merge":
    case "cherry-pick":
    case "rebase":
      if (has("--abort", "--quit")) return false;
      if (sub === "rebase" && isBase(plain[1], base)) return true;
      return plain.length > 0 && !plain.every(upstreamish) && current() === base;
    case "pull": {
      // Pulling main's own upstream only brings main up to date; another source merges work in.
      // A bare pull follows main's upstream config, so it is main's own only while that points at the base (#89).
      const own = ((plain.length === 0 || (plain.length === 1 && plain[0] === remote)) && upstreamIsBase()) || (plain.length === 2 && plain[0] === remote && isBase(plain[1], base));
      return !own && current() === base;
    }
    case "reset": {
      const target = plain[0];
      if (!has("--hard", "--soft", "--mixed", "--keep", "--merge") || !target || target === "HEAD" || target === "@" || upstreamish(target)) return false;
      if (current() !== base) return false;
      // Moving main back to one of its own commits lands nothing.
      return gitOut(g, ["merge-base", "--is-ancestor", target, "HEAD"]) === undefined;
    }
    // Moving main or its tracking ref (branch -f, checkout -B, update-ref, fetch x:main) is the
    // shared rule in src/authority/base-source.ts, asked after this.
    case "fetch":
      walk.fetched = plain.length === 2 && plain[0] === remote && isBase(plain[1], base) ? "upstream" : "other";
      return false;
    case "push":
      return pushLands(g, plain, has, current, base, remote);
    default:
      return false;
  }
}

/** A push lands on main when a refspec, the remote's push config or push.default sends it there. */
function pushLands(g: GitAt, plain: string[], has: (...f: string[]) => boolean, current: () => string | undefined, base: string, remote: string): boolean {
  if (has("--all", "--mirror")) return true;
  const head = current();
  const specs = plain.slice(1);
  if (specs.length) return specs.some((s) => isBase(destination(s, head), base));
  if (has("--tags")) return false;
  if (head === base) return true;
  const to = plain[0] ?? (head ? gitOut(g, ["config", "--get", `branch.${head}.pushRemote`]) || gitOut(g, ["config", "--get", "remote.pushDefault"]) || gitOut(g, ["config", "--get", `branch.${head}.remote`]) : undefined) ?? remote;
  const configured = (gitOut(g, ["config", "--get-all", `remote.${to}.push`]) ?? "").split("\n").filter(Boolean);
  if (configured.length) return configured.some((s) => s.replace(/^\+/, "") === ":" || isBase(destination(s, head), base));
  const mode = gitOut(g, ["config", "--get", "push.default"]) || "simple";
  if (mode === "matching") return true;
  if ((mode === "upstream" || mode === "tracking") && head) return isBase(gitOut(g, ["config", "--get", `branch.${head}.merge`]), base);
  return false;
}

/**
 * The first command in `command` that would land work on `base` without a PR, or undefined.
 * `cwd` is where the command starts. Bringing main up to date from its upstream
 * (`git pull --ff-only`, `git merge --ff-only origin/main`, `git reset --hard origin/main`) is
 * not landing. Nesting too deep to read is refused. With `repo` (the project's main checkout),
 * git calls in other repositories are not checked.
 */
export function landsOnBase(command: string, cwd: string, base: string, remote: string, opts: { repo?: string } = {}): string | undefined {
  const repo = opts.repo ? commonDir({ dir: opts.repo, options: [], env: {}, unknown: false }) : undefined;
  return landing(command, cwd, base, remote, 0, { repo });
}

/** The text with quotes and backslashes taken out, for a last look at shell the reader could not parse. */
const flat = (command: string) => command.replace(/[\\'"]/g, "");

function landing(command: string, cwd: string, base: string, remote: string, depth: number, walk: Walk): string | undefined {
  const unsure = (why: Unsure): string | undefined => {
    if (why === "deep") return tooDeep(command);
    if (why === "unknown") return `${command.slice(0, 120)} ${UNKNOWN_VALUE}`;
    // Shell the reader cannot parse (case, an unclosed quote) is refused only where git may be in it.
    return /git/.test(flat(command)) ? `${command.slice(0, 120)} ${UNREADABLE}` : undefined;
  };
  return walkCommands<string | undefined>(
    command,
    cwd,
    (words, at, d, dynamic) => {
      // A command whose name is only known when it runs could be git.
      if (dynamic[0]) return words.slice(1).some((x) => LANDING.has(x) || x in MOVING) ? `${words.join(" ")} ${UNKNOWN_VALUE}` : undefined;
      if (path.basename(words[0]!) !== "git") return undefined;
      const r = gitLanding(words.slice(1), at, base, remote, d, walk, dynamic.slice(1));
      return r === true ? words.join(" ") : r || undefined;
    },
    unsure,
    depth,
  );
}

/** True when `command` runs `orchid stream merge`, directly or through a wrapper; true when it cannot tell. */
export function runsStreamMerge(command: string, cwd: string): boolean {
  return !!walkCommands(
    command,
    cwd,
    (words) => {
      const k = words.findIndex((x, i) => x === "stream" && words[i + 1] === "merge");
      return k > 0 && words.slice(0, k).some((x) => ORCHID.test(x)) ? true : undefined;
    },
    (why) => why === "deep" || /stream/.test(flat(command)),
  );
}
