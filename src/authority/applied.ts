import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The owner decisions this process applied, so the daemon's watch (watch.ts) can tell them from
 * forged ones. The ledger is a file any process of the owner's user can write, so a row that says
 * "the owner answered" proves nothing; what the daemon wrote itself, in its own memory, does.
 * Every owner-attributed ledger write notes itself here (src/ledger/ledger.ts); the watch takes
 * the notes, and treats a change nobody here noted as forged.
 *
 * A Discord handler runs inside `withOwnerInteraction`, so what it writes is tied to the Discord
 * interaction that asked for it (the ledger event `authority.owner_applied` names it).
 */

export interface OwnerInteraction {
  /** The Discord interaction, message or vote id. */
  id: string;
  /** What the owner did: "button", "select", "form", "command", "message", "vote", "reaction". */
  via: string;
}

const current = new AsyncLocalStorage<OwnerInteraction>();
/** Per ledger file, the owner writes made here and not yet taken by its watch ("question:5", "setting:idle", "event:12"), with the check they belong to. */
const notes = new Map<string, Map<string, { by: OwnerInteraction | null; round: number }>>();
const rounds = new Map<string, number>();

export function withOwnerInteraction<T>(interaction: OwnerInteraction, run: () => T): T {
  return current.run(interaction, run);
}

export function ownerInteraction(): OwnerInteraction | undefined {
  return current.getStore();
}

/**
 * The daemon carries out an agent's `orchid` command in its own process (src/daemon/rpc.ts). What
 * that command writes is the agent's, never the daemon's own: it is not noted, so the watch judges
 * it exactly as it would if the agent had run the command in its own shell.
 */
const agentCall = new AsyncLocalStorage<true>();

export function asAgentCall<T>(run: () => T): T {
  // Never inside a Discord interaction either: none of the owner's grants carry into it.
  return current.exit(() => agentCall.run(true, run));
}

/** Whether the daemon is carrying out an agent's command right now (src/daemon/agent-call.ts). */
export function inAgentCall(): boolean {
  return agentCall.getStore() === true;
}

/** Note an owner-attributed write to `ledger` made in this process. A no-op unless a watch runs for that ledger here. */
export function noteOwnerWrite(ledger: string, key: string): OwnerInteraction | null | undefined {
  const mine = notes.get(ledger);
  if (!mine || agentCall.getStore()) return undefined;
  const by = current.getStore() ?? null;
  mine.set(key, { by, round: rounds.get(ledger) ?? 0 });
  return by;
}

/** Whether this process made the write at `key`, consuming the note. */
export function takeOwnerWrite(ledger: string, key: string): boolean {
  return notes.get(ledger)?.delete(key) ?? false;
}

/**
 * A watch's check begins: notes from before the previous check are dropped (one left over would
 * let a later forged write to the same key through), and later notes belong to the next one.
 */
export function nextRound(ledger: string): void {
  const round = (rounds.get(ledger) ?? 0) + 1;
  rounds.set(ledger, round);
  const mine = notes.get(ledger);
  for (const [k, n] of mine ?? []) if (n.round < round - 1) mine!.delete(k);
}

/** A watch starts or stops for `ledger` in this process; notes are kept only while one runs. */
export function watching(ledger: string, on: boolean): void {
  if (on) notes.set(ledger, notes.get(ledger) ?? new Map());
  else notes.delete(ledger);
}

/**
 * Ledger settings only the owner changes: Idle, the owner's Resume outside working hours (#415),
 * the pause, spending freely (#232), the hosts agents may reach (#596), the purpose, the release goals, the owner's
 * yes to a merge (`land.approved:<stream>`, src/streams/local-land.ts, #609), and the owner's applied
 * answers about the intent (`intent:<kind>`, src/direction/intent.ts). The daemon's watch puts
 * back any write to them it did not make itself. The intent keys are here with the purpose they
 * record (#495): a forged `intent:purpose` left in place would mark the owner's answer as applied
 * for good, so the daemon's pass would never apply the real one after the watch put the purpose back.
 */
export const OWNER_SETTINGS = ["idle", "idle.hours.override", "paused", "usage.free", "purpose", "network.hosts"] as const;

export function isOwnerSetting(key: string): boolean {
  return (OWNER_SETTINGS as readonly string[]).includes(key) || key.startsWith("goal:") || key.startsWith("intent:") || key.startsWith("land.approved:");
}

/** Where the plan's pieces are kept (src/direction/plan-pieces.ts): `piece:<id>`. */
export const PIECE_PREFIX = "piece:";

/**
 * Whether a plan piece's row records the owner's decision on it: accepted or dropped. Only the
 * owner's answer settles a piece (applyPieces, for the owner's authority only); agents draft pieces
 * and can never write a settled one (refuseTaken). So a piece moving into or out of a settled
 * status is an owner decision, which the daemon's watch puts back unless it made it (#507): a forged
 * Accept left in place would mark the owner's answer as applied for good once the watch put the
 * goal back, and the owner's real Accept would never apply.
 */
export function isOwnerPiece(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    const status = (JSON.parse(value) as { status?: unknown }).status;
    return status === "accepted" || status === "dropped";
  } catch {
    // Unreadable: not a piece anyone settled, and nothing applyPieces would act on.
    return false;
  }
}

/** The actor label only the daemon writes, for what the owner did in Discord. */
export const DISCORD_OWNER_LABEL = "owner (Discord)";

/** The event a gate writes when it first acts on an owner's answer (src/ledger/answers.ts). */
export const ANSWER_USED_EVENT = "owner.answer_used";

/**
 * Events that claim to be the owner's Discord decisions, the daemon's record of one, an owner-only
 * action (`owner.action`, written by the CLI as it acts) or a gate acting on an owner's answer.
 */
export function isOwnerEvent(kind: string, actor: string): boolean {
  return actor === DISCORD_OWNER_LABEL || kind === "authority.owner_applied" || kind.startsWith("owner.");
}

/** An owner setting as the owner knows it, for the Idle label and the alert's first words. */
export function plainSetting(key: string): string {
  const named: Record<string, string> = {
    purpose: "the project's purpose",
    "intent:purpose": "your answer about the purpose",
    "intent:release": "your answer about the next release",
    "intent:out-of-scope": "your answer about what is out of scope",
    idle: "Idle",
    "idle.hours.override": "your Resume outside working hours",
    paused: "the pause",
    "usage.free": "spending freely",
    "network.hosts": "the sites agents may reach",
  };
  if (named[key]) return named[key]!;
  if (key.startsWith("land.approved:")) return `your yes to merging ${key.slice("land.approved:".length)}`;
  if (key.startsWith("goal:")) return `the release goal "${key.slice("goal:".length)}"`;
  if (key.startsWith("intent:preference:")) return "your standing preferences";
  if (key.startsWith(`${PIECE_PREFIX}goal/`)) return `your answer about the goal "${key.slice(`${PIECE_PREFIX}goal/`.length)}"`;
  if (key.startsWith(`${PIECE_PREFIX}task/`)) return `your answer about the task ${key.slice(`${PIECE_PREFIX}task/`.length)}`;
  return "an owner setting";
}

/** Both plan apply and the daemon record "approvals" when they use the owner's answer. */
export function decisionSource(value: { set_by: string; set_at: string }): string {
  const source = value.set_by === "approvals" ? "from your answer"
    : value.set_by === DISCORD_OWNER_LABEL ? "set by you in Discord"
    : value.set_by === "owner" ? "set by you" : "recorded";
  return `(${source}, ${value.set_at.slice(0, 10)})`;
}
