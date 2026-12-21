import { repoRelative } from "../git/worktrees.js";
import { blobAt, commitAt, isAncestor, treeFiles } from "../git/gate-read.js";
import { lstatSync, readdirSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import type { Ledger, OwnerQuestionRow, OwnerState } from "../ledger/ledger.js";
import { ANSWER_USED_EVENT, isOwnerPiece, nextRound, PIECE_PREFIX, takeOwnerWrite, watching } from "./applied.js";
import { OWNER_ACTION_EVENT, type OwnerOnlyAction } from "./owner-only.js";
import { configValue, OWNER_CONFIG_KEYS, withOwnerKeys } from "./paths.js";
import { trustConfigOf } from "./trusted-config.js";
import { roadmapRel } from "./owner-files.js";
import { removeProtected, replacedLinkNotice, restoreFile, takeProtectedWrite } from "./protected-write.js";
import { eolOf, toLf, withEol } from "../text/lines.js";
import { readRegularFile } from "../fs/regular-file.js";
import { ROADMAP_SECTION_SETTINGS, withOwnerSection } from "../direction/purpose.js";
import { goalSetting } from "../direction/goals.js";
import { pieceHolds, type Piece } from "../direction/plan-pieces.js";
import { projectBase } from "../config.js";
import { BASE_PIN } from "../git/base-kept.js";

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
  /** The owner's name for it, for a sentence: "your answer about the purpose", "Idle". */
  plain?: string;
  /** The watch restored protected file settings, which have no live editor (#563). */
  restoredConfig?: boolean;
  /** When it was written, as well as Orchid can tell. */
  at: string;
}

interface Snapshot {
  questions: Map<number, OwnerQuestionRow>;
  settings: Map<string, string>;
  /** Every plan piece's row, by key (`piece:<id>`). */
  pieces: Map<string, string>;
  lastEvent: number;
  config: Record<string, unknown> | undefined;
  tasks: Map<string, string>;
  streams: Map<string, string>;
  /** `.claude/settings*.json` in the main checkout: content, or null when absent. */
  claude: Map<string, string | null>;
  /** The kept base branch (.orchid/base-branch.json, #497): owner-trust state, content or undefined when absent. */
  kept: string | undefined;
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
  network: "An agent may have reached a site you did not allow; Orchid put the list back, and `orchid network` shows it.",
  "usage.free": "Spending freely may have been on, so streams may have opened past pacing; Orchid put the setting back, and `orchid usage` shows the mode now.",
};

/**
 * The roadmap file's name, as the owner-approved config says (orchid.config.json `roadmap`),
 * through the one reading of that key every other reader and the protected list use (roadmapRel, #343).
 * Always the baseline's, never the config read in this check: that one may be forged in the same
 * window as the setting, and a section put back into the file it names would leave the forged
 * one standing in the real roadmap (#343 review). The config's own put-back comes later in check().
 */
const roadmapName = (baseline: Snapshot): string => roadmapRel(baseline.config?.roadmap);

/** The largest ROADMAP.md the watch reads to put a section back. */
const ROADMAP_MAX = 16 << 20;

/**
 * A file on the watch's path, read so that nothing an agent puts there can stop the check: never
 * waiting on a named pipe, only a regular file read (src/fs/regular-file.ts). The text, undefined
 * when there is nothing at the name, null when something is there that can't be read as a file.
 */
function readWatched(file: string): string | null | undefined {
  try {
    return readRegularFile(file);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

/** An owner setting as the owner knows it, for the Idle label and the alert's first words. */
export function plainSetting(key: string): string {
  const named: Record<string, string> = {
    purpose: "your answer about the purpose",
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
  if (key.startsWith("intent:preference:")) return "your standing preferences";
  if (key.startsWith("land.approved:")) return `your yes to merging ${key.slice("land.approved:".length)}`;
  if (key.startsWith("goal:")) return `the release goal "${key.slice("goal:".length)}"`;
  if (key.startsWith(`${PIECE_PREFIX}goal/`)) return `your answer about the goal "${key.slice(`${PIECE_PREFIX}goal/`.length)}"`;
  if (key.startsWith(`${PIECE_PREFIX}task/`)) return `your answer about the task ${key.slice(`${PIECE_PREFIX}task/`.length)}`;
  return "an owner setting";
}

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

  /** Takes the baseline config back from the in-process readers (set while the watch runs). */
  private untrust?: () => void;

  /** The main checkout's HEAD when last looked at. */
  private head?: string;

  /** Names whose put-back failed and was already alerted, so a file that stays locked alerts once. */
  private readonly stuck = new Set<string>();
  /** Owner settings put back whose ROADMAP.md section is still to put back (a failed write is tried again on the next look). */
  private readonly roadmapDue = new Set<string>();

  /** Put `text` back at a protected name, replacing a link with a plain file (never writing through one); a replaced link is told to the owner once. */
  private putBack(file: string, text: string, found: Forgery[], at: string): boolean {
    return this.attempt(file, found, at, () => {
      const replaced = restoreFile(file, text, this.root);
      if (replaced) found.push({ what: replacedLinkNotice(path.relative(this.root, file).split(path.sep).join("/"), replaced), at });
    });
  }

  /**
   * Put back ROADMAP.md's sections for the owner settings put back (the purpose, the owner's answer
   * about what is out of scope): each as the setting now says, through the same link-safe write as
   * every put-back. The rest of the file is left as it is.
   */
  private restoreRoadmap(base: Snapshot, next: Snapshot, found: Forgery[], at: string): void {
    const name = roadmapName(base);
    const file = path.resolve(this.root, name);
    const rel = path.relative(this.root, file);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      this.roadmapDue.clear();
      return;
    }
    const shown = rel.split(path.sep).join("/");
    // Nothing on this path may stop the check (an agent controls what is at the name): a folder, a
    // link or a named pipe there is never read, only replaced; a file that can't be read is retried.
    let st: Stats | undefined;
    try {
      st = lstatSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return this.stuckOnce(file, found, at, `${shown} could not be looked at to put its section back: ${(err as Error).message}. Orchid tries again on its next look`);
    }
    let raw: string | undefined;
    let before: string;
    let replace = false;
    if (!st) before = "# Roadmap\n";
    else if (st.isFile()) {
      try {
        raw = readRegularFile(file, ROADMAP_MAX, { noFollow: true });
      } catch (err) {
        return this.stuckOnce(file, found, at, `${shown} could not be read to put its section back: ${(err as Error).message}. Orchid tries again on its next look`);
      }
      before = toLf(raw);
    } else {
      // Not a plain file: rebuilt from the committed text (or a bare title), never read through.
      const head = this.headNow();
      const committed = head ? blobAt(this.root, head, shown) : undefined;
      before = committed?.ok && committed.out.kind === "file" ? toLf(committed.out.text) : "# Roadmap\n";
      replace = true;
    }
    let after = before;
    for (const key of this.roadmapDue) after = withOwnerSection(after, key, next.settings.get(key));
    if (after === before && !replace) {
      this.roadmapDue.clear();
      return;
    }
    if (this.putBack(file, raw === undefined ? after : withEol(after, eolOf(raw)), found, at)) this.roadmapDue.clear();
  }

  /** Report a file the watch can't handle yet, once until it can; the check goes on and tries again on its next look. */
  private stuckOnce(file: string, found: Forgery[], at: string, what: string): void {
    if (this.stuck.has(file)) return;
    this.stuck.add(file);
    found.push({ what, at });
  }

  /** Remove a protected name that did not exist in the baseline (a link is removed itself, never followed). */
  private removeStray(file: string, found: Forgery[], at: string): boolean {
    return this.attempt(file, found, at, () => removeProtected(file, this.root));
  }

  /** Run a put-back; on failure alert once and keep the baseline so the next look tries again. */
  private attempt(file: string, found: Forgery[], at: string, act: () => void): boolean {
    try {
      act();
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
    private readonly landedOn: { remote: string; base: string } = { remote: "origin", base: projectBase(root).branch },
  ) {
    this.configFile = path.join(root, "orchid.config.json");
    this.claudeDir = path.join(root, ".claude");
  }

  /** The main checkout's HEAD, or undefined when git can't read it (no baseline moves then). */
  private headNow(): string | undefined {
    const r = commitAt(this.root, "HEAD");
    return r.ok ? r.out : undefined;
  }

  /**
   * When the main checkout's HEAD moved to a commit on <remote>/<base> (landed work, whose
   * protected changes waited for the owner's yes), the protected files in that commit become the
   * baseline: a fast-forward of main is not a forgery, and what is put back is that tree's text.
   */
  private followLanded(base: Snapshot): void {
    // Every read here that git can't answer keeps the old baseline, the stricter one: a failure
    // never reads as "landed" or as a file with no text (#322).
    const head = this.headNow();
    if (!head || head === this.head) return;
    this.head = head;
    const landed = `refs/remotes/${this.landedOn.remote}/${this.landedOn.base}`;
    const on = isAncestor(this.root, head, landed);
    if (!on.ok || !on.out) return;
    const config = blobAt(this.root, head, "orchid.config.json");
    if (config.ok && config.out.kind === "file") {
      try {
        base.config = JSON.parse(config.out.text) as Record<string, unknown>;
      } catch {
        // An unreadable config in the tree: keep the old baseline.
      }
    }
    const listed = treeFiles(this.root, head, ".claude");
    // A listing git can't give sets no file: each keeps its old baseline.
    const names = listed.ok ? listed.out.filter((n) => n.split("/").length === 2).map((n) => path.posix.basename(n)).filter((n) => /^settings[^/]*\.json$/.test(n)) : undefined;
    for (const n of names ?? []) {
      const text = blobAt(this.root, head, `.claude/${n}`);
      if (text.ok && text.out.kind === "file") base.claude.set(n, text.out.text);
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
    this.head = this.headNow();
    this.base = this.snapshot(this.ledger.ownerState(this.ledger.lastEventId() ?? 0));
    // The config every reader in this process takes the owner keys from while the watch runs: the
    // baseline, never the file on disk between looks (src/authority/trusted-config.ts).
    this.untrust?.();
    this.untrust = trustConfigOf(this.root, () => (this.base ? { config: this.base.config } : undefined));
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
        const text = readWatched(path.join(this.claudeDir, n));
        out.set(n, typeof text === "string" ? toLf(text) : null);
      } catch {
        out.set(n, null);
      }
    }
    return out;
  }

  /** The kept base branch file, read like every file on the watch's path: a regular file only, never waiting on a pipe. */
  private readKeptBase(): string | undefined {
    return readWatched(path.join(this.root, BASE_PIN)) ?? undefined;
  }

  stop(): void {
    if (this.base) watching(this.ledger.file, false);
    this.base = undefined;
    this.untrust?.();
    this.untrust = undefined;
  }

  private readConfig(): Record<string, unknown> | undefined {
    const text = readWatched(this.configFile);
    if (text === undefined) return {};
    if (text === null) return undefined;
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }

  private snapshot(state: OwnerState): Snapshot {
    return {
      questions: new Map(state.questions.map((q) => [q.id, q])),
      settings: new Map(state.settings.map((s) => [s.key, s.value])),
      pieces: new Map(state.pieces.map((s) => [s.key, s.value])),
      lastEvent: state.lastEvent,
      config: this.readConfig(),
      tasks: new Map(state.tasks.map((t) => [t.id, t.status])),
      streams: new Map(state.streams.map((t) => [t.id, t.status])),
      claude: this.readClaude(),
      kept: this.readKeptBase(),
    };
  }

  /** Put back the statuses a forged owner action moved: the tasks and streams it names, and tasks it created out of the inbox. */
  private revertStatuses(action: string, argv: string[], base: Snapshot, now: OwnerState, next: Snapshot): { done: string[]; kept: string[] } {
    const named = new Set(argv);
    const done: string[] = [];
    const kept: string[] = [];
    for (const t of now.tasks) {
      const was = base.tasks.get(t.id);
      const put = was === undefined ? (action === "task.status" && t.status !== "inbox" ? "inbox" : undefined) : named.has(t.id) && was !== t.status ? was : undefined;
      if (!put) continue;
      this.ledger.restoreTaskStatus(t.id, put);
      next.tasks.set(t.id, put);
      done.push(`${t.id} ${t.status} -> ${put}`);
    }
    for (const st of now.streams) {
      const was = base.streams.get(st.id);
      if (!named.has(st.id) || was === undefined || was === st.status) continue;
      // Judged by the holder half of the place-and-branch rule (#374): a stream that took this one's
      // branch or place while it was merged or dropped keeps them, and this one stays as it is. The
      // owner hears it once, in this forgery's alert, with what to do (that stream may be the
      // forger's own); the baseline keeps the status as it stands.
      const { held } = this.ledger.restoreStreamStatus(st.id, was);
      if (held) {
        // The holder's place, and how this stream's own place lies against it when they differ (#410).
        const how = held.overlap === "contains" ? `, inside ${st.id}'s place ${held.own}` : held.overlap === "inside" ? `, which holds ${st.id}'s place ${held.own}` : "";
        const where = held.branch ? `on branch ${held.branch}` : `in place ${held.place}${how}`;
        const works = held.making ? `is being opened ${where}` : `now works ${where}`;
        kept.push(`${st.id} stays ${st.status} because ${held.by} ${works}. To bring ${st.id} back, finish or drop ${held.by}, then run \`orchid stream update ${st.id} --status ${was}\`.`);
        continue;
      }
      next.streams.set(st.id, was);
      done.push(`stream ${st.id} ${st.status} -> ${was}`);
    }
    return { done, kept };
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
      found.push({ what: `question #${q.id} ${OWNED(q) ? `answered "${q.answer ?? ""}" as the owner` : "had the owner's answer changed"}`, plain: `your answer to question #${q.id}`, at: q.answered_at ?? at });
      this.ledger.restoreAnswer(q.id, before);
      next.questions.set(q.id, before ?? { id: q.id, status: "open", answer: null, answered_by: null, answered_at: null });
    }

    const keys = new Set([...base.settings.keys(), ...now.settings.map((s) => s.key)]);
    const current = new Map(now.settings.map((s) => [s.key, s.value]));
    for (const key of keys) {
      if (base.settings.get(key) === current.get(key) || taken(`setting:${key}`)) continue;
      found.push({ what: `setting ${key}`, plain: plainSetting(key), at });
      this.ledger.setSetting(key, base.settings.get(key));
      taken(`setting:${key}`);
      const was = base.settings.get(key);
      if (was === undefined) next.settings.delete(key);
      else next.settings.set(key, was);
      if ((ROADMAP_SECTION_SETTINGS as readonly string[]).includes(key)) this.roadmapDue.add(key);
    }
    // A plan piece the owner settles (accepted, dropped) is theirs, like a setting: one the daemon did
    // not settle (or unsettle) itself goes back whole, so the owner's real answer still applies (#507).
    // Drafts and their asking are anyone's, and are taken as they are. So is replacing a goal piece
    // that no longer holds (the owner dropped its goal, #211): judged by the goal as it stands after
    // the settings above were checked, so a forged `goal drop` put back keeps its piece too.
    const pieces = new Map(now.pieces.map((s) => [s.key, s.value]));
    const holds = (value: string): boolean => {
      const p = JSON.parse(value) as Piece;
      return pieceHolds(p, next.settings.has(goalSetting(p.name)));
    };
    for (const key of new Set([...base.pieces.keys(), ...pieces.keys()])) {
      const was = base.pieces.get(key);
      const is = pieces.get(key);
      if (was === is || !(isOwnerPiece(is) || (isOwnerPiece(was) && holds(was!))) || taken(`setting:${key}`)) continue;
      found.push({ what: `setting ${key}`, plain: plainSetting(key), at });
      this.ledger.setSetting(key, was);
      taken(`setting:${key}`);
      if (was === undefined) next.pieces.delete(key);
      else next.pieces.set(key, was);
    }
    // What the forged setting wrote into ROADMAP.md goes back with it, so the file says what the ledger says (#495).
    if (this.roadmapDue.size) {
      try {
        this.restoreRoadmap(base, next, found, at);
      } catch (err) {
        // Never out of check(): the rest of the owner's state is still to be checked.
        const name = roadmapName(base);
        this.stuckOnce(path.resolve(this.root, name), found, at, `${name}'s section could not be put back: ${(err as Error).message}. Orchid tries again on its next look`);
      }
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
        const { done: reverted, kept } = this.revertStatuses(action, argv, base, now, next);
        const undo = UNDO[action as OwnerOnlyAction];
        found.push({ what: `owner action \`orchid ${argv.join(" ")}\` (${action}) run by a shell that was not you${reverted.length ? `; put back ${reverted.join(", ")}` : ""}${kept.length ? `; ${kept.join(" ")}` : ""}${undo ? `${kept.length ? "" : "."} ${undo}` : ""}`, at: e.ts });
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
      if (was === is) continue;
      if (was === undefined || was === null) {
        if (!this.removeStray(file, found, at)) continue;
      } else if (!this.putBack(file, was, found, at)) {
        // Still the owner's text to restore: keep it as the baseline so the next look tries again.
        next.claude.set(name, was);
        continue;
      }
      found.push({ what: `.claude/${name} ${was === undefined ? "created" : is === undefined ? "deleted" : "changed"}`, at });
      if (was === undefined) next.claude.delete(name);
      else next.claude.set(name, was);
    }

    // The kept base branch: only the daemon writes it, at start, so any change while it runs is not
    // the daemon's (an agent deleting it and moving origin/HEAD would move the base, #497, #89).
    if (next.kept !== base.kept) {
      const file = path.join(this.root, BASE_PIN);
      const put = base.kept === undefined ? this.removeStray(file, found, at) : this.putBack(file, base.kept, found, at);
      if (put) found.push({ what: `${BASE_PIN.split(path.sep).join("/")} (the base branch Orchid lands work on) ${base.kept === undefined ? "created" : next.kept === undefined ? "deleted" : "changed"}`, at });
      next.kept = base.kept;
    }

    // Orchid never writes the config's owner keys while it runs, so any change there is not the daemon's.
    const config = next.config;
    const configText = readWatched(this.configFile) ?? undefined;
    if (JSON.stringify(ownerKeysOf(config)) !== JSON.stringify(ownerKeysOf(base.config)) && !this.ownWrite(this.configFile, configText)) {
      const changed = OWNER_CONFIG_KEYS.filter((k) => JSON.stringify(configValue(config, k)) !== JSON.stringify(configValue(base.config, k)));
      let when = at;
      try {
        when = statSync(this.configFile).mtime.toISOString();
      } catch {
        // Deleted: now is as close as Orchid can tell.
      }
      const edit: Forgery = { what: `orchid.config.json ${changed.length ? changed.join(", ") : "(unreadable)"}`, at: when };
      found.push(edit);
      const restored = withOwnerKeys(config ?? base.config, base.config);
      if (this.putBack(this.configFile, JSON.stringify(restored, null, 2) + "\n", found, at)) {
        next.config = restored;
        edit.restoredConfig = true;
      } else next.config = base.config;
    }

    this.base = next;
    // What `after` writes (Idle, the alert's event) is noted, and the next check takes it as the daemon's.
    if (found.length) after?.(found);
    return found;
  }
}
