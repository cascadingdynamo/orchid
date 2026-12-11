import { execGit, placesIn } from "../git/daemon-git.js";
import { lookOnce, tryReal } from "./real-path.js";
import path from "node:path";
import { isAgentEnv } from "./actor.js";
import { parseWorktreePorcelain, WORKTREE_LIST } from "../git/worktrees.js";
import { readdirSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import { resolveGitDirs, StampCache, stampEntries, type Stamp } from "../fs/stamp-cache.js";

/**
 * Where an agent's command may point Orchid: the main checkout and its git worktrees. The daemon
 * carries out agents' commands with the owner's full access (src/daemon/rpc.ts), while the
 * agents' own sandbox keeps them from the owner's credentials. A file an agent names (`--file`,
 * a doc to mark, a folder to run in) is read or written by the daemon only inside these places,
 * after following links, so no command becomes a way around the sandbox.
 */
export function projectPlaces(root: string): string[] {
  // Asked for every path a decision judges outside the checkouts: once per decision (real-path.ts oneLook, #442).
  return [...lookOnce(`places ${root}`, () => placesNow(root))];
}

function placesNow(root: string): string[] {
  const places = [root];
  try {
    // One command asks many times (every option, every config path): git is asked again only when
    // what its listing reads changed (worktreeListStamp).
    places.push(...worktreeLists.get(root, () => worktreeListStamp(root), () => listedPlaces(execGit(["-C", root, ...WORKTREE_LIST], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))));
  } catch {
    // Not a git repository: only the root.
  }
  // Agents' own clones live in <project>-worktrees/ and <project>-checks/ (src/git/admin.ts), next
  // to the main checkout, which git lists first. Read afresh each time: a folder listing, no git.
  // Only the places in them, never the areas themselves: an area's top is not an agent's place.
  const main = places[1] ?? root;
  places.push(...placesIn(main, "worktrees"), ...placesIn(main, "checks"));
  return places;
}

/**
 * The worktree paths in `git worktree list --porcelain -z` output, each in the one spelling the
 * resolver gives (real()): git on Windows writes `C:/Users/...` and may keep an 8.3 short name,
 * where every other path Orchid holds is `C:\Users\...` in its long form. A path the resolver
 * refuses is kept as git wrote it; insidePlaces refuses it as a place all the same.
 */
export function listedPlaces(output: string): string[] {
  return parseWorktreePorcelain(output).map((w) => tryReal(w.path) ?? w.path);
}

/**
 * The worktree paths `git worktree list` gives, per project root (#324; #317 class 3). The answer
 * bounds where the daemon acts for an agent, so it is kept only against a stamp of every file the
 * listing reads its paths from (worktreeListStamp), never on a timer.
 */
export const worktreeLists = new StampCache<string[]>("worktree lists");

/**
 * A stamp of what `git worktree list` reads its paths from: the root's `.git`, the common git
 * folder and its config files, the `worktrees/` folder and each worktree's `gitdir` file. None
 * when the git folders cannot be told, when the config includes other files (the files an include
 * names are not stamped here), or when a gitdir is relative (git lists it by its real path, which a
 * link can change): the answer is then not kept.
 */
export function worktreeListStamp(root: string): Stamp | undefined {
  const dirs = resolveGitDirs(root);
  if (!dirs) return undefined;
  const config = path.join(dirs.common, "config");
  try {
    if (/^\s*\[\s*include/im.test(readRegularFile(config, PROJECT_FILE_MAX))) return undefined;
  } catch {
    // No config: stamped as missing below.
  }
  const admin = path.join(dirs.common, "worktrees");
  let names: string[] = [];
  try {
    names = readdirSync(admin).sort();
  } catch {
    // No linked worktrees: stamped as missing below.
  }
  // A relative gitdir (worktree.useRelativePaths) is listed by its real path, which a link along
  // it can change with no file here changing: such a listing is not kept. An absolute one is listed
  // as written, and insidePlaces resolves links at each check.
  for (const n of names) {
    try {
      if (!path.isAbsolute(readRegularFile(path.join(admin, n, "gitdir"), PROJECT_FILE_MAX).trim())) return undefined;
    } catch {
      // No gitdir file: stamped as missing below.
    }
  }
  return stampEntries([path.join(root, ".git"), dirs.gitdir, dirs.common, config, path.join(dirs.common, "config.worktree"), admin, ...names.flatMap((n) => [path.join(admin, n), path.join(admin, n, "gitdir")])]);
}

/**
 * The one check for every path an agent hands the daemon: command options and arguments
 * (src/cli/app.ts) and the paths in a worktree's orchid.config.json (src/config.ts). Undefined
 * when `file` (relative to `cwd`) lies inside the project, else why not.
 */
export function placeProblem(root: string, cwd: string, file: string, what = file): string | undefined {
  return insidePlaces(path.isAbsolute(file) ? file : cwd + path.sep + file, projectPlaces(root)) ? undefined : `${what} is outside the project and its worktrees; agents' commands only read and write files there.`;
}

/** Whether `file` (an existing file or folder, or a new one in an existing folder) lies inside one of `places`, links followed. */
export function insidePlaces(file: string, places: string[]): boolean {
  const target = tryReal(file);
  if (!target) return false;
  return places.some((p) => {
    const r = tryReal(p);
    return !!r && (target === r || target.startsWith(r + path.sep));
  });
}

/**
 * The path an agent's command names, resolved against its folder; refused when an agent names
 * one outside the project and its worktrees. The owner's own commands may name any path.
 */
export function agentPath(env: NodeJS.ProcessEnv, root: string, cwd: string, file: string): string {
  const resolved = path.isAbsolute(file) ? file : cwd + path.sep + file;
  if (!isAgentEnv(env)) return resolved;
  const problem = placeProblem(root, cwd, file);
  if (problem) throw new Error(problem);
  // The path that was checked, links already followed, so a link swapped afterwards is not.
  return tryReal(resolved)!;
}
