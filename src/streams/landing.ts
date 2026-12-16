import { commandPreview } from "../ledger/redact.js";
import { agentConfig as readConfig, agentConfigValues as readConfigValues, agentGitOut, agentGitWhere, agentGitWords, type AgentGitWhere } from "../git/agent-git.js";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { parseShell, type Command } from "../shell/shell.js";
import { commandName, isOrchid } from "../shell/command-name.js";
import { expandPath, LIMIT, UNKNOWN, walkCommands, type Unsure, type Where } from "../shell/walk.js";
import { parseGitArgs } from "../authority/git-args.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { urlAccepted } from "../git/remote-url.js";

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

/**
 * Where a git call works, read through src/git/agent-git.ts (#240): only its location reaches
 * Orchid's git; its `-c` settings are read as data (agentConfig), never passed to git.
 */
type GitAt = AgentGitWhere;
const gitOut = agentGitOut;

/** git's own subcommands: never aliases, so no config lookup is needed for them. */
const BUILTIN = new Set(
  "add am apply bisect blame branch bundle checkout cherry-pick clean clone commit config describe diff fetch format-patch grep init log ls-files ls-remote merge merge-base mv notes pull push range-diff rebase reflog remote reset restore revert rev-list rev-parse rm shortlog show show-ref stash status submodule switch symbolic-ref tag update-ref worktree".split(" "),
);

/** The positional words, read as git reads the subcommand's options (git-args.ts): a value is not read as a branch. */
const positional = (sub: string, args: string[]) => parseGitArgs(args, sub).plain;

const isBase = (ref: string | undefined, base: string) => ref === base || ref === `refs/heads/${base}`;

/** A refspec's destination, with HEAD and @ read as the current branch. */
function destination(spec: string, head: string | undefined): string | undefined {
  const s = spec.replace(/^\+/, "");
  const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
  return dst === "HEAD" || dst === "@" ? head : dst;
}

/** Ends the answer when the walker gave up, so the hook can say why it refuses. */
export const TOO_DEEP = "(nested too deep for Orchid to check)";
const tooDeep = (command: string) => `${commandPreview(command, 120)} ${TOO_DEEP}`;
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

/**
 * A remote URL as FETCH_HEAD and remote config can both be compared (#73). git writes FETCH_HEAD's
 * URL without `user@`, a trailing `/` or `.git`. The two network forms, `scheme://[user@]host[:port]/path`
 * and scp-style `[user@]host:path` (no `/` before the colon), become host, port and path, so
 * `git@github.com:o/r.git`, `ssh://git@github.com/o/r` and `https://github.com/o/r` match; plain
 * http and git:// stay apart from them. Anything else is a local path, compared as written, so a
 * relative path like `github.com/o/r` never equals a network URL.
 */
function remoteKey(url: string): string {
  const u = url.replace(/\/+$/, "").replace(/\.git$/, "");
  const key = (scheme: string, host: string, port: string | undefined, rest: string) => {
    const kind = scheme === "http" || scheme === "git" ? scheme : "secure";
    return `${kind}://${host.toLowerCase()}${port ? `:${port}` : ""}/${rest.replace(/^\/+/, "")}`;
  };
  const net = /^([a-z][a-z0-9+.-]*):\/\/(?:[^/@]*@)?([^/:@]+)(?::(\d*))?(\/.*)?$/i.exec(u);
  if (net && net[1]!.toLowerCase() !== "file") return key(net[1]!.toLowerCase(), net[2]!, net[3] || undefined, net[4] ?? "");
  if (u.includes("://")) return u;
  const scp = /^(?:[^/@:]*@)?([^/:@]{2,}):(.*)$/.exec(u);
  if (scp) return key("ssh", scp[1]!, undefined, scp[2]!);
  return u;
}

/** A git setting the landing check needs but can't read: the command is refused with why (#322 review). */
class ConfigUnreadable extends Error {}

/** The setting `key` as the command's git reads it, undefined when not set; throws ConfigUnreadable when the read fails. */
function agentConfig(g: GitAt, key: string): string | undefined {
  const r = readConfig(g, key);
  if (!r.ok) throw new ConfigUnreadable(r.why);
  return r.out;
}

/** Every value of `key` as the command's git reads them; throws ConfigUnreadable when the read fails. */
function agentConfigValues(g: GitAt, key: string): string[] {
  const r = readConfigValues(g, key);
  if (!r.ok) throw new ConfigUnreadable(r.why);
  return r.out;
}

/** FETCH_HEAD holds only main's branch from the remote, so merging it brings main up to date. */
function fetchHeadIsUpstream(g: GitAt, base: string, remote: string): boolean {
  const file = gitOut(g, ["rev-parse", "--git-path", "FETCH_HEAD"]);
  const url = agentConfig(g, `remote.${remote}.url`);
  if (!file || !url || !urlAccepted(url) || g.dir === undefined) return false;
  let text: string;
  try {
    text = readRegularFile(path.resolve(g.dir, file), PROJECT_FILE_MAX);
  } catch {
    return false;
  }
  const forMerge = text.split(GIT_OUTPUT).filter((l) => l.trim() && !l.includes("\tnot-for-merge\t"));
  return (
    forMerge.length > 0 &&
    forMerge.every((l) => {
      const m = /\tbranch '(.+)' of (.+)$/s.exec(l);
      return !!m && m[1] === base && remoteKey(m[2]!) === remoteKey(url);
    })
  );
}

/** Whether one git call (the words after `git`) would land work on `base`; a string is the reason when it can't tell. */
function gitLanding(words: string[], where: Where, base: string, remote: string, depth: number, walk: Walk, dynamic: boolean[] = []): boolean | string {
  try {
    return gitLandingRead(words, where, base, remote, depth, walk, dynamic);
  } catch (err) {
    // A setting git can't read is never "not set": the command can't be judged, so it is refused.
    if (err instanceof ConfigUnreadable) return `git ${commandPreview(words.join(" "), 120)} (${err.message})`;
    throw err;
  }
}

function gitLandingRead(words: string[], where: Where, base: string, remote: string, depth: number, walk: Walk, dynamic: boolean[]): boolean | string {
  if (depth >= LIMIT) return tooDeep(`git ${words.join(" ")}`);
  const gitEnv = Object.fromEntries(Object.entries(where.env).filter(([k]) => /^GIT_/i.test(k)));
  // Git's own options, read as git reads them (git-args.ts): one that takes a value takes the next
  // word (`--attr-source HEAD`), and git applies every -C before it reads a relative --git-dir or
  // --work-tree, from the last directory (#164 review).
  const head = parseGitArgs(words);
  const end = head.end;
  const resolvePath = (from: string | undefined, p: string) => {
    const r = expandPath(from ?? UNKNOWN, p);
    return r === UNKNOWN ? undefined : r;
  };
  const g: GitAt = agentGitWhere(where.dir === UNKNOWN ? undefined : where.dir, head.options, gitEnv, resolvePath);
  // A value only known when it runs (`-c "$kv"`, a variable's) could name anything.
  if (dynamic.slice(0, end).some(Boolean) || Object.values(gitEnv).some((v) => expandPath(where.dir, v) === UNKNOWN)) g.unknown = true;
  const aliases = new Map<string, string>();
  for (const [k, v] of g.config) if (k.startsWith("alias.")) aliases.set(k.slice("alias.".length), v);
  const sub = words[end];
  if (!sub) return false;
  const resolved = g.dir !== undefined && !g.unknown;
  // Only the project's own repository and its worktrees are checked; a scratch repo is not.
  // A repository git can't name is judged as the project's own (#322 review): never "another repository".
  if (walk.repo && resolved) {
    const common = commonDir(g);
    if (common !== undefined && common !== walk.repo) return false;
  }
  const args = words.slice(end + 1);
  const argsDynamic = dynamic.slice(end + 1);
  const unknownValue = `git ${words.join(" ")} ${UNKNOWN_VALUE}`;
  if (dynamic[end]) return unknownValue;
  const alias = aliases.get(sub) ?? (BUILTIN.has(sub) ? undefined : agentConfig(g, `alias.${sub}`));
  if (alias !== undefined) {
    // Re-read as shell, an argument that held an expansion still does (its text keeps the $ or the braces).
    if (alias.startsWith("!")) return landing(`${alias.slice(1)} ${args.join(" ")}`, g.dir ?? where.dir, base, remote, depth + 1, walk) ?? false;
    const parsed = parseShell(alias);
    const aliasWords = parsed.ok ? (parsed.script.list.pipelines[0]?.items[0] as Command | undefined)?.words : undefined;
    if (!aliasWords) return tooDeep(`git ${words.join(" ")}`);
    // Where and what this call set stand in front of the alias's words, as git reads them; an
    // unknown place stays unknown.
    const prefix = agentGitWords(g);
    return gitLanding(
      [...prefix, ...aliasWords.map((w) => w.text), ...args],
      { ...where, dir: g.dir ?? where.dir, env: {} },
      base,
      remote,
      depth + 1,
      walk,
      [...prefix.map(() => g.unknown), ...aliasWords.map((w) => w.expands || w.braces), ...argsDynamic],
    );
  }
  // A ref only known when it runs could be main: fail closed (`git push origin HEAD:$B`, `xargs git push`).
  if (argsDynamic.some(Boolean) && (LANDING.has(sub) || (MOVING[sub] ?? []).some((f) => args.includes(f)))) return unknownValue;
  if (sub === "update-ref" && args.includes("--stdin")) return unknownValue;
  const verdict = decide(g, sub, args, base, remote, walk);
  return verdict && !resolved ? `git ${words.join(" ")} ${UNRESOLVED}` : verdict;
}

/** The rules for one git subcommand, once the directory, options and aliases are read. */
function decide(g: GitAt, sub: string, args: string[], base: string, remote: string, walk: Walk): boolean {
  const plain = positional(sub, args);
  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  // Where the walker can't tell, it assumes main is checked out; so does a HEAD git can't read
  // (#322): a failed read is never "not on main". By the full name, which a tag or a remote
  // branch named like it can't make ambiguous; a detached HEAD reads as "HEAD".
  const current = () => (g.dir === undefined || g.unknown ? base : (gitOut(g, ["rev-parse", "--symbolic-full-name", "HEAD"])?.replace(/^refs\/heads\//, "") ?? base));
  // FETCH_HEAD counts as main's upstream only after a fetch of exactly that branch.
  const fetchHead = () => (walk.fetched ? walk.fetched === "upstream" : fetchHeadIsUpstream(g, base, remote));
  const upstreamish = (a: string | undefined) =>
    a === `${remote}/${base}` || a === `refs/remotes/${remote}/${base}` || a === "@{u}" || a === "@{upstream}" || (a === "FETCH_HEAD" && fetchHead());
  switch (sub) {
    case "merge":
    case "cherry-pick":
    case "rebase":
      if (has("--abort", "--quit")) return false;
      if (sub === "rebase" && isBase(plain[1], base)) return true;
      return plain.length > 0 && !plain.every(upstreamish) && current() === base;
    case "pull": {
      // Pulling main's own upstream only brings main up to date; another source merges work in.
      const own = plain.length === 0 || (plain[0] === remote && (plain.length === 1 || (plain.length === 2 && isBase(plain[1], base))));
      return !own && current() === base;
    }
    case "reset": {
      const target = plain[0];
      if (!has("--hard", "--soft", "--mixed", "--keep", "--merge") || !target || target === "HEAD" || target === "@" || upstreamish(target)) return false;
      if (current() !== base) return false;
      // Moving main back to one of its own commits lands nothing.
      return gitOut(g, ["merge-base", "--is-ancestor", target, "HEAD"]) === undefined;
    }
    case "branch": {
      // `branch -f main origin/main` only syncs main.
      if (has("-f", "--force")) return isBase(plain[0], base) && !upstreamish(plain[1]);
      if (has("-M", "-C")) return isBase(plain.length >= 2 ? plain[1] : plain[0], base);
      return false;
    }
    case "checkout":
    case "switch": {
      const k = args.findIndex((a) => ["-B", "-C", "--force-create"].includes(a));
      return k >= 0 && isBase(args[k + 1], base) && !upstreamish(args[k + 2]);
    }
    case "update-ref":
      return isBase(plain[0], base);
    case "fetch":
      walk.fetched = plain.length === 2 && plain[0] === remote && isBase(plain[1], base) ? "upstream" : "other";
      return plain.slice(1).some((s) => {
        const spec = s.replace(/^\+/, "");
        const colon = spec.indexOf(":");
        return colon >= 0 && isBase(spec.slice(colon + 1), base) && !isBase(spec.slice(0, colon), base);
      });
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
  const to = plain[0] ?? (head ? agentConfig(g, `branch.${head}.pushRemote`) || agentConfig(g, "remote.pushDefault") || agentConfig(g, `branch.${head}.remote`) : undefined) ?? remote;
  const configured = agentConfigValues(g, `remote.${to}.push`).filter(Boolean);
  if (configured.length) return configured.some((s) => s.replace(/^\+/, "") === ":" || isBase(destination(s, head), base));
  const mode = agentConfig(g, "push.default") || "simple";
  if (mode === "matching") return true;
  if ((mode === "upstream" || mode === "tracking") && head) return isBase(agentConfig(g, `branch.${head}.merge`), base);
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
  const repo = opts.repo ? commonDir(agentGitWhere(opts.repo, [], {})) : undefined;
  return landing(command, cwd, base, remote, 0, { repo });
}

/** The text with quotes and backslashes taken out, for a last look at shell the reader could not parse. */
const flat = (command: string) => command.replace(/[\\'"]/g, "");

function landing(command: string, cwd: string, base: string, remote: string, depth: number, walk: Walk): string | undefined {
  const unsure = (why: Unsure): string | undefined => {
    if (why === "deep") return tooDeep(command);
    if (why === "unknown") return `${commandPreview(command, 120)} ${UNKNOWN_VALUE}`;
    // Shell the reader cannot parse (case, an unclosed quote) is refused only where git may be in it.
    return /git/.test(flat(command)) ? `${commandPreview(command, 120)} ${UNREADABLE}` : undefined;
  };
  return walkCommands<string | undefined>(
    command,
    cwd,
    (words, at, d, dynamic) => {
      // A command whose name is only known when it runs could be git.
      if (dynamic[0]) return words.slice(1).some((x) => LANDING.has(x) || x in MOVING) ? `${words.join(" ")} ${UNKNOWN_VALUE}` : undefined;
      if (commandName(words[0]!) !== "git") return undefined;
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
      return k > 0 && words.slice(0, k).some(isOrchid) ? true : undefined;
    },
    (why) => why === "deep" || /stream/.test(flat(command)),
  );
}
