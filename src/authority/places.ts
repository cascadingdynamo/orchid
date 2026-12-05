import { execGit, placesIn } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { isAgentEnv } from "./actor.js";

/**
 * Where an agent's command may point Orchid: the main checkout and its git worktrees. The daemon
 * carries out agents' commands with the owner's full access (src/daemon/rpc.ts), while the
 * agents' own sandbox keeps them from the owner's credentials. A file an agent names (`--file`,
 * a doc to mark, a folder to run in) is read or written by the daemon only inside these places,
 * after following links, so no command becomes a way around the sandbox.
 */
export function projectPlaces(root: string): string[] {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < 2_000) return hit.places;
  const places = [root];
  try {
    const out = execGit(["-C", root, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const line of out.split("\n")) if (line.startsWith("worktree ")) places.push(line.slice("worktree ".length));
  } catch {
    // Not a git repository: only the root.
  }
  // Agents' own clones live in <project>-worktrees/ and <project>-checks/ (src/git/admin.ts), next
  // to the main checkout, which git lists first.
  // Only the places in them, never the areas themselves: an area's top is not an agent's place.
  const main = places[1] ?? root;
  places.push(...placesIn(main, "worktrees"), ...placesIn(main, "checks"));
  // One command asks many times (every option, every config path): git is asked once a moment.
  cache.set(root, { at: Date.now(), places });
  return places;
}

const cache = new Map<string, { at: number; places: string[] }>();

/**
 * The one check for every path an agent hands the daemon: command options and arguments
 * (src/cli/app.ts) and the paths in a worktree's orchid.config.json (src/config.ts). Undefined
 * when `file` (relative to `cwd`) lies inside the project, else why not.
 */
export function placeProblem(root: string, cwd: string, file: string, what = file): string | undefined {
  return insidePlaces(path.resolve(cwd, file), projectPlaces(root)) ? undefined : `${what} is outside the project and its worktrees; agents' commands only read and write files there.`;
}

const real = (p: string): string | undefined => {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
};

/** Whether `file` (an existing file or folder, or a new one in an existing folder) lies inside one of `places`, links followed. */
/**
 * The real path of `file`; for a file or folders not made yet, the real path of the nearest folder
 * that exists, with the rest joined on. Undefined for a link to nowhere, which a later write
 * would follow.
 */
function realTarget(file: string): string | undefined {
  const rest: string[] = [];
  for (let at = path.resolve(file); ; at = path.dirname(at)) {
    const r = real(at);
    if (r) return path.join(r, ...rest);
    try {
      lstatSync(at);
      return undefined;
    } catch {
      // Not there yet: judge it by its folder.
    }
    if (path.dirname(at) === at) return undefined;
    rest.unshift(path.basename(at));
  }
}

export function insidePlaces(file: string, places: string[]): boolean {
  const target = realTarget(file);
  if (!target) return false;
  return places.some((p) => {
    const r = real(p);
    return !!r && (target === r || target.startsWith(r + path.sep));
  });
}

/**
 * The path an agent's command names, resolved against its folder; refused when an agent names
 * one outside the project and its worktrees. The owner's own commands may name any path.
 */
export function agentPath(env: NodeJS.ProcessEnv, root: string, cwd: string, file: string): string {
  const resolved = path.resolve(cwd, file);
  if (!isAgentEnv(env)) return resolved;
  const problem = placeProblem(root, cwd, file);
  if (problem) throw new Error(problem);
  // The path that was checked, links already followed, so a link swapped afterwards is not.
  return realTarget(resolved)!;
}
