import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { blobAt, commitAt } from "../git/gate-read.js";
import type { Ledger } from "../ledger/ledger.js";
import { guardedFile, type EditRequest, type GuardedFile } from "./paths.js";
import { releaseBlock } from "./owner-files.js";
import { removeProtected, replacedLinkNotice, replaceFile, restoreFile, type ReplacedLink } from "./protected-write.js";

/**
 * The check after an edit lands (#317, class 1: Orchid predicts another program's behaviour). The
 * PreToolUse check (editProblem) predicts what Claude Code's Edit will do to a protected file, and a
 * prediction can be wrong: Edit with an empty new_string also removed the line break after the match,
 * and two allowed edits forged a purpose marker (#288 review, round 3). So the prediction is a first
 * filter, and this is the control: it does not depend on the model being right.
 *
 * Before an edit the hook allows to a protected file (ROADMAP.md, the checkout's orchid.config.json,
 * and the rest of the protected list), the file's text is kept in the ledger. After the edit (the
 * PostToolUse hook, for Edit, Write and MultiEdit), the file on disk is read: if its protected part
 * (the purpose, the owner's config keys, or a wholly protected file's text) changed, the whole file
 * goes back to the text kept before the edit, the agent's version is saved under
 * `.orchid/restored/`, the agent is told, and `authority.edit_restored` alerts the owner.
 *
 * With nothing kept (the PreToolUse hook did not run, or another edit of the same file came between),
 * the reference is the file at the checkout's HEAD, and for ROADMAP.md in the main checkout also the
 * purpose the owner set (`orchid purpose set` writes it before it is committed). A wholly protected
 * file with no reference (untracked, nothing kept) is reported, not restored.
 */

export const EDIT_RESTORED = "authority.edit_restored";

const KEY = (file: string) => `edit.before:${file}`;

interface Kept {
  text: string | null;
  toolUseId: string | null;
}

/** The most of a protected file kept before an edit; an edit of a bigger one is refused (fail closed). */
export const KEEP_BEFORE_MAX = 4 * 1024 * 1024;

/**
 * Keep the text of a protected file before an edit that was allowed; nothing for any other file.
 * Returns why the edit must be refused instead: a protected file too big to keep, or one Orchid
 * cannot read, could not be put back after the edit, so the edit does not go ahead.
 */
export function keepBeforeEdit(ledger: Ledger, req: EditRequest, toolUseId: string | undefined): string | undefined {
  const g = guardedFile(req);
  if (!g) return undefined;
  let text: string | null = null;
  try {
    if (existsSync(g.file)) {
      const size = statSync(g.file).size;
      if (size > KEEP_BEFORE_MAX) return `${g.rel} is ${(size / 1048576).toFixed(1)} MB, too big for Orchid to keep a copy before the edit (the most is ${KEEP_BEFORE_MAX / 1048576} MB), so it can't put the file back if the edit changes the owner's part. The edit is refused; ask the owner to make it.`;
      text = readRegularFile(g.file, PROJECT_FILE_MAX);
    }
  } catch (err) {
    return `Orchid could not read ${g.rel} to keep a copy before the edit (${(err as Error).message}), so the edit is refused.`;
  }
  const kept: Kept = { text, toolUseId: toolUseId ?? null };
  ledger.setSetting(KEY(g.file), JSON.stringify(kept));
  return undefined;
}

function read(file: string): string | null {
  try {
    return existsSync(file) ? readRegularFile(file, PROJECT_FILE_MAX) : null;
  } catch {
    return null;
  }
}

/** The file at the checkout's HEAD; null when HEAD has no such file, undefined when git cannot tell. */
function atHead(g: GuardedFile): string | null | undefined {
  const head = commitAt(g.checkout, "HEAD");
  if (!head.ok || !head.out) return undefined;
  const entry = blobAt(g.checkout, head.out, g.rel);
  // Only git confirming no entry is "no such file": a read that failed, or a link or folder in its
  // place, is "can't tell" (#322), never an empty file to put back.
  if (!entry.ok) return undefined;
  return entry.out.kind === "absent" ? null : entry.out.kind === "file" ? entry.out.text : undefined;
}

export interface AfterEdit {
  /** What happened, for the agent: undefined when the protected part is unchanged. */
  message?: string;
}

/**
 * Check a protected file after an edit landed, and put it back when its protected part changed.
 * `owner` is a text whose protected part is also the owner's (the purpose section from the ledger).
 */
export function checkAfterEdit(ledger: Ledger, req: EditRequest, toolUseId: string | undefined, opts: { orchidDir: string; owner?: string[]; actor?: string } ): AfterEdit {
  const g = guardedFile(req);
  if (!g) return {};
  // This call's kept text only: compared before it is taken, so a check for another call (a
  // concurrent subagent's edit of the same file) never takes away the text kept for this one.
  const kept = ledger.db.transaction((): Kept | undefined => {
    const raw = ledger.getSetting(KEY(g.file));
    let k: Kept | undefined;
    try {
      k = raw ? (JSON.parse(raw) as Kept) : undefined;
    } catch {
      k = undefined;
    }
    if (!k || k.toolUseId !== (toolUseId ?? null)) return undefined;
    ledger.setSetting(KEY(g.file), undefined);
    return k;
  }).immediate();
  const now = read(g.file);
  const nowPart = g.part(now ?? undefined);
  let reference: string | null | undefined;
  let from: "before the edit" | "the last commit" | undefined;
  if (kept) {
    if (g.part(kept.text ?? undefined) === nowPart) return {};
    reference = kept.text;
    from = "before the edit";
  } else {
    const head = atHead(g);
    // An uncommitted owner purpose can replace the committed purpose, never erase the release scope.
    const scope = g.kind === "purpose" && head !== undefined ? releaseBlock(head ?? "") : undefined;
    const accepted = [...(head === undefined ? [] : [head]), ...(scope === undefined ? [] : (opts.owner ?? []).map((p) => `${p}\n${scope}`))];
    if (accepted.some((t) => g.part(t ?? undefined) === nowPart)) return {};
    // A wholly protected file with no commit to go back to (untracked, or git cannot tell): reported only.
    if (head !== undefined && !(g.kind === "whole" && head === null)) {
      reference = head;
      from = "the last commit";
    }
  }
  // Put the file back first, then save the agent's version: a failure saving it never leaves the edit standing.
  let restoreError: string | undefined;
  let replaced: ReplacedLink | undefined;
  if (from !== undefined) {
    try {
      if (reference === null || reference === undefined) removeProtected(g.file, g.checkout);
      else replaced = restoreFile(g.file, reference, g.checkout);
    } catch (err) {
      restoreError = (err as Error).message;
    }
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let saved: string | undefined;
  if (now !== null) {
    try {
      const dir = path.join(opts.orchidDir, "restored");
      mkdirSync(dir, { recursive: true });
      // The tool call's id keeps two saves in the same second apart.
      const id = (toolUseId ?? randomBytes(4).toString("hex")).replace(/[^\w-]+/g, "_").slice(-24);
      const file = path.join(dir, `${stamp}-${id}-${g.rel.replace(/[^\w.-]+/g, "_")}`);
      replaceFile(file, now);
      saved = file;
    } catch {
      saved = undefined;
    }
  }
  const what = g.kind === "purpose" ? `the purpose section of ${g.rel} or its release scope` : g.kind === "config" ? "the owner's keys in orchid.config.json" : g.rel;
  try {
    ledger.logEvent(EDIT_RESTORED, { file: g.file, rel: g.rel, kind: g.kind, tool: req.tool, agent: opts.actor ?? null, restored: restoreError ? null : (from ?? null), saved: saved ?? null, error: restoreError ?? null, linkReplaced: replaced ? replacedLinkNotice(g.rel, replaced) : null }, "hook");
  } catch {
    // The agent is still told below; the alert is best effort once the file is back.
  }
  if (restoreError) return { message: `Orchid: this ${req.tool} changed ${what}, which only the owner changes, and Orchid could not put ${g.rel} back (${restoreError}). Put it back as it was ${from}; the owner is told.` };
  const linkNote = replaced ? ` ${replacedLinkNotice(g.rel, replaced)}` : "";
  const message = from
    ? `Orchid: this ${req.tool} changed ${what}, which only the owner changes, so Orchid put ${g.rel} back as it was ${from}${saved ? ` (your version is in ${saved})` : ""}, and told the owner. Make the change again without touching that part.${linkNote}`
    : `Orchid: this ${req.tool} changed ${g.rel}, which only the owner changes, and Orchid has no earlier version to put back; it told the owner.`;
  return { message };
}
