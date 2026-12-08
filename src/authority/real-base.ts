import { forgeNamingProblem, type ForgeSetting } from "../forge/forge.js";
import type { PullRequests } from "../forge/pulls.js";
import { execGit } from "../git/daemon-git.js";
import type { Ledger } from "../ledger/ledger.js";
import { baseOf, remoteOf } from "../streams/landed.js";

/**
 * Where main really is (#89): the forge says, never git. Agents could fast-forward the main
 * checkout's main onto unmerged stream work by many routes (an upstream pointed at a stream, a
 * fetch into refs/remotes/origin/main, symbolic refs, `update-ref HEAD`, url.insteadOf or an
 * include redirecting the remote), and every git-side source of truth (git config, the remote URL,
 * ls-remote, refs/remotes) is one those routes can change. So:
 *
 * - `realBase` reads the base branch's head from the forge's API, for the repository
 *   orchid.config.json names (forgeNamingProblem refuses a forge the remote URL chose).
 * - `baseProblem` checks the main repository: local `refs/heads/<base>` and
 *   `refs/remotes/<remote>/<base>` must each be the real head or behind it. A commit Orchid does
 *   not have is unknown, which is reported, never guessed.
 * - `verifiedBase` puts the two together before each of Orchid's own uses of main (starting a
 *   stream, merging a stream's PR, syncing the main checkout, a release). On a problem Orchid
 *   refuses that step and says what is ahead; it never resets, restores or rewrites a ref, a file
 *   or config. Whoever moved main (the owner, or the orchestrator for its own state) resets it.
 *
 * The last head verified this way is kept in the ledger (`base.verified`), which agents cannot
 * write under the sandbox, for the cheap check after agents' commands (`aheadOfVerified`).
 */

type Config = { github?: { repo: string }; forge?: ForgeSetting; merge?: { base?: string }; release?: { remote?: string; branch?: string } };

export interface BaseNames {
  base: string;
  remote: string;
}

export const baseNames = (config: Config): BaseNames => ({ base: baseOf(config), remote: remoteOf(config) });

const VERIFIED = "base.verified";

function git(root: string, args: string[], timeout?: number): string | undefined {
  try {
    return execGit(["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
  } catch {
    return undefined;
  }
}

const hasCommit = (root: string, sha: string) => git(root, ["cat-file", "-e", `${sha}^{commit}`]) !== undefined;

/** The base branch's head on the forge, or why it cannot be known. */
export async function realBase(root: string, config: Config, pulls: PullRequests): Promise<{ sha: string } | { problem: string }> {
  const { base } = baseNames(config);
  const naming = forgeNamingProblem(root, config);
  if (naming) return { problem: `Orchid can't read where ${base} really is: ${naming}.` };
  let sha: string | undefined;
  try {
    sha = await pulls.branchHead(base);
  } catch (err) {
    return { problem: `Orchid can't read where ${base} really is: asking the forge failed (${String((err as Error).message ?? err).split("\n")[0]}).` };
  }
  if (!sha || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return { problem: `Orchid can't read where ${base} really is: the forge has no branch ${base} in ${config.github?.repo ?? "the repository"}.` };
  return { sha };
}

/**
 * Make sure the commit `sha` is here: fetched from the remote if missing, writing no ref (an empty
 * --refmap leaves refs/remotes alone; the result is only FETCH_HEAD), then confirmed by its own
 * name. A redirected remote cannot hand over another commit under that name. Why not, or undefined.
 */
export function haveCommit(root: string, names: BaseNames, sha: string): string | undefined {
  if (hasCommit(root, sha)) return undefined;
  git(root, ["fetch", "-q", "--no-tags", "--refmap=", names.remote, `refs/heads/${names.base}`], 60_000);
  if (!hasCommit(root, sha)) git(root, ["fetch", "-q", "--no-tags", "--refmap=", names.remote, sha], 60_000);
  if (!hasCommit(root, sha) || git(root, ["rev-parse", "--verify", "-q", `${sha}^{commit}`]) !== sha) return `the forge says ${names.base} is at ${sha.slice(0, 7)}, and fetching that commit from ${names.remote} did not bring it here`;
  return undefined;
}

/** A ref's commit, or undefined when it does not exist. Symbolic refs are followed: what they show is what counts. */
const refCommit = (root: string, ref: string) => git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);

/** One line per commit in `from..to`, newest first, at most `max`. */
function commitsBetween(root: string, from: string, to: string, max = 5): string[] {
  const lines = (git(root, ["log", "--no-decorate", `--max-count=${max + 1}`, "--format=%h %s", `${from}..${to}`]) ?? "").split("\n").filter(Boolean);
  return lines.length > max ? [...lines.slice(0, max), "..."] : lines;
}

/**
 * Why the main repository's base refs are not where the forge has the base, or undefined when each
 * is the real head or behind it. `real` must be here (haveCommit). It only reads.
 */
export function baseProblem(root: string, names: BaseNames, real: string): string | undefined {
  if (!hasCommit(root, real)) return `Orchid doesn't have the commit the forge says ${names.base} is at (${real.slice(0, 7)}), so it can't tell whether ${names.base} here is on it`;
  const out: string[] = [];
  for (const ref of [`refs/heads/${names.base}`, `refs/remotes/${names.remote}/${names.base}`]) {
    const at = refCommit(root, ref);
    if (!at || at === real || git(root, ["merge-base", "--is-ancestor", at, real]) !== undefined) continue;
    const ahead = commitsBetween(root, real, at);
    out.push(`${ref} is at ${at.slice(0, 7)}, which is not on the forge's ${names.base} (${real.slice(0, 7)})${ahead.length ? `; it has ${ahead.join("; ")}` : ""}`);
  }
  if (!out.length) return undefined;
  return `${out.join(". ")}. Orchid won't land, merge, sync, release or start streams until this is resolved: reset it to the forge's ${names.base} (git fetch ${names.remote} ${names.base}, then move the ref to ${real.slice(0, 7)}), or land that work through a PR. Orchid doesn't move it back itself`;
}

/**
 * The base's real head, fetched and checked against the main repository, before Orchid starts from
 * or publishes main. Records it as the last verified head. `{ problem }` means: refuse the step.
 */
export async function verifiedBase(root: string, config: Config, pulls: PullRequests, ledger?: Ledger): Promise<{ sha: string } | { problem: string }> {
  const names = baseNames(config);
  const real = await realBase(root, config, pulls);
  if ("problem" in real) return real;
  const missing = haveCommit(root, names, real.sha);
  const problem = missing ? `Orchid can't check ${names.base}: ${missing}` : baseProblem(root, names, real.sha);
  if (problem) {
    ledger?.logEvent("authority.base_ahead", { base: names.base, real: real.sha, problem }, "supervisor");
    return { problem: problem.endsWith(".") ? problem : `${problem}.` };
  }
  ledger?.setSetting(VERIFIED, real.sha);
  return real;
}

/** The base head Orchid last verified with the forge, if any. */
export function lastVerified(ledger: Ledger): string | undefined {
  const sha = ledger.getSetting(VERIFIED);
  return sha && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

/**
 * The cheap check after an agent's command: local only, no forge and no network. Whether a base
 * ref is past the head Orchid last verified (or off it), with what is ahead; undefined when each is
 * that head or behind it, or when nothing is known yet. A ref past it may be the forge moving on
 * (someone merged since), so this only reports; the forge decides before Orchid uses main.
 */
export function aheadOfVerified(root: string, names: BaseNames, verified: string): string | undefined {
  if (!hasCommit(root, verified)) return undefined;
  const out: string[] = [];
  for (const ref of [`refs/heads/${names.base}`, `refs/remotes/${names.remote}/${names.base}`]) {
    const at = refCommit(root, ref);
    if (!at || at === verified || git(root, ["merge-base", "--is-ancestor", at, verified]) !== undefined) continue;
    const ahead = commitsBetween(root, verified, at);
    out.push(`${ref} moved to ${at.slice(0, 7)}, past ${verified.slice(0, 7)}${ahead.length ? ` (${ahead.join("; ")})` : ""}`);
  }
  return out.length ? out.join(". ") : undefined;
}
