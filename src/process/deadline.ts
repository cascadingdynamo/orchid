/**
 * How long Orchid's start waits on one call that leaves the process (#526): Discord's login and
 * ready event, the forge's CLI reading where main is. A network stall or a stuck `gh` made
 * `orchid supervise` hang at start with no message; past this the start says what did not answer
 * and goes on without it (no Discord; main not verified, so nothing lands until a later check).
 */
export const START_DEADLINE_MS = 30_000;

let startDeadline = START_DEADLINE_MS;

/** The start's deadline, now. */
export const startDeadlineMs = (): number => startDeadline;

/** For tests: a shorter start deadline, until the returned function puts it back. */
export function setStartDeadline(ms: number): () => void {
  const was = startDeadline;
  startDeadline = ms;
  return () => {
    startDeadline = was;
  };
}

/**
 * How long a background pass waits on one forge call (#686): the issue sync, the land pass, releases,
 * branch upkeep. A hung `gh` there kept the pass's busy flag set, so it never ran again. Longer than
 * the start's: a paginated `gh issue list` on a big repository, or a merge, can take minutes.
 */
export const PASS_DEADLINE_MS = 5 * 60_000;

let passDeadline = PASS_DEADLINE_MS;

/** A background pass's deadline per forge call, now. */
export const passDeadlineMs = (): number => passDeadline;

/** For tests: a shorter pass deadline, until the returned function puts it back. */
export function setPassDeadline(ms: number): () => void {
  const was = passDeadline;
  passDeadline = ms;
  return () => {
    passDeadline = was;
  };
}

/** The plain words for a call that ran out of time: `<what> did not answer within <n>s`. */
export const noAnswer = (what: string, ms: number): string => `${what} did not answer within ${ms / 1000}s`;

/** A call that ran out of time, as opposed to one that failed. */
export class DeadlineError extends Error {}

/** `work`'s answer, or a DeadlineError naming `what` once `ms` pass without one. */
export function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(noAnswer(what, ms))), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The ledger setting that says why the running daemon started without Discord, for `orchid status` (#526). */
export const DISCORD_SKIPPED_KEY = "discord.skipped";
