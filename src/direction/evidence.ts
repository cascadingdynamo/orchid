import { bugHits } from "../bugs/bugs.js";
import { mixedResults } from "../bugs/mixed.js";
import { isAncestor as gateIsAncestor } from "../git/gate-read.js";
import type { Ledger, Run } from "../ledger/ledger.js";
import { baseHead, remoteOf, type baseOf } from "../streams/landed.js";

/**
 * The one rule for what proves a failure (#286 D2, #317 class 5, #314): whether a failed run is
 * real red CI on the stream's own work. Every path that admits work or accepts bug
 * proof calls `failureEvidence` here, and nothing else reads a run as proof (a guard test holds
 * this).
 *
 * Anything that runs in the agent's own shell is the agent's to shape: the exit code comes back
 * over the daemon's exec RPC from the agent's side (a hang-up, a hand-written client, an
 * environment variable, an ignored file, an old checkout can each make it fail). So a local run,
 * even of a configured check on a clean tree, proves nothing. What counts:
 *
 * - a forge CI run Orchid fetched itself: `orchid ci sync` asked the forge for the checks on a
 *   full commit id, every check in the forge's answer named that commit, and it read the conclusion
 *   from that answer; only that call site marks the run (`markForgeRun`). A `ci` run without the mark, whatever its command or log, is not one.
 *
 * And always:
 *
 * - the run failed, on a known commit, and the same checks on that commit did not also pass;
 * - the run's stream is the stream the proof is for (the parent task's, for a follow-up);
 * - the commit is in that stream's branch and not on the default branch, so it is the stream's own
 *   work, not an old or unrelated red commit.
 *
 * A failure Orchid reproduces itself (the verifier, or an Orchid-run check in a clean checkout of
 * the stream's commit with Orchid's own environment) would count too; until that exists, a task
 * whose only proof is a local run goes to the inbox and the owner decides.
 */

/** Where the git facts come from: the main checkout, and the config that names its remote and default branch. */
export interface EvidenceContext {
  root: string;
  config: Parameters<typeof baseOf>[0] & Parameters<typeof remoteOf>[0];
  /** Git's answers, kept (rememberGit): asked before a write lock is taken, then read inside it. */
  git?: GitAnswers;
}

/**
 * Git's answers to the rule's questions, kept so the rule can run again inside a write transaction
 * without running git while the ledger's write lock is held (admit.ts fileTask). Once `sealed`, a
 * question not asked before is answered "cannot tell", which proves nothing: the facts changed
 * between the two runs, and the task waits for the owner rather than holding the lock across git.
 */
export interface GitAnswers {
  answers: Map<string, unknown>;
  sealed: boolean;
}

/** `ctx` with a fresh store of git's answers (GitAnswers). */
export function rememberGit(ctx: EvidenceContext): EvidenceContext & { git: GitAnswers } {
  return { ...ctx, git: { answers: new Map(), sealed: false } };
}

function askGit<T>(ctx: EvidenceContext, key: string, ask: () => T, cannotTell: T): T {
  const kept = ctx.git;
  if (!kept) return ask();
  if (kept.answers.has(key)) return kept.answers.get(key) as T;
  if (kept.sealed) return cannotTell;
  const answer = ask();
  kept.answers.set(key, answer);
  return answer;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const forgeKey = (runId: number) => `run.forge:${runId}`;

/** What `orchid ci sync` saw: the conclusion came from the forge, for this commit, recorded under this stream. */
interface ForgeMark {
  sha: string;
  stream: string | null;
}

/**
 * Mark a `ci` run as one Orchid read from the forge itself. Only `orchid ci sync` calls this, after
 * it asked the forge about the full commit `sha` and every check the forge returned named that commit.
 */
export function markForgeRun(ledger: Ledger, run: Pick<Run, "id" | "stream_id">, sha: string): void {
  if (!FULL_SHA.test(sha)) throw new Error(`A forge run is marked only for a full commit id, not "${sha}".`);
  ledger.setSetting(forgeKey(run.id), JSON.stringify({ sha, stream: run.stream_id } satisfies ForgeMark));
}

function forgeMark(ledger: Ledger, runId: number): ForgeMark | undefined {
  try {
    const m = JSON.parse(ledger.getSetting(forgeKey(runId)) ?? "null") as ForgeMark | null;
    return m && typeof m.sha === "string" ? m : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `orchid ci sync` recorded run `r` from the forge's own answer (a run merely shaped like one is not). */
export function isForgeRun(ledger: Ledger, r: Pick<Run, "id" | "kind" | "commit_sha">): boolean {
  return r.kind === "ci" && !!r.commit_sha && forgeMark(ledger, r.id)?.sha === r.commit_sha;
}

function isAncestor(ctx: EvidenceContext, cwd: string, sha: string, ref: string): boolean | undefined {
  return askGit(
    ctx,
    `ancestor\0${cwd}\0${sha}\0${ref}`,
    () => {
      // Through gate-read: "not on it" only where git proved it, never from a failed read (#322 review).
      const r = gateIsAncestor(cwd, sha, ref);
      return r.ok ? r.out : undefined;
    },
    undefined,
  );
}

/**
 * Whether `sha` is in the stream's branch: the copy brought back to the main checkout, the forge's
 * copy last fetched, or the stream's own place (read through Orchid's mirror of it).
 */
function onStreamBranch(ctx: EvidenceContext, ledger: Ledger, streamId: string, sha: string): boolean {
  const stream = ledger.getStream(streamId);
  if (!stream?.branch) return false;
  if (isAncestor(ctx, ctx.root, sha, `refs/heads/${stream.branch}`)) return true;
  if (isAncestor(ctx, ctx.root, sha, `refs/remotes/${remoteOf(ctx.config)}/${stream.branch}`)) return true;
  return !!stream.worktree && isAncestor(ctx, stream.worktree, sha, `refs/heads/${stream.branch}`) === true;
}

/** Whether `sha` is on the default branch already; yes when this checkout cannot tell, so an unknown base proves nothing. */
function onBase(ctx: EvidenceContext, sha: string): boolean {
  const base = askGit(ctx, "base", () => baseHead(ctx.root, ctx.config), undefined);
  return !base || isAncestor(ctx, ctx.root, sha, base) !== false;
}

/**
 * The one hint for a red commit whose run another stream holds (#317): it names that stream and the
 * owner's way to count the failure for `stream`. A run's stream is never moved by an agent; the
 * owner promotes the task instead, which needs no proof.
 */
export function recordedUnder(r: Pick<Run, "id" | "stream_id">, stream: string): string {
  return `this commit's failure is recorded under ${r.stream_id ? `stream ${r.stream_id}'s` : "no stream's"} run #${r.id}, not stream ${stream}'s; only the owner can count it for stream ${stream}, by promoting the task (orchid task promote <task>)`;
}

/**
 * Why run `r` does not prove a failure in stream `stream`'s work, or undefined when it does. This
 * is the one rule: see the comment at the top of this file.
 */
export function whyNotEvidence(ledger: Ledger, ctx: EvidenceContext, r: Run, stream: string | null | undefined): string | undefined {
  if (r.exit_code === null || r.exit_code === 0) return `run ${r.id} did not fail (exit ${r.exit_code ?? "unfinished"})`;
  const mark = r.kind === "ci" ? forgeMark(ledger, r.id) : undefined;
  if (!mark) return `run ${r.id} ran in an agent's shell, so the agent could have made it fail; only CI Orchid read from the forge (orchid ci sync) proves a failure`;
  if (!r.commit_sha || mark.sha !== r.commit_sha || !FULL_SHA.test(r.commit_sha)) return `run ${r.id} names no commit the forge reported`;
  if (!stream) return `run ${r.id} is not from a stream`;
  if (r.stream_id !== stream || mark.stream !== stream) return recordedUnder(r, stream);
  if (!onStreamBranch(ctx, ledger, stream, r.commit_sha)) return `run ${r.id}'s commit ${r.commit_sha.slice(0, 10)} is not in stream ${stream}'s branch`;
  if (onBase(ctx, r.commit_sha)) return `run ${r.id}'s commit ${r.commit_sha.slice(0, 10)} is on the default branch already, so it is not stream ${stream}'s own work`;
  if (mixedResults(ledger, r)) return `run ${r.id} does not prove a failure alone: the same checks on that commit also passed`;
  return undefined;
}

/**
 * What a proving run is evidence of: its red commit. Every run on the same commit is the same
 * evidence, whichever task, sync or stream recorded it (#317: one red commit synced as no task, as
 * P1 and as P2 made three runs; relabelled under a second stream it made two claims). Admission
 * claims this, never a run id; that the run's stream is the parent's is checked by whyNotEvidence.
 */
export function evidenceIdentity(r: Pick<Run, "commit_sha">): string {
  return r.commit_sha ?? "";
}

/** The forge runs `orchid ci sync` recorded on `sha`, under any task or stream, oldest first. */
export function forgeRunsOn(ledger: Ledger, sha: string): Run[] {
  return ledger.runsOnCommit(sha).filter((r) => isForgeRun(ledger, r));
}

/** A failed run for people: "CI failed on 1a2b3c4 (run #42)", or "`npm test` failed on ..." for any other run. */
export function describeFailure(r: Run): string {
  const what = r.kind === "ci" ? "CI" : `\`${r.command.trim()}\``;
  return `${what} failed on ${r.commit_sha ? r.commit_sha.slice(0, 7) : "an unknown commit"} (run #${r.id})`;
}

/** What a bug proof reference (`run:<id>` or `bug#<n>`) shows about stream `stream`'s work. */
export type FailureProof =
  /** It proves a failure: the run(s) that show it, newest last. */
  | { proven: true; runs: Run[]; evidence: string }
  /** A real failure was recorded, but not real red CI on the stream's own work: the owner decides. */
  | { proven: false; failed: true; why: string; repro?: string; observed?: string }
  /** No failure at all: no such run, a run that passed, a bug class with no hits (`why`), or no run or bug named (`why` empty). */
  | { proven: false; failed: false; why: string };

/**
 * Whether proof reference `ref` (`run:<id>` or `bug#<n>`) proves a failure in stream `stream`'s
 * work. `stream` undefined means the run's own stream. A bug class counts through its hits' runs,
 * each judged by the same rule (whyNotEvidence).
 */
export function failureEvidence(ledger: Ledger, ctx: EvidenceContext | undefined, ref: string, stream?: string | null): FailureProof {
  const judge = (r: Run) => (ctx ? whyNotEvidence(ledger, ctx, r, stream === undefined ? r.stream_id : stream) : "Orchid cannot check the commit here");
  const run = /^run:(\d+)$/.exec(ref);
  if (run) {
    const r = ledger.getRun(Number(run[1]));
    if (!r) return { proven: false, failed: false, why: `run ${run[1]} does not exist` };
    if (r.exit_code === null || r.exit_code === 0) return { proven: false, failed: false, why: `run ${run[1]} did not fail (exit ${r.exit_code ?? "unfinished"})` };
    const why = judge(r);
    if (!why) return { proven: true, runs: [r], evidence: describeFailure(r) };
    return { proven: false, failed: true, why, repro: r.command, observed: `exit ${r.exit_code}${r.log_path ? `, log ${r.log_path}` : ""}` };
  }
  const bug = /^bug#(\d+)$/.exec(ref);
  if (bug) {
    const hits = bugHits(ledger, Number(bug[1])).filter((h) => !h.flaky);
    const runs = hits.flatMap((h) => {
      const r = h.run_id === null ? undefined : ledger.getRun(h.run_id);
      return r ? [r] : [];
    });
    const proving = runs.filter((r) => !judge(r));
    if (proving.length) return { proven: true, runs: proving, evidence: `bug #${bug[1]}, ${proving.length} hit${proving.length === 1 ? "" : "s"}: ${describeFailure(proving.at(-1)!)}` };
    // An agent's own report (`orchid bug`) is its word, not a recorded failure: a note, as before.
    const real = hits.filter((h) => h.run_id !== null || h.source !== "agent");
    if (!real.length) return { proven: false, failed: false, why: `bug #${bug[1]} has no real hits` };
    return { proven: false, failed: true, why: `bug #${bug[1]} has ${real.length} hit${real.length === 1 ? "" : "s"}, none from CI Orchid read from the forge on the stream's own commits` };
  }
  return { proven: false, failed: false, why: "" };
}
