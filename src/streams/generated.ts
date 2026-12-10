import path from "node:path";
import type { GeneratedRule } from "../config.js";
import { removeName } from "../fs/daemon-write.js";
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
  /** The worktree the merge stopped in. */
  cwd: string;
  /** git in the worktree (checked: a failed run is never read as "nothing"); `answers` as runGit's. */
  git: (args: string[], answers?: number[]) => GitRun;
  /** Run one rule's command in the worktree; its exit code. */
  run: (command: string) => Promise<number>;
}

export type RegenerateOutcome =
  | { state: "none" }
  | { state: "no-merge" }
  | { state: "mixed"; generated: string[]; others: string[]; links: string[] }
  | { state: "failed"; why: string; paths: string[] }
  | { state: "resolved"; paths: string[]; commands: string[]; staged: string[] };

const nulList = (out: string) => out.split("\0").filter(Boolean);

/** The index's conflict entries ("mode sha stage\tpath"), by path: each stage with its mode. */
function unmerged(deps: RegenerateDeps): Map<string, { stage: string; mode: string }[]> | { why: string } {
  const r = deps.git(["ls-files", "-u", "-z"]);
  if (!r.ok) return { why: r.why };
  const out = new Map<string, { stage: string; mode: string }[]>();
  for (const l of nulList(r.out)) {
    const tab = l.indexOf("\t");
    const [mode, , stage] = l.slice(0, tab).split(" ");
    const file = l.slice(tab + 1);
    out.set(file, [...(out.get(file) ?? []), { stage: stage!, mode: mode! }]);
  }
  return out;
}

/**
 * How to undo the removal of one conflicted file after a failed build, from its stages (2 is this
 * branch, 3 is the merged-in main). `git checkout -m` needs both sides; a file one side deleted
 * gets the other side's copy back, or stays deleted.
 */
export function restoreHint(file: string, stages: readonly string[]): string {
  const ours = stages.includes("2");
  const theirs = stages.includes("3");
  if (ours && theirs) return `\`git checkout -m -- ${file}\` brings the conflict back`;
  if (theirs) return `this branch deleted ${file}: \`git checkout --theirs -- ${file}\` takes the base branch's copy, or \`git rm -- ${file}\` keeps it deleted`;
  if (ours) return `the base branch deleted ${file}: \`git checkout --ours -- ${file}\` takes this branch's copy, or \`git rm -- ${file}\` keeps it deleted`;
  return `\`git rm -- ${file}\` keeps it deleted`;
}

/**
 * Resolve a stopped merge in `deps.cwd` whose conflicts are all generated files: remove each
 * conflicted file, run each rule's command once, then stage what the commands wrote under the
 * rules' paths; a conflicted file the commands did not make again is staged as deleted, never left
 * as either side's old copy. Only git subcommands checked for agents' places run (ls-files,
 * rev-parse, status, add); files are removed without following a link.
 *
 * Refused, with the merge untouched: no merge in progress (a rebase, cherry-pick or stash pop
 * stops with conflicts too, and has no "main's side" to rebuild against), a conflict outside the
 * rules, or a submodule link among the conflicts (no build makes one).
 */
export async function regenerateConflicts(rules: readonly GeneratedRule[], deps: RegenerateDeps): Promise<RegenerateOutcome> {
  const merging = deps.git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], [1]);
  if (!merging.ok) return { state: "failed", why: merging.why, paths: [] };
  const stages = unmerged(deps);
  if (!(stages instanceof Map)) return { state: "failed", why: stages.why, paths: [] };
  if (merging.status !== 0) return stages.size ? { state: "no-merge" } : { state: "none" };
  const conflicted = [...stages.keys()];
  if (!conflicted.length) return { state: "none" };
  const needed = regenerateOnly(conflicted, rules);
  // A submodule link (mode 160000) is a commit id, not built output: no command makes it.
  const links = conflicted.filter((f) => stages.get(f)!.some((e) => e.mode === "160000"));
  if (!needed || links.length) {
    const generated = conflicted.filter((f) => rules.some((r) => ownsPath(r.paths, f)) && !links.includes(f));
    return { state: "mixed", generated, others: conflicted.filter((f) => !generated.includes(f) && !links.includes(f)), links };
  }
  const fail = (why: string): RegenerateOutcome => ({ state: "failed", why, paths: conflicted });
  // No old copy is left for a command that doesn't rewrite it. The index keeps the conflict until the add.
  for (const file of conflicted) {
    try {
      removeName(path.join(deps.cwd, file), deps.cwd);
    } catch (err) {
      // A folder that is gone holds no copy; a link or a file on the way is refused.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return fail(`${file} was not removed: ${(err as Error).message}`);
    }
  }
  const commands = [...new Set(needed.map((r) => r.command))];
  for (const command of commands) {
    const code = await deps.run(command);
    if (code !== 0) {
      return fail(`\`${command}\` exited ${code}. Nothing was staged: ${conflicted.join(", ")} ${conflicted.length > 1 ? "are" : "is"} still unmerged in the index, and the work tree holds what the command left there (the conflicted copies were removed). Fix the build and run this again, or undo it: ${conflicted.map((f) => restoreHint(f, stages.get(f)!.map((e) => e.stage))).join("; ")}`);
    }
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
  // Status lists every unmerged path too, so each conflicted file is staged as the command left it: made again, or deleted.
  const staged = [...new Set(changed.filter((f) => f && needed.some((r) => ownsPath(r.paths, f))))].sort();
  const add = deps.git(["--literal-pathspecs", "add", "-A", "--", ...staged]);
  if (!add.ok) return fail(add.why);
  const left = unmerged(deps);
  if (!(left instanceof Map)) return fail(left.why);
  if (left.size) return fail(`still unmerged after the rebuild: ${[...left.keys()].join(", ")}`);
  return { state: "resolved", paths: conflicted, commands, staged };
}
