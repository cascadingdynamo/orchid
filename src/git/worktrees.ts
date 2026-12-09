import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { agentPlaceOf, execGit } from "./daemon-git.js";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";
import { fromGit } from "./reported-path.js";

export interface Worktree {
  path: string;
  head?: string;
  /** Short branch name, for example `feat/a`. Undefined when detached or bare. */
  branch?: string;
  bare: boolean;
  detached: boolean;
  /** True for the repository's main worktree (the first entry git lists). */
  main: boolean;
  /** Set when git reports the worktree directory as missing. */
  prunable: boolean;
}

export interface WorktreeSource {
  list(): Worktree[];
}

/**
 * `p` (from `base`) where it really leads, links followed as the OS walks them (src/authority/
 * real-path.ts), so /var and /private/var compare equal and what is stored is what was checked:
 * `link/..` is never folded as text. Throws for a path that cannot be resolved (a symlink loop).
 */
export function normalizePath(p: string, base = process.cwd()): string {
  const r = tryReal(path.isAbsolute(p) ? p : base + path.sep + p);
  if (r === undefined) throw new Error(`${p} cannot be resolved: it goes through a symlink loop.`);
  return r;
}

/**
 * normalizePath for comparing and looking up, never for storing: undefined for a path that cannot
 * be resolved (a symlink loop an agent made of a stored worktree), which matches nothing. One such
 * entry must not stop a lookup over every stream or agent.
 */
export function placeKey(p: string, base = process.cwd()): string | undefined {
  return tryReal(path.isAbsolute(p) ? p : base + path.sep + p);
}

/**
 * The arguments that list worktrees in the form parseWorktreePorcelain reads. `-z` ends each field
 * with NUL and each worktree with one more: a path may hold a CR or LF (any byte but NUL), which in
 * the line form reads as more fields, such as a `worktree` line naming a folder that is not one.
 */
export const WORKTREE_LIST = ["worktree", "list", "--porcelain", "-z"] as const;

/** Parse `git worktree list --porcelain -z` output (WORKTREE_LIST): fields end with NUL, worktrees with an empty field. */
export function parseWorktreePorcelain(output: string): Worktree[] {
  const result: Worktree[] = [];
  const blocks: string[][] = [[]];
  for (const field of output.split("\0")) {
    if (field === "") blocks.push([]);
    else blocks.at(-1)!.push(field);
  }
  blocks.filter((b) => b.length).forEach((block, index) => {
    const wt: Worktree = { path: "", bare: false, detached: false, main: index === 0, prunable: false };
    for (const line of block) {
      const space = line.indexOf(" ");
      const key = space === -1 ? line : line.slice(0, space);
      const value = space === -1 ? "" : line.slice(space + 1);
      switch (key) {
        case "worktree":
          wt.path = value;
          break;
        case "HEAD":
          wt.head = value;
          break;
        case "branch":
          wt.branch = value.replace(/^refs\/heads\//, "");
          break;
        case "bare":
          wt.bare = true;
          break;
        case "detached":
          wt.detached = true;
          break;
        case "prunable":
          wt.prunable = true;
          break;
      }
    }
    if (wt.path) result.push(wt);
  });
  return result;
}

/** Lists worktrees by running git in the given repository. */
export class GitWorktreeSource implements WorktreeSource {
  constructor(private readonly repoDir: string) {}

  list(): Worktree[] {
    const out = execGit([...WORKTREE_LIST], {
      cwd: this.repoDir,
      encoding: "utf8",
    });
    return [...parseWorktreePorcelain(out).map((wt) => ({ ...wt, path: placeKey(wt.path) ?? wt.path })), ...agentClones(this.repoDir)];
  }
}

/**
 * Agents' own clones beside the project (src/git/admin.ts), read as files, never by running git
 * in them: each place's branch from its HEAD file. The clone's head commit is the mirror's business.
 */
export function agentClones(repoDir: string): Worktree[] {
  const out: Worktree[] = [];
  let root: string;
  try {
    root = mainRepoRoot(repoDir);
  } catch {
    return out;
  }
  for (const area of [`${path.basename(root)}-worktrees`, `${path.basename(root)}-checks`]) {
    const dir = path.join(path.dirname(root), area);
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      const gitdir = path.join(dir, n, ".git");
      try {
        if (!lstatSync(gitdir).isDirectory()) continue;
        const head = readFileSync(path.join(gitdir, "HEAD"), "utf8");
        const m = /^ref: refs\/heads\/(.+)$/m.exec(head);
        out.push({ path: placeKey(path.join(dir, n)) ?? path.join(dir, n), branch: m?.[1]?.trim(), bare: false, detached: !m, main: false, prunable: false });
      } catch {
        // Not a clone.
      }
    }
  }
  return out;
}

/**
 * The main worktree's root, even when called from inside a linked worktree.
 * Every worktree of a repository shares one ledger, kept under this root.
 */
export function mainRepoRoot(cwd: string): string {
  // An agent's place (its own clone beside the project) belongs to the project by its path.
  const place = agentPlaceOf(cwd);
  if (place) return normalizePath(place.root);
  let commonDir: string;
  try {
    commonDir = fromGit(execGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" }).trim());
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim();
    // Outside a repository: say so plainly. Anything else (dubious ownership, a broken repository,
    // a refusal before git ran) keeps git's own words.
    if (/not a git repository/i.test(stderr)) throw new Error(`Not in a git repository: ${cwd}. Run \`orchid setup\` here; it offers to make one.`);
    if (stderr) throw new Error(`git could not find the repository at ${cwd}: ${stderr}`);
    throw err;
  }
  return normalizePath(path.dirname(commonDir));
}

export interface GitState {
  branch?: string;
  commit?: string;
  /** No uncommitted changes to tracked or untracked (not ignored) files, outside `.orchid/`. */
  clean?: boolean;
}

/** Branch, head commit and cleanliness of the tree at `cwd`. Fields are missing outside a repository. */
export function gitState(cwd: string): GitState {
  const git = (args: string[]) => {
    try {
      return execGit(args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return undefined;
    }
  };
  const commit = git(["rev-parse", "HEAD"]);
  if (commit === undefined) return {};
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  // Orchid's own folder never makes a tree dirty, even where it is not gitignored.
  const status = git(["status", "--porcelain", "--", ":(top)", ":(top,exclude).orchid"]);
  return { commit, branch: branch === "HEAD" ? undefined : branch, clean: status === undefined ? undefined : status === "" };
}

/**
 * `file` relative to `root`, with `/` on every OS: how a repository names its files (git
 * pathspecs, globs, doc-map entries, PR bodies, the ledger). Never the OS separator, which on
 * Windows is `\` and matches none of them.
 */
export function repoRelative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}
