import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseShell, type Command } from "../shell/shell.js";
import { expandPath, LIMIT, ORCHID, UNKNOWN, walkCommands, type Unsure, type Where } from "../shell/walk.js";
import { globalTakesNext, parseGitArgs } from "../authority/git-args.js";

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
  const forMerge = text.split("\n").filter((l) => l.trim() && !l.includes("\tnot-for-merge\t"));
  return (
    forMerge.length > 0 &&
    forMerge.every((l) => {
      const m = /\tbranch '(.+)' of (.+)$/.exec(l);
      return !!m && m[1] === base && remoteKey(m[2]!) === remoteKey(url);
    })
  );
}

/** Whether one git call (the words after `git`) would land work on `base`; a string is the reason when it can't tell. */
function gitLanding(words: string[], where: Where, base: string, remote: string, depth: number, walk: Walk, dynamic: boolean[] = []): boolean | string {
  if (depth >= LIMIT) return tooDeep(`git ${words.join(" ")}`);
  const g: GitAt = { dir: where.dir, options: [], env: Object.fromEntries(Object.entries(where.env).filter(([k]) => k.startsWith("GIT_"))), unknown: false };
  if (Object.values(g.env).some((v) => expandPath(g.dir, v) === UNKNOWN)) g.unknown = true;
  const aliases = new Map<string, string>();
  // Git's own options, read as git reads them (git-args.ts): one that takes a value takes the next
  // word (`--attr-source HEAD`), and git applies every -C before it reads a relative --git-dir or
  // --work-tree, from the last directory (#164 review).
  const end = parseGitArgs(words).end;
  const places: [string, string][] = [];
  let i = 0;
  for (; i < end; i++) {
    const a = words[i]!;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const [flag, inline] = eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
    const value = inline ?? (globalTakesNext(flag) ? words[++i] : undefined);
    if (flag === "-C") g.dir = expandPath(g.dir, value ?? "");
    else if (flag === "-c") {
      if (dynamic[i]) g.unknown = true;
      const kv = value ?? "";
      const m = /^alias\.([^=]+)=(.*)$/s.exec(kv);
      if (m) aliases.set(m[1]!, m[2]!);
      g.options.push("-c", kv);
    } else if (flag === "--git-dir" || flag === "--work-tree") places.push([flag, value ?? ""]);
    else if (flag === "--namespace") continue;
    else g.options.push(...(inline !== undefined || value === undefined ? [a] : [a, value]));
  }
  for (const [flag, value] of places) {
    const p = expandPath(g.dir, value);
    if (p === UNKNOWN) g.unknown = true;
    else g.options.push(`${flag}=${p}`);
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
  const verdict = decide(g, sub, args, base, remote, walk);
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
