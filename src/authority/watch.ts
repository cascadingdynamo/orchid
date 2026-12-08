import { repoRelative } from "../git/worktrees.js";
import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Ledger, OwnerQuestionRow, OwnerState } from "../ledger/ledger.js";
import { ANSWER_USED_EVENT, nextRound, takeOwnerWrite, watching } from "./applied.js";
import { OWNER_ACTION_EVENT, type OwnerOnlyAction } from "./owner-only.js";
import { configValue, OWNER_CONFIG_KEYS, setConfigValue } from "./paths.js";
import { linkTarget, restoreFile, takeProtectedWrite } from "./protected-write.js";
import { GIT_LINE, readText } from "../text/lines.js";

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
 * It also watches owner ACTIONS, not only state: the CLI records every owner-only action it lets
 * through as an `owner.action` event before acting, and every gate that first acts on an owner's
 * answer records `owner.answer_used`. An owner action the daemon did not run itself, or an answer
 * acted on that the daemon never applied, is forged even when the state was put back before the
 * watch looked (forge, act, revert): what can be put back is (task and stream statuses, and the
 * state above), and what cannot (archived files, a release) is named with how to undo it. Deleted
 * events (a gap in the ids) and Claude Code's settings files are watched too.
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
  tasks: Map<string, string>;
  streams: Map<string, string>;
  /** `.claude/settings*.json` in the main checkout: content, or null when absent. */
  claude: Map<string, string | null>;
  /** Per protected path, the readlink text when the owner had it as a symlink; absent for a plain file. Carried forward, never re-read from disk: a link an agent makes must not become the baseline. */
  links: Map<string, string>;
}

/** What a forged owner action did that Orchid cannot put back, and how to undo it. */
const UNDO: Partial<Record<OwnerOnlyAction, string>> = {
  release: "A release may have been cut: see the newest tag (`git tag --sort=-creatordate | head -1`); undo with `git push --delete origin <tag>`, `git tag -d <tag>`, and delete the release on the forge.",
  "archive.now": "Files may have moved to .archive/<date>/ (ARCHIVED.md there lists them); move them back with `git mv`.",
  "adopt.apply": "The adoption drafts may have been applied; `git status` shows what they wrote, and `git checkout -- <file>` undoes it.",
  "bug.wontfix": "A bug may have been closed as won't fix; reopen it with `orchid task update <id> --status inbox`.",
  sandbox: "A stream's sandbox may have changed; set it back with `orchid sandbox set`.",
  "skills.toggle": "A skill may have been turned on or off; `orchid skills list` shows them.",
  pause: "Orchid may have been paused or resumed, stopping or starting agents; `orchid status` shows the state, and `orchid pause` or `orchid resume` sets it.",
  "usage.free": "Spending freely may have been on, so streams may have opened past pacing; Orchid put the setting back, and `orchid usage` shows the mode now.",
};

const OWNED = (row: OwnerQuestionRow | undefined) => row?.answered_by === "owner";
const sameAnswer = (a: OwnerQuestionRow | undefined, b: OwnerQuestionRow | undefined) =>
  a?.status === b?.status && a?.answer === b?.answer && a?.answered_by === b?.answered_by && a?.answered_at === b?.answered_at;

function ownerKeysOf(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(OWNER_CONFIG_KEYS.map((k) => [k, configValue(raw, k)]));
}

export class OwnerWatch {
  private base?: Snapshot;
  private readonly configFile: string;
  private readonly claudeDir: string;
  /** Questions whose owner answer the daemon applied itself, or that stood when it started: its grants. */
  private readonly granted = new Set<number>();

  /** The main checkout's HEAD when last looked at. */
  private head?: string;

  /** Names whose put-back failed and was already alerted, so a file that stays locked alerts once. */
  private readonly stuck = new Set<string>();

  /** Put `text` back at a protected name (through a symlink); on failure alert once and keep the baseline so the next look tries again. */
  private putBack(file: string, text: string, found: Forgery[], at: string, ownerLink?: string): boolean {
    try {
      restoreFile(file, text, ownerLink);
      this.stuck.delete(file);
      return true;
    } catch (err) {
      if (!this.stuck.has(file)) {
        this.stuck.add(file);
        const code = (err as NodeJS.ErrnoException).code;
        const busy = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        found.push({ what: `${path.relative(this.root, file)} could not be put back: ${busy ? "the file is in use, and Orchid will put it back on its next look" : (err as Error).message}`, at });
      }
      return false;
    }
  }

  constructor(
    private readonly ledger: Ledger,
    private readonly root: string,
    /** The base branch on its remote: when HEAD moves to a commit on it, its protected files are the new baseline. */
    private readonly landedOn: { remote: string; base: string } = { remote: "origin", base: "main" },
  ) {
    this.configFile = path.join(root, "orchid.config.json");
    this.claudeDir = path.join(root, ".claude");
  }

  private git(args: string[]): string | undefined {
    try {
      return execGit(["-C", this.root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return undefined;
    }
  }

  /**
   * When the main checkout's HEAD moved to a commit on <remote>/<base> (landed work, whose
   * protected changes waited for the owner's yes), the protected files in that commit become the
   * baseline: a fast-forward of main is not a forgery, and what is put back is that tree's text.
   */
  private followLanded(base: Snapshot): void {
    const head = this.git(["rev-parse", "-q", "--verify", "HEAD"])?.trim();
    if (!head || head === this.head) return;
    this.head = head;
    const landed = `refs/remotes/${this.landedOn.remote}/${this.landedOn.base}`;
    if (this.git(["merge-base", "--is-ancestor", head, landed]) === undefined) return;
    const config = this.git(["show", `${head}:orchid.config.json`]);
    if (config !== undefined) {
      try {
        base.config = JSON.parse(config) as Record<string, unknown>;
      } catch {
        // An unreadable config in the tree: keep the old baseline.
      }
    }
    const names = (this.git(["ls-tree", "--name-only", head, ".claude/"]) ?? "").split(GIT_LINE).map((n) => path.posix.basename(n)).filter((n) => /^settings[^/]*\.json$/.test(n));
    for (const n of names) {
      const text = this.git(["show", `${head}:.claude/${n}`]);
      if (text !== undefined) base.claude.set(n, text);
    }
  }

  /** A change Orchid itself made through writeProtected: accepted, and recorded in the ledger. */
  private ownWrite(file: string, text: string | null | undefined): boolean {
    if (typeof text !== "string" || !takeProtectedWrite(file, text)) return false;
    this.ledger.logEvent("authority.protected_written", { file: repoRelative(this.root, file) }, "supervisor");
    return true;
  }

  start(): void {
    watching(this.ledger.file, true);
    this.head = this.git(["rev-parse", "-q", "--verify", "HEAD"])?.trim();
    this.base = this.snapshot(this.ledger.ownerState(this.ledger.lastEventId() ?? 0));
    this.granted.clear();
    for (const q of this.base.questions.values()) if (OWNED(q)) this.granted.add(q.id);
  }

  private readClaude(): Map<string, string | null> {
    const out = new Map<string, string | null>();
    let names: string[] = [];
    try {
      names = readdirSync(this.claudeDir).filter((n) => /^settings[^/]*\.json$/.test(n));
    } catch {
      // No .claude folder.
    }
    for (const n of names) {
      try {
        // Read as git stores it: a checkout with core.autocrlf (Git for Windows' default) has CRLF
        // where the committed baseline has LF, and line endings change no setting.
        out.set(n, readText(path.join(this.claudeDir, n)));
      } catch {
        out.set(n, null);
      }
    }
    return out;
  }

  stop(): void {
    if (this.base) watching(this.ledger.file, false);
    this.base = undefined;
  }

  /** The links in place now, for the first baseline only: at start nothing has been judged yet. */
  private readLinks(): Map<string, string> {
    const out = new Map<string, string>();
    for (const file of [this.configFile, ...[...this.readClaude().keys()].map((n) => path.join(this.claudeDir, n))]) {
      const l = linkTarget(file);
      if (l !== null) out.set(file, l);
    }
    return out;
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
      tasks: new Map(state.tasks.map((t) => [t.id, t.status])),
      streams: new Map(state.streams.map((t) => [t.id, t.status])),
      claude: this.readClaude(),
      links: this.readLinks(),
    };
  }

  /** Put back the statuses a forged owner action moved: the tasks and streams it names, and tasks it created out of the inbox. */
  private revertStatuses(action: string, argv: string[], base: Snapshot, now: OwnerState, next: Snapshot): string[] {
    const named = new Set(argv);
    const done: string[] = [];
    for (const t of now.tasks) {
      const was = base.tasks.get(t.id);
      const put = was === undefined ? (action === "task.status" && t.status !== "inbox" ? "inbox" : undefined) : named.has(t.id) && was !== t.status ? was : undefined;
      if (!put) continue;
      this.ledger.restoreStatus("tasks", t.id, put);
      next.tasks.set(t.id, put);
      done.push(`${t.id} ${t.status} -> ${put}`);
    }
    for (const st of now.streams) {
      const was = base.streams.get(st.id);
      if (!named.has(st.id) || was === undefined || was === st.status) continue;
      this.ledger.restoreStatus("streams", st.id, was);
      next.streams.set(st.id, was);
      done.push(`stream ${st.id} ${st.status} -> ${was}`);
    }
    return done;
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
    this.followLanded(base);
    const now = this.ledger.ownerState(base.lastEvent);
    // The next baseline is what was read, with every revert applied: re-reading would take in a
    // write another process made in between, unchecked.
    const next = this.snapshot(now);
    next.links = new Map(base.links);
    const found: Forgery[] = [];
    const at = new Date().toISOString();

    for (const q of now.questions) {
      const before = base.questions.get(q.id);
      if (sameAnswer(q, before) || !(OWNED(q) || OWNED(before))) continue;
      if (taken(`question:${q.id}`)) {
        if (OWNED(q)) this.granted.add(q.id);
        else this.granted.delete(q.id);
        continue;
      }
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
      const mine = taken(`event:${e.id}`);
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(e.payload) as Record<string, unknown>;
      } catch {
        // Unreadable: judged by its kind alone.
      }
      if (e.kind === ANSWER_USED_EVENT) {
        // Acting on an answer is checked against the daemon's grants, whoever wrote the record.
        const id = Number(payload.question);
        if (this.granted.has(id)) continue;
        const q = this.ledger.getQuestion(id);
        const archive = q?.agent_id?.startsWith("archive:") ? " Archived files moved to .archive/<date>/ (ARCHIVED.md there lists them); move them back with `git mv`." : "";
        found.push({ what: `question #${id}'s answer "${String(payload.answer ?? "")}" was acted on by "${e.actor}", but you never gave it in Discord (it unblocked: ${q?.unblocks ?? q?.text ?? "unknown"}).${archive}`, at: e.ts });
        continue;
      }
      if (mine) continue;
      if (e.kind === OWNER_ACTION_EVENT && typeof payload.action === "string") {
        const action = String(payload.action ?? "");
        const argv = Array.isArray(payload.argv) ? payload.argv.map(String) : [];
        const reverted = this.revertStatuses(action, argv, base, now, next);
        const undo = UNDO[action as OwnerOnlyAction];
        found.push({ what: `owner action \`orchid ${argv.join(" ")}\` (${action}) run by a shell that was not you${reverted.length ? `; put back ${reverted.join(", ")}` : ""}${undo ? `. ${undo}` : ""}`, at: e.ts });
      } else {
        found.push({ what: `event ${e.kind} by "${e.actor}"`, at: e.ts });
      }
      this.ledger.dropEvent(e.id);
    }

    // Ids only grow: fewer events than the ids span means some were deleted, records of what was done among them.
    const span = now.lastEvent - base.lastEvent;
    if (now.eventCount < span) found.push({ what: `${span - now.eventCount} ledger event(s) between #${base.lastEvent + 1} and #${now.lastEvent} were deleted`, at });

    // Claude Code's settings files: put back whole.
    for (const name of new Set([...base.claude.keys(), ...next.claude.keys()])) {
      const was = base.claude.get(name);
      const is = next.claude.get(name);
      const file = path.join(this.claudeDir, name);
      if (was !== is && this.ownWrite(file, is)) continue;
      // A name that is not the link the owner had (an agent's new or retargeted link) is a change even when the text is the same.
      if (was === is && linkTarget(file) === (base.links.get(file) ?? null)) continue;
      if (was === undefined || was === null) rmSync(file, { force: true });
      else if (!this.putBack(file, was, found, at, base.links.get(file))) {
        // Still the owner's text to restore: keep it as the baseline so the next look tries again.
        next.claude.set(name, was);
        continue;
      }
      found.push({ what: `.claude/${name} ${was === undefined ? "created" : is === undefined ? "deleted" : "changed"}`, at });
      if (was === undefined) next.claude.delete(name);
      else next.claude.set(name, was);
      // What is in place now is the new baseline for the link: the owner's link if it was followed, a plain file if it was replaced.
      const placed = linkTarget(file);
      if (placed === null) next.links.delete(file);
      else next.links.set(file, placed);
    }

    // Orchid never writes the config's owner keys while it runs, so any change there is not the daemon's.
    const config = next.config;
    const configText = existsSync(this.configFile) ? readFileSync(this.configFile, "utf8") : undefined;
    const configLinkChanged = linkTarget(this.configFile) !== (base.links.get(this.configFile) ?? null);
    if ((configLinkChanged || JSON.stringify(ownerKeysOf(config)) !== JSON.stringify(ownerKeysOf(base.config))) && !this.ownWrite(this.configFile, configText)) {
      const changed = OWNER_CONFIG_KEYS.filter((k) => JSON.stringify(configValue(config, k)) !== JSON.stringify(configValue(base.config, k)));
      let when = at;
      try {
        when = statSync(this.configFile).mtime.toISOString();
      } catch {
        // Deleted: now is as close as Orchid can tell.
      }
      found.push({ what: `orchid.config.json ${changed.length ? changed.join(", ") : configLinkChanged ? "(now a link the owner did not make)" : "(unreadable)"}`, at: when });
      const restored = { ...(config ?? base.config ?? {}) };
      for (const k of OWNER_CONFIG_KEYS) {
        const was = configValue(base.config, k);
        setConfigValue(restored, k, was === null ? undefined : was);
      }
      if (this.putBack(this.configFile, JSON.stringify(restored, null, 2) + "\n", found, at, base.links.get(this.configFile))) {
        next.config = restored;
        const placed = linkTarget(this.configFile);
        if (placed === null) next.links.delete(this.configFile);
        else next.links.set(this.configFile, placed);
      }
      else next.config = base.config;
    }

    this.base = next;
    // What `after` writes (Idle, the alert's event) is noted, and the next check takes it as the daemon's.
    if (found.length) after?.(found);
    return found;
  }
}
