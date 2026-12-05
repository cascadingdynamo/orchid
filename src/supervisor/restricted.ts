import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { normalizeCommand } from "../authority/approval.js";
import { ORCHID, UNKNOWN, walkCommands, expandPath } from "../shell/walk.js";
import { readOnlyProblem } from "./readonly.js";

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
  /** The main checkout, whose files define what the owner's listed commands run. */
  root?: string;
}

/**
 * Commands that run what project files define (scripts, targets, test config), and those files.
 * An owner-listed `npm test` is the owner's yes to the scripts as they are in the main checkout,
 * not to whatever an agent writes into package.json: if the agent's copy of a defining file differs,
 * the command asks again.
 */
const RUNS_PROJECT = /^(npm|pnpm|yarn|bun|npx|make|just|cargo|go|pytest|python3? -m pytest|tox|nox|gradle|\.\/gradlew|mvn|rake|bundle exec|composer|deno task|turbo|nx)\b/;
const DEFINING = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", ".npmrc", ".yarnrc.yml", "Makefile", "makefile", "GNUmakefile", "justfile", "Justfile", "Cargo.toml", "Cargo.lock", ".cargo/config.toml", "go.mod", "pyproject.toml", "setup.py", "setup.cfg", "tox.ini", "noxfile.py", "pytest.ini", "conftest.py", "build.gradle", "build.gradle.kts", "pom.xml", "Rakefile", "Gemfile", "composer.json", "deno.json", "turbo.json", "nx.json"];

function read(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/** The defining files that differ between the agent's place and the main checkout. */
export function changedDefinitions(place: string, root: string | undefined): string[] {
  if (!root || path.resolve(place) === path.resolve(root)) return [];
  return DEFINING.filter((f) => read(path.join(place, f)) !== read(path.join(root, f)));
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

function gitReads(words: string[]): boolean {
  if (path.basename(words[0] ?? "") !== "git") return false;
  let i = 1;
  while (i < words.length && words[i]!.startsWith("-")) i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
  if (words.slice(1, i).some((w) => w === "-c" || w.startsWith("--exec-path") || w.startsWith("--git-dir") || w.startsWith("--work-tree"))) return false;
  const sub = words[i] ?? "";
  const args = words.slice(i + 1);
  if (args.some((a) => /^--(output|ext-diff|textconv|open-files-in-pager)|^-O/.test(a))) return false;
  return GIT_READS.has(sub) || (GIT_LISTS[sub]?.(args) ?? false);
}

type Ask = { what: string; risk: string; recommend: "Allow" | "Deny"; why: string };

/**
 * What a command does, why it is risky, and what to answer. Without the OS sandbox a command runs
 * with everything the owner's user can reach, so the answer is Deny unless the command only works
 * on the agent's own files with git; the reason says which.
 */
function risk(text: string): Ask {
  if (INSTALLS.test(text)) return { what: "installs or runs packages from the registry", risk: "downloads code and may run its install scripts, outside any sandbox", recommend: "Deny", why: "Package install scripts run as you with no sandbox; add the exact command to agentSandbox.restricted.allow if you trust it." };
  if (INLINE.test(text)) return { what: "runs a program written inline in the command", risk: "can do anything your user can, and Orchid cannot read what it does", recommend: "Deny", why: "Inline code can do anything as you; Orchid cannot tell what it does." };
  if (NETWORK.test(text)) return { what: "reaches the network", risk: "can send or fetch data, outside any sandbox", recommend: "Deny", why: "Without the sandbox nothing limits where it connects or what it sends." };
  if (/^git (add|commit|switch|checkout -b|branch [^-]|stash( push)?$|merge|rebase --continue|restore --staged)\b/.test(text)) return { what: "runs git with an effect beyond reading", risk: "changes the agent's own repository, outside any sandbox", recommend: "Allow", why: "Ordinary git work in the agent's own place; destructive git asks separately." };
  if (/^git /.test(text)) return { what: "runs git with an effect beyond reading", risk: "changes the repository, outside any sandbox", recommend: "Deny", why: "Not an everyday git step; check what it changes first." };
  return { what: "runs a program that is not on the read-only list", risk: "runs outside any sandbox, with everything your user can reach", recommend: "Deny", why: "Without the sandbox it runs with everything your user can reach." };
}

const within = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function restrictedTier(command: string, scope: RestrictedScope): RestrictedTier {
  if (scope.allow.some((a) => normalizeCommand(a) === normalizeCommand(command))) {
    const changed = RUNS_PROJECT.test(normalizeCommand(command)) ? changedDefinitions(scope.place, scope.root) : [];
    if (!changed.length) return { tier: "auto" };
    return { tier: "ask", what: `runs what ${changed.join(", ")} define, which differ from the main checkout`, risk: "the agent changed what this listed command runs, outside any sandbox", recommend: "Deny", why: `Your list allows it as defined in the main checkout; here ${changed.join(", ")} changed. Allow only after reading that change.` };
  }
  const tmp = scope.tmp ?? os.tmpdir();
  const outside = (dir: string, word: string): string | undefined => {
    const p = expandPath(dir, word);
    if (p === UNKNOWN) return `\`${word}\` is a path Orchid cannot resolve before it runs`;
    return within(scope.place, p) || within(tmp, p) ? undefined : `\`${word}\` is outside ${scope.place}`;
  };
  let never: string | undefined;
  let asks: Ask | undefined;
  walkCommands<true>(
    command,
    scope.cwd,
    (words, at) => {
      const name = path.basename(words[0] ?? "");
      if (WRITERS.has(name)) {
        const ops = words.slice(1).filter((w) => !w.startsWith("-"));
        const t = words.findIndex((w) => w === "-t" || w.startsWith("--target-directory"));
        const targets = name === "touch" || name === "mkdir" || name === "tee" || name === "truncate" ? ops : name === "dd" ? words.filter((w) => w.startsWith("of=")).map((w) => w.slice(3)) : t > 0 ? [words[t]!.includes("=") ? words[t]!.split("=")[1]! : (words[t + 1] ?? "")] : ops.slice(-1);
        for (const target of targets) never ??= outside(at.dir, target);
      }
      if (ORCHID.test(words[0] ?? "") || words[0] === scope.hookCommand || name === "orchid") return undefined;
      if (name === "cd") return undefined;
      if (readOnlyProblem(words) === undefined || gitReads(words)) return undefined;
      asks ??= risk(words.join(" "));
      return undefined;
    },
    () => {
      asks ??= { what: "is shell Orchid cannot read", risk: "may do anything, and runs outside any sandbox", recommend: "Deny", why: "Orchid cannot tell what it does." };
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
