import path from "node:path";

/**
 * A repository with no commits yet, and a machine with no git name and email: the two walls a
 * first run hits (#489). Both are expected states the owner fixes with one command, so Orchid says
 * that command in plain words and never passes on git's own error or the command line it ran.
 *
 * - An unborn HEAD (`git init`, nothing committed): HEAD names a branch that does not exist yet.
 *   The shared git runner (src/git/daemon-git.ts) turns a failed read of HEAD there into
 *   UnbornHead (src/git/process.ts), a GitRefusal of kind
 *   "unborn"; `orchid supervise` checks for it before it starts (src/git/first-run.ts).
 * - No identity: git can't commit ("Author identity unknown"). failureOf and shellGit read that
 *   stderr as kind "no-identity" with IDENTITY_FIX; supervise and setup check it before they need it.
 *
 * Words only, no git: src/git/process.ts reads them, so this module imports none of git's.
 */

/** The command that makes the first commit of what is in the folder. */
export const FIRST_COMMIT = "git add -A && git commit -m 'chore: initial commit'";

/** What to run when git has no name and email: here only, or for every repository. */
export const IDENTITY_FIX = `Set them here: git config user.name "Your Name" && git config user.email you@example.com (or add --global to both, for every repository on this machine).`;

/** The project's name as the owner knows it: the folder the repository is in. */
export function repoName(repo: string): string {
  const base = path.basename(repo);
  return base === ".git" ? path.basename(path.dirname(repo)) : base.replace(/\.git$/, "") || repo;
}

/** The one sentence for a repository with no commits: what is wrong, why it matters, what to run. */
export function unbornText(repo: string): string {
  return `${repoName(repo)} has no commits yet, and Orchid needs one to start. Run: ${FIRST_COMMIT}`;
}

/** The one sentence for no git identity in `repo`. */
export function noIdentityText(repo: string): string {
  return `git has no name and email to commit with in ${repoName(repo)}, so every commit there fails. ${IDENTITY_FIX}`;
}

/** git's words when it has no name or email to commit with (any line of its stderr). */
export const NO_IDENTITY_SAID = /Author identity unknown|Committer identity unknown|unable to auto-detect email address|empty ident name|no email was given|no name was given/i;
