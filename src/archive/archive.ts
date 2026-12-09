import { execGit } from "../git/daemon-git.js";
import { consumeAnswer, isYes } from "../ledger/answers.js";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import type { Ledger } from "../ledger/ledger.js";
import { commandName } from "../shell/command-name.js";
import { UNKNOWN, walkCommands } from "../shell/walk.js";
import { CaseCollisionError, existsExactly, gitIndex, refuseCaseCollisions } from "./case-collision.js";
import { findReferrers, referrersText, type Referrers } from "./referrers.js";

/**
 * Orchid never deletes a project file. Whatever would be removed (a retired skill, its residue, a
 * finished plan, a file an agent wants gone) moves to the archive folder instead, and only once the
 * owner has said yes (Marc, 2026-12-05: "Maybe don't delete at all. Archive folders are friends.").
 *
 * An archive request is a confirm question; the move happens when it is approved. The owner's own
 * `orchid archive` at the terminal is its own approval.
 */

export const ARCHIVE_DIR = ".archive";

export interface ArchiveRequest {
  id: string;
  paths: string[];
  reason: string;
  by: string;
  /** What asked for it: "file", "skill:<name>" and so on. */
  kind: string;
  /** Run after the files moved (a skill's settings entry, say). Kept as data: see `applyApproved`. */
  after?: { disablePlugin?: string; skill?: string };
  question?: number;
  /** blocked: approved, but the move would have overwritten a name that differs only in case (#99). */
  status: "asked" | "archived" | "refused" | "blocked";
  /** What in the repo pointed at the paths when it was asked (#98). */
  referrers?: Referrers;
  archived_to?: string;
  /** Why an approved move did not happen (status blocked). */
  blocked?: string;
}

const key = (id: string) => `archive.req:${id}`;
const INDEX = "archive.index";
export const archiveTag = (id: string) => `archive:${id}`;

function ids(ledger: Ledger): string[] {
  return JSON.parse(ledger.getSetting(INDEX) ?? "[]") as string[];
}

export function listArchiveRequests(ledger: Ledger): ArchiveRequest[] {
  return ids(ledger).flatMap((id) => {
    const raw = ledger.getSetting(key(id));
    return raw ? [JSON.parse(raw) as ArchiveRequest] : [];
  });
}

/** Store a request (also for callers that ask their own question, such as turning a plugin off). */
export function saveRequest(ledger: Ledger, r: ArchiveRequest) {
  ledger.setSetting(key(r.id), JSON.stringify(r));
  if (!ids(ledger).includes(r.id)) ledger.setSetting(INDEX, JSON.stringify([...ids(ledger), r.id]));
}

/** Project-relative, inside the project, and existing. Throws otherwise. */
export function checkPaths(root: string, paths: string[]): string[] {
  return paths.map((p) => {
    const rel = path.relative(root, path.resolve(root, p)).split(path.sep).join("/");
    if (!rel || rel.startsWith("../") || path.isAbsolute(rel)) throw new Error(`${p} is outside the project.`);
    if (rel === ARCHIVE_DIR || rel.startsWith(`${ARCHIVE_DIR}/`)) throw new Error(`${p} is already in the archive.`);
    if (rel === ".git" || rel.startsWith(".git/")) throw new Error(`${p} is git's own.`);
    if (!existsSync(path.join(root, rel))) throw new Error(`${p} does not exist.`);
    return rel;
  });
}

/** The answer an archive question recommends, and why. */
export interface ArchiveRecommendation {
  answer: "approve" | "reject";
  why: string;
}

/** Ask the owner to archive `paths`. Nothing moves until they say yes. */
export function requestArchive(
  ledger: Ledger,
  root: string,
  input: { paths: string[]; reason: string; by: string; kind?: string; detail?: string; after?: ArchiveRequest["after"]; recommend?: ArchiveRecommendation },
): ArchiveRequest {
  const paths = checkPaths(root, input.paths);
  if (input.reason.trim().length < 8) throw new Error("Give a reason (a short sentence) for archiving.");
  refuseCaseCollisions(root, archiveTargets(root, paths, new Date()));
  const open = listArchiveRequests(ledger).find((r) => r.status === "asked" && r.paths.join("\n") === paths.join("\n"));
  if (open) return open;
  const id = `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const shown = paths.slice(0, 15).join(", ") + (paths.length > 15 ? `, and ${paths.length - 15} more` : "");
  // Before asking: what points at the paths breaks when they move, so the card lists it (#98).
  const referrers = findReferrers(root, paths);
  const why = referrers.total
    ? `Nothing is deleted and the files can be moved back, but the ${referrers.total === 1 ? "reference" : `${referrers.total} references`} listed need updating after the move.`
    : "Nothing is deleted, and the files can be moved back.";
  const q = ledger.askQuestion({
    agent_id: archiveTag(id),
    kind: "confirm",
    text: `Archive ${shown}? Reason: ${input.reason.trim()}${input.detail ? `\n${input.detail}` : ""}\n${referrersText(referrers, paths.length > 1)}\nNothing is deleted: the files move to ${ARCHIVE_DIR}/ with a note of why.`,
    // Approve by default; the asker can say otherwise (Orchid's own retire suggestions, #269).
    recommend: input.recommend?.answer ?? "approve",
    why: input.recommend?.why ?? why,
  });
  const r: ArchiveRequest = { id, paths, reason: input.reason.trim(), by: input.by, kind: input.kind ?? "file", after: input.after, question: q.id, status: "asked", referrers };
  saveRequest(ledger, r);
  ledger.logEvent("archive.requested", { id, paths, reason: r.reason, kind: r.kind, question: q.id, referrers: referrers.total }, input.by);
  return r;
}

/** Whether git tracks `rel` (a file, or a folder with tracked files), by git's index as read once. */
const tracked = (index: string[], rel: string) => index.some((f) => f === rel || f.startsWith(`${rel}/`));

const archiveBase = (now: Date) => path.join(ARCHIVE_DIR, now.toISOString().slice(0, 10));

/**
 * Where each existing path would move: `.archive/<date>/<its path>`, numbered past a file already
 * there under that exact name. A name taken only by a case-only twin is not numbered past: the
 * case check refuses it, the same on every file system (#99, #217).
 */
function archiveTargets(root: string, paths: string[], now: Date): { from: string; to: string }[] {
  const base = archiveBase(now);
  return paths.flatMap((rel) => {
    if (!existsSync(path.join(root, rel))) return [];
    let to = path.join(base, rel);
    for (let n = 2; existsExactly(root, to); n++) to = path.join(base, `${rel}.${n}`);
    return [{ from: rel, to }];
  });
}

/**
 * Move files into `.archive/<date>/<their path>` and note why in the folder's ARCHIVED.md. Throws
 * CaseCollisionError, before anything moves, when a target differs only in case from a name already
 * there on disk or in git's index (#99).
 */
export function moveToArchive(root: string, paths: string[], note: { reason: string; by: string }, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  const base = archiveBase(now);
  const moves = archiveTargets(root, paths, now);
  const index = gitIndex(root);
  refuseCaseCollisions(root, moves, index);
  for (const { from: rel, to: target } of moves) {
    const from = path.join(root, rel);
    mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
    if (tracked(index, rel)) {
      try {
        execGit(["-C", root, "mv", "-k", rel, target], { cwd: root, stdio: "ignore" });
      } catch {
        // git refused (a partly tracked folder, say): move it on disk instead.
      }
    }
    if (existsSync(from)) {
      try {
        renameSync(from, path.join(root, target));
      } catch {
        cpSync(from, path.join(root, target), { recursive: statSync(from).isDirectory() });
        // Copied, not moved: the original stays, and the note says so.
        note = { ...note, reason: `${note.reason} (copied; the original at ${rel} was left in place)` };
      }
    }
  }
  const manifest = path.join(root, base, "ARCHIVED.md");
  if (!existsSync(manifest)) appendFileSync(manifest, `# Archived on ${day}\n\nWhat moved here, from where, and why. Nothing was deleted; move a file back to restore it.\n\n`);
  appendFileSync(manifest, paths.map((p) => `- \`${p}\`: ${note.reason} (by ${note.by})\n`).join(""));
  return base.split(path.sep).join("/");
}

/**
 * Carry out the archive requests the owner approved; mark refusals. Returns what moved, and what
 * was approved but blocked (status "blocked", with why), each once: a blocked request is not tried again. `by` is
 * who carries them out (the approvals actor, or whoever ran the command); the owner's part is
 * the question they answered, recorded with each event.
 */
export function applyApproved(ledger: Ledger, root: string, hooks: { after?: (r: ArchiveRequest) => void; by?: string } = {}, now = new Date()): ArchiveRequest[] {
  const done: ArchiveRequest[] = [];
  for (const r of listArchiveRequests(ledger)) {
    if (r.status !== "asked" || r.question === undefined) continue;
    const q = consumeAnswer(ledger, r.question);
    if (!q || q.status === "open") continue;
    if (!isYes(q)) {
      saveRequest(ledger, { ...r, status: "refused" });
      ledger.logEvent("archive.refused", { id: r.id, paths: r.paths, question: q.id }, hooks.by);
      continue;
    }
    let to: string;
    try {
      to = moveToArchive(root, r.paths, { reason: r.reason, by: r.by }, now);
    } catch (e) {
      if (!(e instanceof CaseCollisionError)) throw e;
      const blocked = { ...r, status: "blocked" as const, blocked: e.detail };
      saveRequest(ledger, blocked);
      ledger.logEvent("archive.blocked", { id: r.id, paths: r.paths, question: q.id, why: e.detail }, hooks.by);
      done.push(blocked);
      continue;
    }
    const next = { ...r, status: "archived" as const, archived_to: to };
    saveRequest(ledger, next);
    hooks.after?.(next);
    ledger.logEvent("archive.done", { id: r.id, paths: r.paths, to, kind: r.kind, approved: { question: q.id, at: q.answered_at } }, hooks.by);
    done.push(next);
  }
  return done;
}

/**
 * Tracked files a shell command would delete, for the hook that turns deletes into archive
 * requests. The shared shell walker reads the command, so quoting, `cd`, wrappers and `sh -c`
 * count as bash would read them; a name only known when it runs cannot be resolved and is left out.
 */
export function deletedByCommand(command: string, cwd: string, root: string): string[] {
  const out: string[] = [];
  walkCommands(
    command,
    cwd,
    (words, at, _depth, dynamic) => {
      const name = commandName(words[0]!);
      let first = -1;
      if (name === "rm" || name === "unlink" || name === "rmdir" || name === "shred") first = 1;
      else if (name === "git") {
        const k = words.indexOf("rm");
        if (k > 0 && !words.includes("--cached")) first = k + 1;
      } else if (name === "find" && words.includes("-delete") && words[1] && !words[1].startsWith("-")) first = 1;
      if (first < 0) return undefined;
      const c = name === "git" ? words.indexOf("-C") : -1;
      const base = at.dir === UNKNOWN ? cwd : at.dir;
      const dir = c > 0 && c < first && words[c + 1] ? path.resolve(base, words[c + 1]!) : base;
      const files = name === "find" ? [1] : words.map((_, i) => i).slice(first);
      for (const i of files) if (!dynamic[i] && words[i] && !words[i]!.startsWith("-")) out.push(path.resolve(dir, words[i]!));
      return undefined;
    },
    () => undefined,
  );
  const inside = [...new Set(out)].map((p) => path.relative(root, p).split(path.sep).join("/")).filter((rel) => rel && !rel.startsWith("../") && !rel.startsWith(`${ARCHIVE_DIR}/`));
  if (!inside.length) return [];
  const index = gitIndex(root);
  return inside.filter((rel) => tracked(index, rel));
}
