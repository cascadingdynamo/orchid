import { forgeNamingProblem, type ForgeSetting } from "../forge/forge.js";
import type { PullRequests } from "../forge/pulls.js";
import { spawnGit } from "../git/daemon-git.js";
import { commitAt, commits, isAncestor } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { LINE_BREAK } from "../text/lines.js";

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
 *   refuses that step and says what is ahead; it never moves local main or the owner's work back,
 *   and changes no file or config. Whoever moved main (the owner, or the orchestrator for its own
 *   state) resets it. History checks see only real commits: daemon git runs with replace refs and
 *   grafts off (REAL_HISTORY_ENV in src/git/daemon-git.ts).
 *
 * The last head verified this way is kept in the ledger (`base.verified`), which agents cannot
 * write under the sandbox: the orchestrator's place starts from it.
 */

type Config = { github?: { repo: string }; forge?: ForgeSetting; merge?: { base?: string; requirePr?: boolean }; release?: { remote?: string; branch?: string } };

export interface BaseNames {
  base: string;
  remote: string;
}

export const baseNames = (config: Config): BaseNames => ({ base: baseOf(config), remote: remoteOf(config) });

const VERIFIED = "base.verified";
const PROBLEM = "base.problem";

/**
 * A fetch of the base. Its outcome is judged by whether the commit is here afterwards (hasCommit),
 * never by how git ended, so its exit is not read.
 */
function fetch(root: string, args: string[]): void {
  spawnGit(["-C", root, "fetch", ...args], { cwd: root, stdio: "ignore", timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}

/** Whether the commit `sha` is here, by its own name. A commit git can't read counts as not here, which the callers report. */
const hasCommit = (root: string, sha: string) => {
  const at = commitAt(root, sha);
  return at.ok && at.out === sha;
};

/** The base branch's head on the forge, or why it cannot be known. */
export async function realBase(root: string, config: Config, pulls: PullRequests): Promise<{ sha: string } | { problem: string }> {
  const { base } = baseNames(config);
  const naming = forgeNamingProblem(root, config);
  if (naming) return { problem: `Orchid can't read where ${base} really is: ${naming}.` };
  let sha: string | undefined;
  try {
    sha = await pulls.branchHead(base);
  } catch (err) {
    return { problem: `Orchid can't read where ${base} really is: asking the forge failed (${String((err as Error).message ?? err).split(LINE_BREAK)[0]}).` };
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
  fetch(root, ["-q", "--no-tags", "--refmap=", names.remote, `refs/heads/${names.base}`]);
  if (!hasCommit(root, sha)) fetch(root, ["-q", "--no-tags", "--refmap=", names.remote, sha]);
  if (!hasCommit(root, sha)) return `the forge says ${names.base} is at ${sha.slice(0, 7)}, and fetching that commit from ${names.remote} did not bring it here`;
  return undefined;
}

/** One line per commit in `from..to`, newest first, at most `max`. Only words in a refusal: when git can't list them, that line says so. */
function commitsBetween(root: string, from: string, to: string, max = 5): string[] {
  const listed = commits(root, from, to, { max: max + 1 });
  if (!listed.ok) return [`(the commits can't be listed: ${listed.why})`];
  const lines = listed.out.map((c) => `${c.sha.slice(0, 7)} ${c.body.split(LINE_BREAK)[0]}`);
  return lines.length > max ? [...lines.slice(0, max), "..."] : lines;
}

/**
 * Why the main repository's base refs are not where the forge has the base, or undefined when each
 * is the real head or behind it. `real` must be here (haveCommit). It only reads.
 */
export function baseProblem(root: string, names: BaseNames, real: string, o: { localLanding?: boolean } = {}): string | undefined {
  if (!hasCommit(root, real)) return `Orchid doesn't have the commit the forge says ${names.base} is at (${real.slice(0, 7)}), so it can't tell whether ${names.base} here is on it`;
  const out: string[] = [];
  for (const ref of [`refs/heads/${names.base}`, `refs/remotes/${names.remote}/${names.base}`]) {
    // A ref is fine only when git confirms it is absent, the real head, or behind it: one git can't read is a problem (#322).
    const read = commitAt(root, ref);
    if (!read.ok) {
      out.push(`${ref} can't be read (${read.why})`);
      continue;
    }
    const at = read.out;
    if (!at || at === real) continue;
    const behind = isAncestor(root, at, real);
    if (!behind.ok) {
      out.push(`Orchid can't tell whether ${ref} (${at.slice(0, 7)}) is on the forge's ${names.base} (${behind.why})`);
      continue;
    }
    if (behind.out) continue;
    const ahead = commitsBetween(root, real, at);
    out.push(`${ref} is at ${at.slice(0, 7)}, which is not on the forge's ${names.base} (${real.slice(0, 7)})${ahead.length ? `; it has ${ahead.join("; ")}` : ""}`);
  }
  if (!out.length) return undefined;
  // Without PRs streams land on local main, so main ahead of the forge is landed work: it goes up,
  // never back (a reset would throw it away).
  if (o.localLanding) return `${out.join(". ")}. Streams land on local ${names.base} here without PRs, so this is landed work the forge doesn't have yet. Orchid won't sync, release or start streams until it is on the forge: push ${names.base} to the forge (git push ${names.remote} ${names.base}). Orchid never moves local ${names.base} or your work back itself`;
  return `${out.join(". ")}. Orchid won't land, merge, sync, release or start streams until this is resolved: reset it to the forge's ${names.base} (git fetch ${names.remote} ${names.base}, then move the ref to ${real.slice(0, 7)}), or land that work through a PR. Orchid never moves local main or your work back itself`;
}

/** Whether local `base` is where Orchid's own last merge put it (src/streams/local-land.ts): landed work, whatever the config says. */
function landedHere(root: string, base: string, ledger?: Ledger): boolean {
  const commit = ledger?.listEvents({ kind: "stream.merged_locally", limit: 100_000 }).at(-1)?.payload.commit;
  const at = commit ? commitAt(root, `refs/heads/${base}`) : undefined;
  return !!at?.ok && at.out === commit;
}

/**
 * The base's real head, fetched and checked against the main repository, before Orchid starts from
 * or publishes main. Records it as the last verified head. `{ problem }` means: refuse the step.
 */
export async function verifiedBase(root: string, config: Config, pulls: PullRequests, ledger?: Ledger): Promise<{ sha: string } | { problem: string; kind: string }> {
  const names = baseNames(config);
  const real = await realBase(root, config, pulls);
  let problem: string | undefined;
  // What sort of problem, without the details that change from one check to the next (an HTTP
  // code, the forge's head): the forge unread, its commit not here, or which refs are ahead.
  let kind = "unreachable";
  if ("problem" in real) problem = real.problem;
  else {
    const missing = haveCommit(root, names, real.sha);
    problem = missing ? `Orchid can't check ${names.base}: ${missing}` : baseProblem(root, names, real.sha, { localLanding: config.merge?.requirePr === false || landedHere(root, names.base, ledger) });
    kind = missing ? "unknown" : `ahead:${[...(problem ?? "").matchAll(/(refs\/\S+) is at/g)].map((m) => m[1]).join(",")}`;
  }
  if (problem) {
    problem = problem.endsWith(".") ? problem : `${problem}.`;
    // One event per kind of problem, not one per check (the land pass checks every few minutes).
    if (ledger && ledger.getSetting(PROBLEM) !== kind) {
      ledger.setSetting(PROBLEM, kind);
      ledger.logEvent("authority.base_ahead", { base: names.base, real: "sha" in real ? real.sha : null, problem }, "supervisor");
    }
    return { problem, kind };
  }
  if (ledger?.getSetting(PROBLEM)) ledger.setSetting(PROBLEM, "");
  ledger?.setSetting(VERIFIED, (real as { sha: string }).sha);
  return real as { sha: string };
}

/** The base head Orchid last verified with the forge, if any. */
export function lastVerified(ledger: Ledger): string | undefined {
  const sha = ledger.getSetting(VERIFIED);
  return sha && /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

