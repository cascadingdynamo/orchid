import type { GeneratedRule } from "../config.js";
import type { GitRun } from "../git/daemon-git.js";
import { ownsPath } from "./next.js";

/**
 * Bug class: a generated file committed where parallel changes collide (#339 P8, #329). Two
 * branches that each change the sources both change the built files, so a merge of the base
 * conflicts in files nobody edits. Resolving them by hand risks built files that match neither
 * side's sources.
 *
 * The rule: a merge whose conflicts are ALL in the project's declared generated paths (config
 * `generated`) is resolved by running the command that builds them, never by hand. One conflict
 * anywhere else makes it a normal conflict, left to the agent as before. CI's own check that the
 * built files match their sources is the independent verification; required checks still run.
 *
 * Orchid runs no merge of the base itself (agents do, in their worktree), so this is what the agent
 * calls when its merge stops: `orchid stream regenerate`. The command runs through the job queue
 * in the agent's own sandbox, never in the daemon (an agent can edit the command's script).
 */

/**
 * The rules whose commands rebuild every conflicted path, or undefined when the conflict is not
 * regenerate-only: nothing conflicts, or one path is in no rule's paths.
 */
export function regenerateOnly(conflicted: readonly string[], rules: readonly GeneratedRule[]): GeneratedRule[] | undefined {
  if (!conflicted.length) return undefined;
  const used = new Set<GeneratedRule>();
  for (const file of conflicted) {
    const rule = rules.find((r) => ownsPath(r.paths, file));
    if (!rule) return undefined;
    used.add(rule);
  }
  return rules.filter((r) => used.has(r));
}

export interface RegenerateDeps {
  /** git in the worktree (checked: a failed run is never read as "nothing"). */
  git: (args: string[]) => GitRun;
  /** Run one rule's command in the worktree; its exit code. */
  run: (command: string) => Promise<number>;
}

export type RegenerateOutcome =
  | { state: "none" }
  | { state: "mixed"; generated: string[]; others: string[] }
  | { state: "failed"; why: string; paths: string[] }
  | { state: "resolved"; paths: string[]; commands: string[]; staged: string[] };

const nulList = (out: string) => out.split("\0").filter(Boolean);

/**
 * The paths git still has unmerged in this worktree, from the index's conflict stages: unlike a
 * porcelain diff (which leaves submodules out), it lists a conflicted submodule link too.
 */
function unmerged(deps: RegenerateDeps): string[] | { why: string } {
  const r = deps.git(["ls-files", "-u", "-z"]);
  return r.ok ? [...new Set(nulList(r.out).map((l) => l.slice(l.indexOf("\t") + 1)))] : { why: r.why };
}

/**
 * Resolve a stopped merge (in the worktree deps.git runs in) whose conflicts are all generated: take this branch's side of
 * each conflicted file (or drop it when this branch has none), run each rule's command once, then
 * stage everything under the rules' paths. Anything else conflicting leaves the merge untouched.
 */
export async function regenerateConflicts(rules: readonly GeneratedRule[], deps: RegenerateDeps): Promise<RegenerateOutcome> {
  const conflicted = unmerged(deps);
  if (!Array.isArray(conflicted)) return { state: "failed", why: conflicted.why, paths: [] };
  if (!conflicted.length) return { state: "none" };
  const needed = regenerateOnly(conflicted, rules);
  if (!needed) {
    const generated = conflicted.filter((f) => rules.some((r) => ownsPath(r.paths, f)));
    return { state: "mixed", generated, others: conflicted.filter((f) => !generated.includes(f)) };
  }
  const fail = (why: string): RegenerateOutcome => ({ state: "failed", why, paths: conflicted });
  // A clean starting point: no file with conflict markers is left for a command that doesn't rewrite it.
  for (const file of conflicted) {
    const stages = deps.git(["--literal-pathspecs", "ls-files", "-u", "-z", "--", file]);
    if (!stages.ok) return fail(stages.why);
    const ours = nulList(stages.out).some((l) => /^\d+ [0-9a-f]+ 2\t/.test(l));
    // Through git, never a direct delete: git refuses a path that runs through a link.
    const r = deps.git(ours ? ["--literal-pathspecs", "checkout", "--ours", "--", file] : ["--literal-pathspecs", "rm", "-q", "-f", "--", file]);
    if (!r.ok) return fail(r.why);
  }
  const commands = [...new Set(needed.map((r) => r.command))];
  for (const command of commands) {
    const code = await deps.run(command);
    if (code !== 0) return fail(`\`${command}\` exited ${code}; the conflicted files hold this branch's side and nothing was staged`);
  }
  const status = deps.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!status.ok) return fail(status.why);
  // Entries are "XY path", and a rename adds its old path as the next entry.
  const changed: string[] = [];
  const entries = nulList(status.out);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    changed.push(e.slice(3));
    if (/^[RC]/.test(e)) changed.push(entries[++i] ?? "");
  }
  // Still-unmerged files show here too ("UU"); one git removed and the rebuild did not make again is done.
  const staged = [...new Set(changed.filter((f) => f && needed.some((r) => ownsPath(r.paths, f))))].sort();
  if (staged.length) {
    const add = deps.git(["--literal-pathspecs", "add", "-A", "--", ...staged]);
    if (!add.ok) return fail(add.why);
  }
  const left = unmerged(deps);
  if (!Array.isArray(left)) return fail(left.why);
  if (left.length) return fail(`still unmerged after the rebuild: ${left.join(", ")}`);
  return { state: "resolved", paths: conflicted, commands, staged };
}
