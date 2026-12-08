import type { Ledger } from "../ledger/ledger.js";

/**
 * The owner's pause (/orchid pause, `orchid pause`): all Claude use stops, the orchestrator's
 * session and its workers with it, and Orchid's own actors hold until the owner resumes (#120).
 * Stored in the ledger, so it survives a restart and every process sees it.
 */

export const PAUSED_KEY = "paused";
/** The work the pause interrupted, for the resume to pick up first. */
export const PAUSED_WORK_KEY = "paused.work";

export interface PausedWork {
  pausedTasks: string[];
  pausedAgents: string[];
}

export function isPaused(ledger: Ledger): boolean {
  return ledger.getSetting(PAUSED_KEY) === "1";
}

export function setPaused(ledger: Ledger, on: boolean): void {
  ledger.setSetting(PAUSED_KEY, on ? "1" : undefined);
}

/** Read and clear the interrupted work. */
export function takePausedWork(ledger: Ledger): PausedWork | undefined {
  const raw = ledger.getSetting(PAUSED_WORK_KEY);
  if (!raw) return undefined;
  ledger.setSetting(PAUSED_WORK_KEY, undefined);
  try {
    return JSON.parse(raw) as PausedWork;
  } catch {
    return undefined;
  }
}
