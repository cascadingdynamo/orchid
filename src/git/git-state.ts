import { commitAt, currentBranch, treeClean, type Checked } from "./gate-read.js";

export interface GitState {
  branch?: string;
  commit?: string;
  /** No uncommitted changes to tracked or untracked (not ignored) files, outside `.orchid/`. */
  clean?: boolean;
  /** Why `clean` is unknown: git found the commit but couldn't read the tree's state. */
  problem?: string;
}

/**
 * How code that judges a checkout gets its git state, injected or not (#322 review): an answer
 * that is not ok when git failed, so no fake or wrapper can hand back "clean" for a failed read.
 */
export type GitStateReader = (cwd: string) => Checked<GitState>;

/**
 * Branch, head commit and cleanliness of the tree at `cwd`, read through gate-read. Ok and empty
 * outside a repository or on an unborn branch; ok with `clean` set otherwise. Not ok when git
 * can't read HEAD, or finds the commit but can't tell whether the tree has changes (a damaged
 * index, a timeout): never "clean".
 */
export const readGitState: GitStateReader = (cwd) => {
  const head = commitAt(cwd, "HEAD");
  if (!head.ok) return head.kind === "no-repo" ? { ok: true, out: {} } : head;
  if (!head.out) return { ok: true, out: {} };
  const on = currentBranch(cwd);
  if (!on.ok) return on;
  const branch = on.out ? on.out.replace(/^refs\/heads\//, "") : undefined;
  // Orchid's own folder never makes a tree dirty, even where it is not gitignored.
  const status = treeClean(cwd);
  if (!status.ok) return status;
  return { ok: true, out: { commit: head.out, branch, clean: status.out } };
};

/** readGitState as plain fields, for reports and the checks that refuse unless `clean` is true: a failed read gives `problem` and no `clean`. */
export function gitState(cwd: string): GitState {
  const r = readGitState(cwd);
  if (r.ok) return r.out;
  const head = commitAt(cwd, "HEAD");
  return { commit: head.ok ? head.out : undefined, problem: r.why };
}
