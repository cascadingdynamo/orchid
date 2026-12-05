import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Ledger, OwnerQuestionRow, OwnerState } from "../ledger/ledger.js";
import { nextRound, takeOwnerWrite, watching } from "./applied.js";
import { OWNER_CONFIG_KEYS } from "./paths.js";

/**
 * The daemon's watch over the owner's decisions. Agents run as the owner's Unix user, so a
 * program an agent may run (node, python) can write the ledger or the config directly, past
 * every check in the CLI. Orchid cannot prevent that without an OS sandbox (#80); it detects it.
 * The daemon is the only process that applies owner decisions while it supervises a project
 * (from Discord), and notes each one in its own memory (applied.ts). Every few seconds this
 * compares the owner's state with what it last saw: an owner answer, an owner setting (Idle, the
 * purpose, goals), an owner-labelled event or an owner key of orchid.config.json that changed
 * and that the daemon did not write is forged. The watch puts it back and reports it; the daemon
 * then alerts the owner and turns Idle on (src/daemon.ts).
 *
 * The window between a forged write and the next check is the limit: a gate that reads a forged
 * answer in that window may already have moved. The alert names what was changed, so the owner
 * can look at what followed.
 */

export interface Forgery {
  /** What was changed: "question #5 answered "approve"", "setting idle", "orchid.config.json gates". */
  what: string;
  /** When it was written, as well as Orchid can tell. */
  at: string;
}

interface Snapshot {
  questions: Map<number, OwnerQuestionRow>;
  settings: Map<string, string>;
  lastEvent: number;
  config: Record<string, unknown> | undefined;
}

const OWNED = (row: OwnerQuestionRow | undefined) => row?.answered_by === "owner";
const sameAnswer = (a: OwnerQuestionRow | undefined, b: OwnerQuestionRow | undefined) =>
  a?.status === b?.status && a?.answer === b?.answer && a?.answered_by === b?.answered_by && a?.answered_at === b?.answered_at;

function ownerKeysOf(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(OWNER_CONFIG_KEYS.map((k) => [k, raw?.[k] ?? null]));
}

export class OwnerWatch {
  private base?: Snapshot;
  private readonly configFile: string;

  constructor(
    private readonly ledger: Ledger,
    root: string,
  ) {
    this.configFile = path.join(root, "orchid.config.json");
  }

  start(): void {
    watching(this.ledger.file, true);
    this.base = this.snapshot(this.ledger.ownerState(this.ledger.lastEventId() ?? 0));
  }

  stop(): void {
    if (this.base) watching(this.ledger.file, false);
    this.base = undefined;
  }

  private readConfig(): Record<string, unknown> | undefined {
    if (!existsSync(this.configFile)) return {};
    try {
      return JSON.parse(readFileSync(this.configFile, "utf8")) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  private snapshot(state: OwnerState): Snapshot {
    return {
      questions: new Map(state.questions.map((q) => [q.id, q])),
      settings: new Map(state.settings.map((s) => [s.key, s.value])),
      lastEvent: state.lastEvent,
      config: this.readConfig(),
    };
  }

  /**
   * Find, put back and return the owner writes this process did not make since the last check.
   * Synchronous on purpose: no write of the daemon's own can land between reading and taking notes.
   * `after` runs before the new baseline is taken, so what it writes (Idle) is not taken for forged.
   */
  check(after?: (found: Forgery[]) => void): Forgery[] {
    const base = this.base;
    if (!base) return [];
    const ledgerFile = this.ledger.file;
    const taken = (key: string) => takeOwnerWrite(ledgerFile, key);
    nextRound(ledgerFile);
    const now = this.ledger.ownerState(base.lastEvent);
    // The next baseline is what was read, with every revert applied: re-reading would take in a
    // write another process made in between, unchecked.
    const next = this.snapshot(now);
    const found: Forgery[] = [];
    const at = new Date().toISOString();

    for (const q of now.questions) {
      const before = base.questions.get(q.id);
      if (sameAnswer(q, before) || !(OWNED(q) || OWNED(before))) continue;
      if (taken(`question:${q.id}`)) continue;
      found.push({ what: `question #${q.id} ${OWNED(q) ? `answered "${q.answer ?? ""}" as the owner` : "had the owner's answer changed"}`, at: q.answered_at ?? at });
      this.ledger.restoreAnswer(q.id, before);
      next.questions.set(q.id, before ?? { id: q.id, status: "open", answer: null, answered_by: null, answered_at: null });
    }

    const keys = new Set([...base.settings.keys(), ...now.settings.map((s) => s.key)]);
    const current = new Map(now.settings.map((s) => [s.key, s.value]));
    for (const key of keys) {
      if (base.settings.get(key) === current.get(key) || taken(`setting:${key}`)) continue;
      found.push({ what: `setting ${key}`, at });
      this.ledger.setSetting(key, base.settings.get(key));
      taken(`setting:${key}`);
      const was = base.settings.get(key);
      if (was === undefined) next.settings.delete(key);
      else next.settings.set(key, was);
    }

    for (const e of now.events) {
      if (taken(`event:${e.id}`)) continue;
      found.push({ what: `event ${e.kind} by "${e.actor}"`, at: e.ts });
      this.ledger.dropEvent(e.id);
    }

    // Orchid never writes the config's owner keys while it runs, so any change there is not the daemon's.
    const config = next.config;
    if (JSON.stringify(ownerKeysOf(config)) !== JSON.stringify(ownerKeysOf(base.config))) {
      const changed = OWNER_CONFIG_KEYS.filter((k) => JSON.stringify(config?.[k] ?? null) !== JSON.stringify(base.config?.[k] ?? null));
      let when = at;
      try {
        when = statSync(this.configFile).mtime.toISOString();
      } catch {
        // Deleted: now is as close as Orchid can tell.
      }
      found.push({ what: `orchid.config.json ${changed.length ? changed.join(", ") : "(unreadable)"}`, at: when });
      const restored = { ...(config ?? base.config ?? {}) };
      for (const k of OWNER_CONFIG_KEYS) {
        if (base.config && k in base.config) restored[k] = base.config[k];
        else delete restored[k];
      }
      writeFileSync(this.configFile, JSON.stringify(restored, null, 2) + "\n");
      next.config = restored;
    }

    this.base = next;
    // What `after` writes (Idle, the alert's event) is noted, and the next check takes it as the daemon's.
    if (found.length) after?.(found);
    return found;
  }
}
