import { AsyncLocalStorage } from "node:async_hooks";
import type { Actor } from "./actor.js";

/**
 * The one list of what only the owner may do. Every CLI command, Discord path and ledger write
 * that does one of these asks `ownerOnlyProblem` (or `requireOwner`) with its id, so a new path to
 * the same power cannot forget the check: an independent review of PR #88 found the owner-only
 * guarantees bypassable because each command carried its own copy of the check, and some had
 * none (`orchid question answer`). To add one: add an entry and call `requireOwner` with its id.
 */
export const OWNER_ONLY = {
  /** Answering a question: approvals, overrides and polls all go through answers. */
  "question.answer": "Only the owner answers questions: they answer in #inbox (or in their own terminal).",
  /** --force past a gate (task moves, stream open over the cap, a merge past pr_links). */
  force: "--force is for the owner, not for agents.",
  "task.promote": "Only the owner promotes inbox items. Its inbox card already offers Promote, so do not ask about it; carry on with other work.",
  /** An agent's task goes to the inbox (or planned, for roadmap work); it never picks its own status. */
  "task.status": "Agents do not choose a new task's status: leave out --status (or pass --status inbox). The owner promotes inbox work.",
  /** Recording a stream as merged by hand, instead of `orchid stream merge`. */
  "stream.merged": "Only the owner records a stream as merged. Merge it with `orchid stream merge <name>`, or ask for it as an owner action.",
  "stream.not-now": "Only the owner says Not now to a stream.",
  /** A task's kind once work on it started, or once a spike has its finding (#136): changing it then could skip production gates. */
  "task.kind": "Only the owner changes the kind of a task that has started, was admitted to planned work on proof of a failure, or is a spike that has its finding or has finished. If your work needs it, ask with `orchid question ask`.",
  /** The milestone or roadmap section of a task admitted to planned work on proof of a failure (#286 D2): admission read them. */
  "task.admitted": "Only the owner changes the milestone, roadmap section or stream of a task admitted to planned work on proof of a failure. If your work needs it, ask with `orchid question ask`.",
  /** Reopening a spike stream (#136): a finished spike is dropped by design. */
  "stream.reopen-spike": "Only the owner reopens a spike stream. If your work needs it, ask with `orchid question ask`.",
  idle: "Only the owner turns Idle on or off. If your work needs it, ask with `orchid question ask`.",
  /** `orchid pause` and `orchid resume`, as /orchid pause and /orchid resume do in Discord (#120). */
  pause: "Only the owner pauses or resumes Orchid. If your work needs it, ask with `orchid question ask`.",
  release: "Agents do not cut releases. Ask the owner, or preview with orchid release next.",
  "adopt.apply": "Only the owner applies the adoption drafts.",
  "bug.wontfix": "Only the owner closes a bug as won't fix.",
  "archive.now": "--now is for the owner. If your work needs it, ask with `orchid question ask`.",
  sandbox: "Choosing a sandbox is for the owner. If your work needs it, ask with `orchid question ask`.",
  /** "Spend freely until the reset" and back to paced (#232): `orchid usage`, /orchid usage. */
  "usage.free": "Only the owner turns spending freely on or off. If your work needs it, ask with `orchid question ask`.",
  /** `orchid network allow|remove`: the hosts agents' commands may reach (#596). */
  network: "Only the owner lets agents reach another site. If your work needs it, ask with `orchid question ask`. The question must be an action: `--type action --run \"network allow <host>\"`.",
  "skills.toggle": "Turning skills on or off is for the owner. If your work needs it, ask with `orchid question ask`.",
  /** Restoring files or refs from an undo point or a snapshot (src/authority/backup.ts). */
  undo: "Only the owner restores from an undo point or a snapshot. If your work needs it, ask with `orchid question ask`.",
  /** A one-time dashboard link: its cookie lets the page act as the owner (src/dashboard.ts). */
  "dashboard.link": "Only the owner gets a dashboard link. If your work needs it, ask with `orchid question ask`.",
  /** `orchid agent register --review`, `--verify` and `--reproduce`: the orchestrator may too (src/authority/review-gate.ts); a worker never registers the checker of its own work. */
  "review.register": "Only the owner or the orchestrator registers a checking agent (a blind reviewer, verifier or reproducer); a worker never does.",
  /** `orchid agent update --session/--worktree`: who an agent is to `actor`. The orchestrator may too (review-gate.ts); a worker never re-points an agent, its own included. */
  "agent.identity": "Only the owner or the orchestrator changes an agent's session or worktree; a worker reports its status and summary only.",
  /** Recording a blind review (`orchid review finding` and `done`) as the owner, not as its registered reviewer (src/streams/blind-review.ts). */
  "review.record": "Only a registered reviewer or the owner records a blind review.",
  /** The keys in OWNER_CONFIG_KEYS (paths.ts): gates, actors, attribution, questions, idle, permissions, the agent sandbox, backups, the forge and the base branch, merge.requirePr and merge.requiredChecks, what Orchid may spend (maxStreams, lanes, usage, allowApiBilling, apiBudget), the models sessions run on (model, models), the generated paths a merge rebuilds (generated), which file is the roadmap (roadmap, #343), and roleNote (#424). */
  config: "Changing gates, actors, attribution, questions, idle, permissions, agentSandbox, backups, github, forge, merge.base, merge.requirePr, merge.requiredChecks, release.remote/branch, maxStreams, lanes, usage, allowApiBilling, apiBudget, model, models, generated, roadmap or roleNote in orchid.config.json is for the owner. If your work needs it, ask with `orchid question ask`.",
} as const;

export type OwnerOnlyAction = keyof typeof OWNER_ONLY;

/**
 * An owner-only command from a terminal while a supervisor runs: it does not act, the CLI asks the
 * owner in Discord instead (src/authority/confirm.ts).
 */
export class ConfirmInDiscord extends Error {
  constructor(readonly action: OwnerOnlyAction) {
    super(`${OWNER_ONLY[action]} While Orchid runs agents here, a terminal command acts for the owner only once they confirm it in Discord.`);
    this.name = "ConfirmInDiscord";
  }
}

/** Why `who` may not do `action`, or undefined when they may. */
export function ownerOnlyProblem(who: Actor, action: OwnerOnlyAction): string | undefined {
  return who.kind === "owner" ? undefined : OWNER_ONLY[action];
}

/**
 * Where an allowed owner-only action is recorded. The CLI records each one as an `owner.action`
 * event before it acts, so the daemon's watch (watch.ts) can tell an owner action it authorized
 * (its own process, from Discord) from one taken by a shell that only looked like the owner.
 */
const actionLog = new AsyncLocalStorage<(action: OwnerOnlyAction) => void>();

export function withOwnerActionLog<T>(record: (action: OwnerOnlyAction) => void, run: () => T): T {
  return actionLog.run(record, run);
}

/** The event kind every allowed owner-only action is recorded under. */
export const OWNER_ACTION_EVENT = "owner.action";

/** Throw the action's refusal unless `who` is the owner; record it when they are. */
export function requireOwner(who: Actor, action: OwnerOnlyAction): void {
  if (who.kind === "unconfirmed") throw new ConfirmInDiscord(action);
  const problem = ownerOnlyProblem(who, action);
  if (problem) throw new Error(problem);
  actionLog.getStore()?.(action);
}

/** Why a caller that is not the owner applies no owner decision (#495). */
export const OWNER_DECISIONS_REFUSED = "Only the owner's answers, applied by Orchid itself or in the owner's own terminal, set the purpose, release goals, plan and standing preferences.";

/**
 * Owner decisions (the purpose, release goals, the owner's answers about the intent and the plan
 * pieces) are written only for a caller whose authority is the owner's, proven by that caller: the
 * daemon's own approvals pass, which runs in the daemon's process and passes OWNER (each write is
 * noted there for the watch, applied.ts), or the owner's own terminal with no supervisor running
 * (actor() gives "owner"). The function that writes them never asserts it for whoever called it:
 * `orchid plan apply` once did, so an agent's call set the purpose as the owner's (#495, class:
 * owner authority asserted by the callee instead of proven by the caller). Throws for anyone else,
 * before anything is read or written.
 */
export function requireOwnerDecision(caller: Actor): void {
  if (caller.kind !== "owner") throw new Error(OWNER_DECISIONS_REFUSED);
}
