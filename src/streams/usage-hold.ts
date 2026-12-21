import type { Budget, Hold } from "./usage.js";
import { MAX_HARD_LIMIT, type UsageConfig } from "./usage-config.js";

/**
 * What holds work back, named once (#232, #241). Given the usage budget, it says which setting is
 * holding streams, the reading behind it, what that does and what to change. `orchid status`,
 * `orchid stream list`, `orchid next` (what the orchestrator reads), the Discord board and the
 * dashboard all use this decision. The dashboard and the state line explain it without
 * configuration keys. The detailed terminal and Discord reports also name the settings to edit.
 */

const HOUR = 3_600_000;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const num = (x: number) => String(Math.round(x * 1000) / 1000);
const WINDOWS: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "weekly limit",
  seven_day_opus: "weekly Opus limit",
  seven_day_sonnet: "weekly Sonnet limit",
};
const limitName = (w?: string) => (w ? (WINDOWS[w] ?? `${w.replace(/_/g, " ")} limit`) : "usage limit");

function span(ms: number): string {
  if (ms >= 24 * HOUR) return `${(ms / (24 * HOUR)).toFixed(1)} days`;
  if (ms >= HOUR) return `${(ms / HOUR).toFixed(1)} hours`;
  return `${Math.max(1, Math.round(ms / 60_000))} minutes`;
}

/** A time as Orchid prints it elsewhere: "2026-12-10 14:00 UTC". */
export const utcTime = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What the cap does, as the end of a sentence: "1 stream, fix lane only". */
function effect(b: Budget, lane?: string): string {
  if (b.cap === 0) return "no new streams";
  const streams = `${b.cap} stream${b.cap === 1 ? "" : "s"}`;
  if (!b.fixOnly) return streams;
  return lane && lane !== "fix" ? `${streams}, fix lane only (the ${lane} lane waits)` : `${streams}, fix lane only`;
}

/** "87% of the weekly limit is used with 4.2 days left before it resets (reading 3 minutes old, from app)". */
function reading(h: Hold): string {
  const used = h.used !== undefined ? `${pct(h.used)} of the ${limitName(h.window)} is used` : `the ${limitName(h.window)}`;
  const left = h.msLeft !== undefined && h.msLeft > 0 ? ` with ${span(h.msLeft)} left before it resets` : "";
  return `${used}${left}${h.note ? ` (${h.note})` : ""}`;
}

const MODE_OFF = 'set usage.mode to "off"';
const free = (cmd: string) => `\`${cmd} usage free-until-reset\``;

/** The sentence for a budget that holds work back. `cmd` is config.hookCommand. */
function sentence(b: Budget, usage: UsageConfig, lane: string | undefined, cmd: string, plain: boolean): string | undefined {
  const FREE = free(cmd);
  const h = b.hold;
  if (!h) return b.level !== "ok" && b.level !== "boost" && b.reason ? `Usage: ${b.reason}.` : undefined;
  const mode = b.mode ?? usage.mode;
  switch (h.kind) {
    case "pace":
      if (plain) return `Usage is ahead of pace. ${reading(h)}.${b.fixOnly ? " Only fixes can start." : ""} To lift pacing until the reset, run ${FREE}.`;
      return `Held by usage.mode "pace": ${reading(h)}, ahead of an even pace, so ${effect(b, lane)}. To use more before the reset, run ${FREE} or ${MODE_OFF}.`;
    case "soft": {
      if (plain) return `At ${pct(usage.softLimit ?? 0.75)} usage, Orchid starts only fixes. ${reading(h)}. Check your limits with ${cmd} usage.`;
      const setting = usage.softLimit !== undefined ? `usage.softLimit ${num(usage.softLimit)}` : `usage.mode "fixed" (it slows streams at 75% when usage.softLimit is not set)`;
      return `Held by ${setting}: ${reading(h)}, so ${effect(b, lane)}. Raise usage.softLimit, or ${MODE_OFF}${mode === "pace" ? `, or run ${FREE}` : ""}.`;
    }
    case "warning":
      if (plain) return `Claude Code says the ${limitName(h.window)} is close. Only fixes can start. Check your limits with ${cmd} usage.`;
      return `Held by usage.mode "${mode}": Claude Code warns the ${limitName(h.window)} is close and gave no figure${h.note ? ` (${h.note})` : ""}, so ${effect(b, lane)}. To ignore the warning, run ${FREE} or ${MODE_OFF}.`;
    case "hard": {
      if (plain) return `Orchid stops opening streams at ${pct(usage.hardLimit)}. ${reading(h)}. Check your limits with ${cmd} usage.`;
      const change =
        usage.hardLimit >= MAX_HARD_LIMIT
          ? `usage.hardLimit is at its highest (${num(MAX_HARD_LIMIT)}), so new streams wait for the reset.`
          : `To use more before the reset, raise usage.hardLimit (at most ${num(MAX_HARD_LIMIT)}).`;
      return `Held by usage.hardLimit ${num(usage.hardLimit)}: ${reading(h)}, so ${effect(b, lane)}${b.freeUntil ? " (spending freely lifts pacing, not the hard limit)" : ""}. ${change}`;
    }
    case "refused":
      if (!h.resetsAt && b.reason) return `Held by Claude Code: ${b.reason}. No Orchid setting changes this.`;
      return `Held by Claude Code: it refused a session for the ${limitName(h.window)}${h.resetsAt ? `, which resets ${utcTime(h.resetsAt)}` : ""}${h.note ? ` (${h.note})` : ""}, so ${effect(b, lane)}. No Orchid setting changes this.`;
    case "limited":
      if (h.apiBudget) {
        const key = h.scope === "account" ? "apiBudget.accountMonthlyUsd" : "apiBudget.monthlyUsd";
        const resumes = h.resetsAt ? `Orchid resumes ${utcTime(h.resetsAt)}, at the start of next month` : "Orchid resumes at the start of next month";
        if (plain) return h.cause ? `Orchid cannot count API spending this month. Check ${cmd} status for details.`
          : `The monthly API budget for ${h.scope === "account" ? "all projects" : "this project"} is used up. ${resumes}.`;
        if (h.cause) return `Held by the API budget: Orchid can't count this month's API spend (${h.cause}), so it starts nothing rather than spend without a count. Fix that, then \`${cmd} resume\`.`;
        return `Held by ${key}: ${h.scope === "account" ? "this month's API spend across all projects" : "this month's API spend"} reached it, so no new streams. ${resumes}, or raise ${key} and run \`${cmd} resume\`.`;
      }
      return `Held by your account's usage limit: it was reached${h.resetsAt ? `, and Orchid resumes ${utcTime(h.resetsAt)}` : ", and Orchid waits for the reset"}, so no new streams. No Orchid setting changes this.`;
  }
}

/**
 * Why work is held back, or undefined when the usage budget holds nothing. `lane` names the lane
 * that wants to start, so "fix lane only" can say which lane waits.
 */
export function holdReason(b: Budget, usage: UsageConfig, opts: { lane?: string; cmd?: string; plain?: boolean } = {}): string | undefined {
  if (b.level === "ok" || b.level === "boost") return undefined;
  return sentence(b, usage, opts.lane, opts.cmd ?? "orchid", !!opts.plain);
}

/** Why a lane cannot open a stream because every slot is taken: the setting, the count and what to change. */
export function slotsReason(used: number, b: Budget, maxStreams: number, usage: UsageConfig, lane?: string, cmd = "orchid"): string {
  const held = holdReason(b, usage, { lane, cmd });
  if (b.cap < maxStreams && held) return `${used} of ${b.cap} stream slots in use. ${held}`;
  return `${used} of ${b.cap} stream slots in use (maxStreams is ${maxStreams}): new work waits for a stream to finish, or raise maxStreams`;
}

/** While the owner's spend-freely switch is on: one lasting status line, else nothing. */
export function freeLine(b: Budget, cmd = "orchid"): string | undefined {
  return b.freeUntil ? `Spending freely until ${utcTime(b.freeUntil)} (the next weekly reset): pacing is off and only usage.hardLimit stops new streams. \`${cmd} usage paced\` ends it sooner.` : undefined;
}

/**
 * The lasting usage lines: the spend-freely switch while it is on, then what holds work back (or
 * the boost near a reset). The Discord board shows these; `usageLines` adds stale readings.
 */
export function holdLines(b: Budget, usage: UsageConfig, cmd = "orchid"): string[] {
  const held = b.level === "boost" && b.reason ? `Usage: ${b.reason}.` : holdReason(b, usage, { cmd });
  const free = freeLine(b, cmd);
  return [...(free ? [free] : []), ...(held ? [held] : [])];
}

/** What the usage budget says, for `orchid status` and `orchid stream list`: nothing when all is well. */
export function usageLines(b: Budget, usage?: UsageConfig, cmd = "orchid"): string[] {
  const head = usage ? holdLines(b, usage, cmd) : b.level !== "ok" && b.reason ? [`Usage: ${b.reason}.`] : [];
  return [...head, ...(b.stale ?? []).map((x) => `Usage: ${x}.`)];
}

/** What the configured mode does, in one clause, from orchid.config.json alone (doctor and setup). */
export function modeText(usage: UsageConfig): string {
  const hard = `usage.hardLimit ${num(usage.hardLimit)} stops new streams at ${pct(usage.hardLimit)} of any limit`;
  if (usage.mode === "off") return `usage.mode "off": no pacing; only ${hard}`;
  if (usage.mode === "fixed") return `usage.mode "fixed": streams slow to half, fix lane only, past ${pct(usage.softLimit ?? 0.75)}; ${hard}`;
  return `usage.mode "pace": streams slow when usage runs ahead of an even pace${usage.softLimit !== undefined ? ` and always past ${pct(usage.softLimit)}` : ""}; ${hard}`;
}

/** The mode now, as one status line: the config's, or the owner's spend-freely switch while it is on. */
export function modeLine(b: Budget, usage: UsageConfig): string {
  if (b.freeUntil) return `Usage: spending freely until ${utcTime(b.freeUntil)}, then ${modeText(usage)}.`;
  return `Usage: ${modeText(usage)}.`;
}

/** The mode as a short badge label, for the dashboard: always present, so the header never shifts. */
export function modeBadge(b: Budget, usage: UsageConfig, cmd = "orchid"): { text: string; title: string; free: boolean } {
  const stop = `Orchid stops opening streams at ${pct(usage.hardLimit)} of any usage limit.`;
  if (b.freeUntil) return { text: "Spending freely", free: true, title: `Pacing is off until the weekly reset at ${utcTime(b.freeUntil)}. ${stop} Run \`${cmd} usage paced\` to end this sooner.` };
  if (usage.mode === "off") return { text: "Pacing off", free: false, title: `Usage does not slow work before the cutoff. ${stop}` };
  if (usage.mode === "fixed") return { text: "Fixed pacing", free: false, title: `At ${pct(usage.softLimit ?? 0.75)} usage, Orchid halves the number of streams and starts only fixes. ${stop}` };
  const threshold = usage.softLimit === undefined ? "" : ` or reaches ${pct(usage.softLimit)}`;
  return { text: "Automatic pacing", free: false, title: `Orchid slows work when usage runs ahead of an even pace${threshold}. ${stop}` };
}
