import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { normalizeCommand } from "../authority/approval.js";
import { commandName, isOwnOrchid } from "../shell/command-name.js";
import { assignedVariables, UNKNOWN, walkCommands, expandPath } from "../shell/walk.js";
import { mayExpand, mayStartWith } from "../shell/glob.js";
import { readOnlyProblem } from "./readonly.js";
import { tryReal } from "../authority/real-path.js";
import { execOption, gitSubcommand, isWatched, parseGitArgs } from "../authority/git-args.js";
import { GIT_LINE } from "../text/lines.js";

/**
 * Restricted mode: agents run without the OS sandbox (native Windows, or the owner set
 * agentSandbox.required to false), so Orchid's checks are all there is, and more needs the
 * owner's yes. Three tiers, decided here and nowhere else:
 *
 * - without asking: commands whose every part is read-only (readonly.ts) or Orchid itself, and the
 *   exact commands the owner listed in agentSandbox.restricted.allow (whitespace aside; no globs);
 * - never, even with a yes: writes outside the agent's place (the credential reads and the
 *   authority refusals are refused in every mode, before this);
 * - everything else asks the owner, one question per invocation (src/authority/approval.ts).
 */

export type RestrictedTier = { tier: "auto" } | { tier: "never"; problem: string } | { tier: "ask"; what: string; risk: string; recommend: "Allow" | "Deny"; why: string };

export interface RestrictedScope {
  /** The agent's worktree, or the main checkout for the orchestrator. */
  place: string;
  cwd: string;
  allow: string[];
  hookCommand: string;
  tmp?: string;
}

/**
 * Commands that execute project code: package scripts, test/build/lint runners, make and the like,
 * interpreters given a file, and any program named by a path. Without the OS sandbox each runs, as
 * the owner, code the agent may have just written (a test file, a script, node_modules/.bin), so
 * none of them is ever allowed ahead of time: each run asks, and agentSandbox.restricted.allow may
 * not name one.
 */
const RUNNERS = /^(npm|pnpm|yarn|bun|npx|pnpx|bunx|corepack|make|gmake|just|cargo|go|rustc|gcc|cc|clang|g\+\+|javac|java|dotnet|pytest|py\.test|tox|nox|hatch|poetry|pipenv|uv|uvx|gradle|gradlew|mvn|mvnw|ant|rake|bundle|rails|rspec|composer|phpunit|deno|turbo|nx|lerna|vitest|jest|mocha|ava|tap|playwright|cypress|eslint|prettier|biome|tsc|tsx|ts-node|esbuild|vite|webpack|rollup|parcel|babel|ruff|mypy|pyright|flake8|pylint|black|isort|cmake|ninja|meson|bazel|bazelisk|scons|node|nodejs|python|python2|python3|ruby|perl|php|lua|Rscript|julia|bash|sh|zsh|dash|fish|ksh|pwsh|powershell|xargs|env|nohup|watch|time|timeout|nice|strace|ltrace)$/;

/**
 * A program named by a path, not found on PATH: `/` or `\` in it, or a drive (`C:\x`, `C:x`).
 * commandName() folds such a word to its basename, so `sub\cat.exe` or `C:\x\git.exe` would
 * otherwise read as the cat or git on PATH (#180).
 */
const namesPath = (prog: string) => /[\\/]|^[A-Za-z]:/.test(prog);

/** Whether the command's program executes project code (see RUNNERS); `words` are one simple command. */
export function runsProjectCode(words: string[], sources?: readonly (string | undefined)[]): boolean {
  const prog = words[0] ?? "";
  if (namesPath(prog)) return true;
  const name = commandName(prog).replace(/\.ps1$/, "");
  if (/^python[0-9.]*$/.test(name)) return true;
  // find runs a program only through the primaries its read-only check refuses (-exec, -execdir,
  // -ok, -okdir): a find that check passes runs nothing (#226 round 6); any other find is a runner.
  if (name === "find") return readOnlyProblem(["find", ...words.slice(1)], sources) !== undefined;
  return RUNNERS.test(name);
}

/** Why an agentSandbox.restricted.allow entry may not be listed, or undefined. */
export function allowEntryProblem(entry: string): string | undefined {
  const words = entry.trim().split(/\s+/);
  if (runsProjectCode(words)) return `"${entry}" runs project code (scripts, tests, builds or an interpreter), which an agent can change before each run; without the sandbox such commands are asked every time and cannot be listed`;
  if (commandName(words[0] ?? "") === "git" && !/^(status|log|diff|show|branch|rev-parse|ls-files)$/.test(gitReadingSub(words)?.sub ?? "")) return `"${entry}" runs git beyond reading; git can run hooks and programs the repository's config names, so it is asked each time`;
  return undefined;
}

/**
 * Programs the agent's repository makes git run: hooks (core.hooksPath, .git/hooks), fsmonitor,
 * filters, textconv and diff/merge drivers, pagers, editors and the like, from the place's own
 * config (which the agent can write). The owner's global config is the owner's own.
 */
const PROGRAM_KEYS = /^(core\.(hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)|filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command)|diff\.external|merge\..+\.driver|gpg(\..+)?\.program|sequence\.editor|credential(\..+)?\.helper|pager\..+|interactive\.difffilter|uploadpack\.packobjectshook|include(if\..+)?\.path|alias\..+)=/i;

export function gitRunsPrograms(place: string): string[] {
  const gitdir = path.join(place, ".git");
  const found: string[] = [];
  let isDir = false;
  try {
    isDir = lstatSync(gitdir).isDirectory();
  } catch {
    return [];
  }
  if (!isDir) return [`${gitdir} is not a folder, so Orchid cannot tell what git there runs`];
  for (const f of ["config", "config.worktree"]) {
    const text = read(path.join(gitdir, f)) ?? "";
    // Split as git splits its config: at LF only (a CR before it dropped). A lone CR stays inside
    // the line, so taking it for a break would put the keys after it in a section git never opened.
    let section = "";
    let continued = false;
    for (const raw of text.split(GIT_LINE)) {
      let line = raw.trim();
      const head = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(.*)")?\s*\]/.exec(line);
      // After a value ending in a backslash, git reads this line as more of that value; a section
      // header here is one reading too many to be sure of, so the place is refused.
      if (continued && line.startsWith("[")) found.push(`${path.join(gitdir, f)}: a value continues onto a section line, which Orchid cannot read with certainty`);
      continued = /\\$/.test(line);
      if (head) {
        section = head[2] !== undefined ? `${head[1]}.${head[2]}` : head[1]!;
        // git takes a key on the section line itself: `[core] fsmonitor = x`.
        line = line.slice(head[0].length).trim();
      }
      const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(=|$)/.exec(line);
      if (kv && PROGRAM_KEYS.test(`${section}.${kv[1]}=`)) found.push(`${section}.${kv[1]}`);
    }
  }
  try {
    for (const n of readdirSync(path.join(gitdir, "hooks"))) if (!n.endsWith(".sample")) found.push(`hook ${n}`);
  } catch {
    // No hooks folder.
  }
  return found;
}

function read(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/** Programs that write the files their last operand (or `-t`) names. */
const WRITERS = new Set(["cp", "mv", "install", "ln", "rsync", "tee", "touch", "mkdir", "dd", "truncate"]);
const INSTALLS = /^(npm|pnpm|yarn|bun) (i|install|ci|add|update|upgrade)\b|^(pip|pip3|uv|poetry|cargo|go|gem|brew|apt|apt-get|pacman|dnf) (install|add|get|sync)\b|^npx\b/;
const INLINE = /^(node|deno|bun) (-e|--eval|-p|--print)\b|^(python3?|ruby|perl|php) (-c|-e)\b/;
const NETWORK = /^(curl|wget|ssh|scp|sftp|nc|ncat|telnet|ftp)\b|^git (fetch|pull|push|clone|ls-remote|remote update|submodule update)\b|^(npm|pnpm|yarn) (view|info|show|publish|login)\b/;

/** git subcommands that only read (with no option that writes a file or runs a program). */
const GIT_READS = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "blame", "describe", "shortlog", "cat-file", "grep", "rev-list", "merge-base", "for-each-ref", "show-ref", "name-rev", "whatchanged"]);
const GIT_LISTS: Record<string, (args: string[]) => boolean> = {
  branch: (a) => a.every((x) => ["-a", "-r", "-v", "-vv", "--list", "--all", "--show-current", "--merged", "--no-merged", "--contains"].includes(x) || !x.startsWith("-")) && a.filter((x) => !x.startsWith("-")).length === 0,
  tag: (a) => a.length === 0 || a.every((x) => ["-l", "--list", "-n"].includes(x)),
  remote: (a) => a.length === 0 || (a.length === 1 && a[0] === "-v"),
  stash: (a) => a[0] === "list" || a[0] === "show",
  worktree: (a) => a[0] === "list",
  config: (a) => a.some((x) => ["--get", "--get-all", "--list", "-l", "--get-regexp"].includes(x)),
};

/** Git's own options that change what git runs or which repository it reads. */
const GIT_REDIRECTS = new Set(["-c", "--config-env", "--exec-path", "--git-dir", "--work-tree", "--bare", "--shallow-file"]);

/**
 * The subcommand of a git command whose own options only read (-C, --no-pager ...), read as git
 * reads them (git-args.ts): `git --attr-source log -c core.fsmonitor=x status` runs status with a
 * planted fsmonitor, not log. Undefined when an option changes what git runs, or git would refuse one.
 */
function gitReadingSub(words: string[]): { sub: string | undefined; args: string[] } | undefined {
  const head = parseGitArgs(words.slice(1));
  if (head.unknown.length || head.options.some((o) => GIT_REDIRECTS.has(o.name))) return undefined;
  return { sub: gitSubcommand(words[1 + head.end]), args: words.slice(2 + head.end) };
}

function gitReads(words: string[]): boolean {
  if (commandName(words[0] ?? "") !== "git" || namesPath(words[0] ?? "")) return false;
  const read = gitReadingSub(words);
  if (read?.sub === undefined) return false;
  const { sub, args } = read;
  // Read as git reads them (git-args.ts): `grep -iOsh` bundles -O, `--open=sh` abbreviates --open-files-in-pager.
  if (parseGitArgs(args, sub).options.some((o) => execOption(o.name) || isWatched(sub, o.name))) return false;
  return GIT_READS.has(sub) || (GIT_LISTS[sub]?.(args) ?? false);
}

type Ask = { what: string; risk: string; recommend: "Allow" | "Deny"; why: string };

/**
 * What a command does, why it is risky, and what to answer. Without the OS sandbox a command runs
 * with everything the owner's user can reach, so the answer is Deny unless the command only works
 * on the agent's own files with git; the reason says which.
 */
function risk(words: string[], place: string): Ask {
  const text = words.join(" ");
  if (INSTALLS.test(text)) return { what: "installs or runs packages from the registry", risk: "downloads code and may run its install scripts, outside any sandbox", recommend: "Deny", why: "Package install scripts run as you with no sandbox." };
  if (INLINE.test(text)) return { what: "runs a program written inline in the command", risk: "can do anything your user can, and Orchid can't read what it does", recommend: "Deny", why: "Code written into the command runs as you, and nothing reviews it first." };
  if (NETWORK.test(text)) return { what: "reaches the network", risk: "can send or fetch data, outside any sandbox", recommend: "Deny", why: "Without the sandbox nothing limits where it connects or what it sends." };
  if (runsProjectCode(words)) return { what: "runs project code (scripts, tests, a build or an interpreter)", risk: "runs, as you and with no sandbox, code the agent can change, including tests, scripts and node_modules", recommend: "Deny", why: "Allow only if you wrote or have read the code it runs, as it is in the agent's place now." };
  if (/^git /.test(text)) {
    const programs = gitRunsPrograms(place);
    if (programs.length) return { what: "runs git in a repository that names programs for git to run", risk: `makes git run ${programs.slice(0, 3).join(", ")}${programs.length > 3 ? ", ..." : ""}, which the agent can change, as you and with no sandbox`, recommend: "Deny", why: "The repository's own config or hooks would run a program as you with no sandbox." };
    if (/^git (add|commit|switch|checkout -b|branch [^-]|stash( push)?$|merge|rebase --continue|restore --staged)\b/.test(text)) return { what: "runs git with an effect beyond reading", risk: "changes the agent's own repository, outside any sandbox", recommend: "Allow", why: "Ordinary git work in the agent's own place, with no hooks or programs configured; destructive git asks separately." };
    return { what: "runs git with an effect beyond reading", risk: "changes the repository, outside any sandbox", recommend: "Deny", why: "Not an everyday git step; check what it changes first." };
  }
  const name = commandName(words[0] ?? "");
  const does = Object.hasOwn(PROGRAM_DOES, name) ? `\`${name}\` ${PROGRAM_DOES[name]!}` : `Orchid doesn't know what \`${name}\` does`;
  return { what: "runs a program that is not on the read-only list", risk: "runs outside any sandbox, with everything your user can reach", recommend: "Deny", why: `${does}, and without the sandbox nothing keeps it inside ${place}.` };
}

/** What a common program does, for the owner's question about one restricted mode asks for (round 12): the reason, not the risk again. */
const PROGRAM_DOES: Record<string, string> = {
  cp: "copies files and folders, and can overwrite any file your user can write",
  mv: "moves and renames files, and can overwrite any file your user can write",
  rsync: "copies folders, and can delete files where it copies to",
  ln: "makes links, which can point anywhere on this computer",
  mkdir: "makes folders",
  touch: "makes empty files or changes their dates",
  tar: "packs and unpacks archives, and can read or write any file your user can",
  zip: "packs files into an archive, and can read any file your user can",
  unzip: "unpacks an archive, and can write any file your user can",
  tree: "lists folders",
  chmod: "changes who may read, write or run files",
  tee: "writes what it is given to files",
  curl: "fetches and sends data over the network",
  make: "runs the commands in a Makefile, which the agent can change",
};

/** Whether `p` is in `dir`, links followed (`link/..` as the OS walks it); unresolvable is in nothing. */
const within = (dir: string, p: string) => {
  const top = tryReal(dir);
  const at = tryReal(p);
  if (top === undefined || at === undefined) return false;
  const rel = path.relative(top, at);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Builtins that change the shell's state for the commands after them: set or unset a variable
 * (`export`, `read`, `printf -v` ...), or change how a name is found or what it runs (`hash -p`,
 * `alias`, `enable -f`, `source` and `.`, which can do any of these). Matched as written, as bash
 * finds a builtin only by its exact name (see commandName).
 */
const CHANGES_SHELL = new Set(["export", "declare", "typeset", "readonly", "local", "read", "unset", "printf", "mapfile", "readarray", "getopts", "hash", "alias", "enable", "source", ".", "set", "shopt", "builtin", "command", "eval", "exec", "trap", "function"]);

/**
 * Whether anything on the line may change what a bare `orchid` runs or how it runs (#183): any
 * variable assignment at all, as a prefix (`NODE_OPTIONS=--require=./e.js orchid`) or a statement
 * of its own (`FOO=1; orchid`, `BASH_CMDS[orchid]=x`), whatever the name, since NODE_OPTIONS,
 * NODE_PATH, LD_PRELOAD and PATH each make Orchid's own program run other code; a builtin in
 * CHANGES_SHELL; a function definition; or shell it cannot read. Then `orchid` is asked about like
 * any other program. It reads the line itself, so it holds whatever ran before it (judgeBash or
 * not). The walker reports bare assignments without carrying them to later commands.
 */
function lineSetsEnv(command: string, cwd: string): boolean {
  if (/\(\s*\)|(^|[\s;&|(])function\s/.test(command)) return true;
  let sets = false;
  walkCommands<true>(
    command,
    cwd,
    (words, at, _depth, dynamic) => {
      // assignedVariables (walk.ts) reads every way bash assigns: `NAME=`, declare/read/printf -v, `$((x=1))` ...
      if (Object.keys(at.env).length || assignedVariables(words, dynamic).length || CHANGES_SHELL.has(words[0] ?? "") || /^[A-Za-z_]\w*\[/.test(words[0] ?? "")) return (sets = true);
      return undefined;
    },
    () => (sets = true),
    0,
    undefined,
    () => (sets = true),
  );
  return sets;
}

export function restrictedTier(command: string, scope: RestrictedScope): RestrictedTier {
  // A listed command never runs project code (allowEntryProblem refuses such entries at load), so
  // it runs without asking; one that slipped in anyway is asked like any other.
  if (scope.allow.some((a) => normalizeCommand(a) === normalizeCommand(command) && !allowEntryProblem(a))) return { tier: "auto" };
  const tmp = scope.tmp ?? os.tmpdir();
  const outside = (dir: string, word: string): string | undefined => {
    const p = expandPath(dir, word);
    if (p === UNKNOWN) return `\`${word}\` is a path Orchid cannot resolve before it runs`;
    return within(scope.place, p) || within(tmp, p) ? undefined : `\`${word}\` is outside ${scope.place}`;
  };
  let never: string | undefined;
  let asks: Ask | undefined;
  const setsEnv = lineSetsEnv(command, scope.cwd);
  walkCommands<true>(
    command,
    scope.cwd,
    (words, at, _depth, _dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      // A word bash may still rewrite (round 11): the checks below read words as written, so a git
      // read or a writer's target is judged only when bash leaves every word as it is.
      const rewritten = words.findIndex((w, k) => k > 0 && mayExpand(sources[k] ?? w));
      if (WRITERS.has(name) && rewritten > 0 && mayStartWith(sources[rewritten] ?? words[rewritten]!, "-")) {
        never ??= `\`${words[rewritten]}\` may become an option once bash expands it, so Orchid cannot tell where ${name} writes. Write ./${words[rewritten]} instead of ${words[rewritten]}`;
      }
      if (WRITERS.has(name)) {
        const ops = words.slice(1).filter((w) => !w.startsWith("-"));
        const t = words.findIndex((w) => w === "-t" || w.startsWith("--target-directory"));
        const targets = name === "touch" || name === "mkdir" || name === "tee" || name === "truncate" ? ops : name === "dd" ? words.filter((w) => w.startsWith("of=")).map((w) => w.slice(3)) : t > 0 ? [words[t]!.includes("=") ? words[t]!.split("=")[1]! : (words[t + 1] ?? "")] : ops.slice(-1);
        for (const target of targets) never ??= outside(at.dir, target);
      }
      // Orchid itself, by its bare name or its real install path; a program merely named orchid asks (#183).
      // The owner's hook command too, as long as nothing on the line changes the shell it runs in (lineSetsEnv).
      if (!setsEnv && (isOwnOrchid(words[0] ?? "", at.dir, at.env) || words[0] === scope.hookCommand)) return undefined;
      // The builtin only (see commandName): a program named CD is asked like any other.
      if (words[0] === "cd") return undefined;
      // Git reads too run what the repository's config names (fsmonitor, textconv, a pager).
      if (rewritten < 0 && gitReads(words) && !gitRunsPrograms(scope.place).length) return undefined;
      if (name !== "git" && !runsProjectCode(words, sources) && readOnlyProblem(words, sources) === undefined) return undefined;
      asks ??= risk(words, scope.place);
      return undefined;
    },
    () => {
      asks ??= { what: "uses shell syntax Orchid can't read", risk: "may do anything, and runs outside any sandbox", recommend: "Deny", why: "Orchid can't tell what it does." };
      return true;
    },
    0,
    (r, at) => {
      const fd = /^\d+$|^-$/.test(r.target.text) && r.op.includes("&");
      if (r.op.includes(">") && !fd && !/^\/dev\/(null|stdout|stderr)$/.test(r.target.text)) never ??= outside(at.dir, r.target.text);
      return undefined;
    },
  );
  if (never) return { tier: "never", problem: `In restricted mode (no OS sandbox) agents write only inside their own place: ${never}.` };
  return asks ? { tier: "ask", ...asks } : { tier: "auto" };
}
