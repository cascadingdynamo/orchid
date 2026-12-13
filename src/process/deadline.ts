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
