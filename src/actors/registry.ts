import type { Ledger } from "../ledger/ledger.js";
import { HOURS, idleState, ROADMAP_DONE, type IdleConfig } from "./idle.js";
import { isPaused } from "./pause.js";

/**
 * Every part of Orchid that acts without the orchestrator or the owner deciding in the moment.
 * Each one registers here, and each run goes through `actorRuns` (its switch, and Idle for
 * development) and leaves its result through `trace`. Adding an actor: add an entry, wrap its
 * entry point with `actorRuns`, trace what it did, and list it in docs/guide/operations.md and
 * configuration.md (a test checks both name every actor).
 */

/** Development actors make or ship work and stop in Idle; plumbing keeps Orchid itself running. */
export type ActorKind = "development" | "plumbing";
/**
 * Where an actor's trace lines go. `activity`: a line in #activity, batched. `ledger`: an event
 * only, because the actor's result already shows elsewhere (an alert, a question, the board),
 * and one event gets one notice.
 */
export type TraceMode = "activity" | "ledger";

export interface ActorSpec {
  name: string;
  /** How trace lines name it. */
  label: string;
  kind: ActorKind;
  trace: TraceMode;
  /** How often it runs, for the docs and `orchid actors`. */
  every: string;
  /** What it does, in one plain line. */
  does: string;
  /** What turning its switch off changes. */
  off: string;
  /** A safety rule, not a convenience: always on, and its switch cannot be set to false. */
  safety?: boolean;
}

export const ACTORS = [
  { name: "githubSync", label: "issue sync", kind: "plumbing", trace: "activity", every: "every github.syncMinutes (5)", does: "Syncs forge issues, milestones and the Projects board with the ledger.", off: "No sync; `orchid issues sync` still runs it by hand." },
  { name: "autoLand", label: "auto-land", kind: "development", trace: "activity", every: "5 minutes", does: "Opens PRs for finished streams and merges them once checks are green and review is clean.", off: "Finished streams wait; merge them with `orchid stream merge`." },
  { name: "branchCleanup", label: "branch cleanup", kind: "plumbing", trace: "ledger", every: "after each merge", does: "Deletes a merged stream's branch, and its worktree if clean (undo: `orchid branch restore`).", off: "Merged branches stay." },
  { name: "branchTidy", label: "branch tidy", kind: "plumbing", trace: "activity", every: "daily", does: "Deletes merged branches and archives unmerged ones idle for branches.archiveAfterDays.", off: "No daily tidy; `orchid branch tidy` still runs it." },
  { name: "releases", label: "releases", kind: "development", trace: "ledger", every: "hourly; a release waiting on its PR, every 5 minutes", does: "Asks whether to release a finished milestone, cuts the release once you say yes, and merges, tags and publishes a release that waits on its PR.", off: "No release questions or releases, and a release PR waits; `orchid release` still works." },
  { name: "updateOffer", label: "update offer", kind: "plumbing", trace: "ledger", every: "hourly (checks at most daily)", does: "Looks for a new Orchid release and asks whether to update.", off: "No update questions; `orchid update` still works." },
  { name: "updateRestart", label: "update restart", kind: "plumbing", trace: "ledger", every: "30 seconds", does: "Restarts Orchid onto an approved update at a task boundary, and announces the result.", off: "An approved update waits until you restart Orchid yourself." },
  { name: "approvals", label: "approvals", kind: "plumbing", trace: "activity", every: "every minute", does: "Carries out what you said yes to: archive moves, plugin disables, skill writes, decision merges, and the plan pieces you accepted; applies your answers about the purpose, the next release and what is out of scope.", off: "Your yeses wait; `orchid archive apply`, `orchid skill apply` and `orchid decisions apply` carry them out, and `orchid plan apply` (yours only, in your own terminal with Orchid stopped) applies your answers about the plan." },
  { name: "skillRetire", label: "skill retire", kind: "plumbing", trace: "ledger", every: "daily", does: "Asks once whether to keep each skill Orchid made with your approval, after no sign of use for skills.retireAfterDays; never plugins or your own skills.", off: "No retire questions." },
  { name: "schedules", label: "scheduled jobs", kind: "development", trace: "activity", every: "every minute", does: "Runs your scheduled jobs when due (summaries also in Idle; sweeps and orchestrator jobs wait).", off: "No scheduled job runs." },
  { name: "healthSweep", label: "health sweep", kind: "development", trace: "ledger", every: "hourly check, weekly run", does: "Writes the weekly health report in #activity; only bugs that keep coming back become inbox tasks.", off: "No weekly sweep; `orchid sweep` still runs it." },
  { name: "accountClaims", label: "account claims", kind: "plumbing", trace: "ledger", every: "5 minutes", does: "Keeps this project's claim on the account's shared stream slots fresh.", off: "Other projects on the account may take this project's slots." },
  { name: "supervisorTimer", label: "supervisor", kind: "plumbing", trace: "activity", every: "every minute", does: "Marks stalled workers, hands failed work to fresh agents (not in Idle), relays answers, reminds you of questions, withdraws command requests nothing can use any more, reloads the plugin.", off: "None of these: answers reach the orchestrator only when it asks or starts again." },
  { name: "usageLimit", label: "usage limit", kind: "plumbing", trace: "ledger", every: "when the limit is hit; then every minute", does: "Pauses work at the usage limit and resumes it after the reset.", off: "Work still pauses at the limit, but resumes only on /orchid resume." },
  { name: "crashRestart", label: "crash restart", kind: "plumbing", trace: "ledger", every: "after a crash", does: "Restarts a crashed orchestrator with backoff, and clears it after repeated crashes.", off: "A crash halts the orchestrator until /orchid resume." },
  { name: "reconcile", label: "reconcile", kind: "plumbing", trace: "ledger", every: "each orchestrator start", does: "Marks agents whose sessions ended as abandoned or stalled, and reports orphans.", off: "Agents keep the status they had." },
  { name: "discordSync", label: "Discord sync", kind: "plumbing", trace: "ledger", every: "2 seconds", does: "Mirrors the ledger to Discord: questions, polls, tags, archiving, Waiting on you, change windows.", off: "Discord shows no new ledger changes; commands and chat still work." },
  { name: "hooks", label: "hooks", kind: "plumbing", trace: "ledger", every: "each tool call", does: "Claude Code hooks: refusals and guards (landing, delete, skill writes, Discord, source edits), the sandbox rewrite of Bash, agent and task status.", off: "Always on: these are safety rules.", safety: true },
  { name: "usagePacing", label: "usage pacing", kind: "plumbing", trace: "activity", every: "5 minutes", does: "Lowers the stream cap when usage runs ahead of pace.", off: "Streams use maxStreams until the hard limit." },
  { name: "idleTrigger", label: "idle trigger", kind: "plumbing", trace: "ledger", every: "5 minutes; working hours every minute", does: "Turns on Idle once the release in idle.after exists, and outside idle.hours; ends only the Idle the working hours began.", off: "idle.after and idle.hours are ignored." },
] as const satisfies readonly ActorSpec[];

export type ActorName = (typeof ACTORS)[number]["name"];

export const ACTOR_NAMES: readonly ActorName[] = ACTORS.map((a) => a.name);

export function actorSpec(name: ActorName): ActorSpec {
  return ACTORS.find((a) => a.name === name)!;
}

/** The config key that switches an actor. */
export const switchKey = (name: ActorName) => `actors.${name}`;

/** The `actors` section of orchid.config.json: every actor on unless set to false. */
export type ActorSwitches = Partial<Record<ActorName, boolean>>;

/** Check the `actors` section; `file` names the config in errors. */
export function actorSwitches(raw: unknown, file: string): ActorSwitches {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: actors must be an object of switches, such as {"autoLand": false}`);
  for (const [k, v] of Object.entries(raw)) {
    if (!(ACTOR_NAMES as readonly string[]).includes(k)) throw new Error(`${file}: actors.${k} is not an actor. Actors: ${ACTOR_NAMES.join(", ")}`);
    if (typeof v !== "boolean") throw new Error(`${file}: actors.${k} must be true or false`);
    if (v === false && actorSpec(k as ActorName).safety) throw new Error(`${file}: actors.${k} cannot be turned off: its refusals and guards are safety rules, always on.`);
  }
  return raw as ActorSwitches;
}

export function actorOn(config: { actors?: ActorSwitches }, name: ActorName): boolean {
  return actorSpec(name).safety === true || config.actors?.[name] !== false;
}

export type Held = "off" | "idle" | "paused";

/**
 * What still runs while the owner has paused Orchid (#120): the safety hooks, and the Discord
 * mirror, so the owner sees where things stand and can resume. Nothing else runs on a timer.
 */
const RUNS_WHILE_PAUSED: ReadonlySet<string> = new Set(["hooks", "discordSync"]);

/**
 * Development actors that finish work already in flight, so they still run when Idle is the
 * roadmap-done variant (#130): open PRs land, and a finished release goes out.
 */
const RUNS_WHEN_ROADMAP_DONE: ReadonlySet<string> = new Set(["autoLand", "releases"]);

/**
 * With idle.hours.landing on, the one development actor a working-hours Idle lets run (#415): the
 * existing auto-land pass, so already-approved work lands with every review, check, approval and
 * merge rule it always has. Releases, sweeps and everything else wait, as in the owner's Idle.
 */
const RUNS_IN_HOURS_WITH_LANDING: ReadonlySet<string> = new Set(["autoLand"]);

/** Whether the Idle that holds now lets development actor `name` run: the one rule for every Idle variant. */
function idleLets(ledger: Ledger, config: { idle?: IdleConfig }, name: string): boolean {
  const by = idleState(ledger)?.by;
  if (by === undefined) return true;
  if (by === ROADMAP_DONE) return RUNS_WHEN_ROADMAP_DONE.has(name);
  if (by === HOURS) return config.idle?.hours?.landing === true && RUNS_IN_HOURS_WITH_LANDING.has(name);
  return false;
}

/**
 * Whether an actor may run now: its switch is on, and neither the owner's pause nor Idle holds it. `kind` overrides
 * the actor's kind for one run (a scheduled summary is plumbing; a scheduled sweep is not).
 */
export function actorHeld(ledger: Ledger, config: { actors?: ActorSwitches; idle?: IdleConfig }, name: ActorName, kind: ActorKind = actorSpec(name).kind): Held | undefined {
  if (!actorOn(config, name)) return "off";
  if (!RUNS_WHILE_PAUSED.has(name) && isPaused(ledger)) return "paused";
  if (kind === "development" && !idleLets(ledger, config, name)) return "idle";
  return undefined;
}

export function actorRuns(ledger: Ledger, config: { actors?: ActorSwitches; idle?: IdleConfig }, name: ActorName, kind?: ActorKind): boolean {
  return actorHeld(ledger, config, name, kind) === undefined;
}

/** The owner's yes an action carries out, for honest attribution. */
export interface OwnerYes {
  question?: number;
  /** When they answered, ISO time. */
  at?: string | null;
}

/** "on your yes at 02:14" (Discord shows the time in the reader's zone), or "on your yes" without a time. */
export function onYes(yes: OwnerYes): string {
  const ms = yes.at ? Date.parse(yes.at) : NaN;
  const q = yes.question !== undefined ? ` to #${yes.question}` : "";
  return Number.isFinite(ms) ? `on your yes${q} at <t:${Math.round(ms / 1000)}:t>` : `on your yes${q}`;
}

/**
 * One line saying what an actor did. Logged as the actor (never as "owner"); #activity shows it,
 * batched, when the actor traces there. `to: "ledger"` keeps one line out of #activity when the
 * same event already has its notice elsewhere (an alert, say).
 */
export function trace(ledger: Ledger, name: ActorName, line: string, o: { yes?: OwnerYes; to?: TraceMode } = {}): string {
  const spec = actorSpec(name);
  const text = `${spec.label}: ${line.replace(/\s+$/, "").replace(/\.$/, "")}${o.yes ? `, ${onYes(o.yes)}` : ""}.`;
  ledger.logEvent("actor.trace", { actor: name, line: text, to: o.to ?? spec.trace, ...(o.yes ? { yes: o.yes } : {}) }, name);
  return text;
}
