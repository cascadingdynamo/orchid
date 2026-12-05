import type { Ledger } from "../ledger/ledger.js";

/**
 * Idle mode (Marc, 2026-12-05): the orchestrator stays on as a chatbot with its context, and
 * nothing develops. Orchid itself refuses new streams, workers and task starts, and holds its
 * development actors; work already running finishes. The state is a ledger setting, so it
 * survives a restart and every process (the daemon, the CLI, hooks) sees the same answer.
 */

const KEY = "idle";
/** The idle.after release that already turned Idle on, so leaving Idle does not re-enter it. */
const FIRED_KEY = "idle.after.fired";

export interface IdleState {
  /** ISO time it began. */
  since: string;
  /** Who turned it on: "owner", "owner (Discord)", or "idle.after (v0.1.0)". */
  by: string;
}

export function idleState(ledger: Ledger): IdleState | undefined {
  const raw = ledger.getSetting(KEY);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as IdleState;
  } catch {
    return { since: "", by: "unknown" };
  }
}

export function isIdle(ledger: Ledger): boolean {
  return ledger.getSetting(KEY) !== undefined;
}

/** Turn Idle on. False when it already was. */
export function enterIdle(ledger: Ledger, by: string, now = new Date()): boolean {
  if (isIdle(ledger)) return false;
  ledger.transaction(() => {
    ledger.setSetting(KEY, JSON.stringify({ since: now.toISOString(), by } satisfies IdleState));
    ledger.logEvent("idle.entered", { by }, by);
  });
  return true;
}

/** Turn Idle off. False when it was not on. */
export function leaveIdle(ledger: Ledger, by: string): boolean {
  const was = idleState(ledger);
  if (!was) return false;
  ledger.transaction(() => {
    ledger.setSetting(KEY, undefined);
    ledger.logEvent("idle.left", { by, since: was.since }, by);
  });
  return true;
}

/**
 * The idle.after trigger: once the named release tag exists, turn Idle on, once per tag. Returns
 * the tag when it fired.
 */
export function idleAfter(ledger: Ledger, tag: string | undefined, tagExists: (tag: string) => boolean, now = new Date()): string | undefined {
  if (!tag || ledger.getSetting(FIRED_KEY) === tag || !tagExists(tag)) return undefined;
  ledger.setSetting(FIRED_KEY, tag);
  return enterIdle(ledger, `idle.after (${tag})`, now) ? tag : undefined;
}

/** Why a development move is refused in Idle, and what to do instead. */
export function idleRefusal(what: string, cmd = "orchid"): string {
  return `Refused: Orchid is idle, so ${what} waits until the owner resumes. File what the owner asks for with \`${cmd} task add <id> "<title>"\`; it goes to the inbox for later.`;
}

/** The `idle` section of orchid.config.json. */
export interface IdleConfig {
  /** A release tag such as "v0.1.0": go idle once that release exists. */
  after?: string;
}

export function idleConfig(raw: unknown, file: string): IdleConfig {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${file}: idle must be an object, such as {"after": "v0.1.0"}`);
  const after = (raw as IdleConfig).after;
  if (after !== undefined && (typeof after !== "string" || !after.trim() || /\s/.test(after))) throw new Error(`${file}: idle.after must be a release tag, such as "v0.1.0"`);
  return { after };
}
