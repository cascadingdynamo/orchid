import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execGit } from "../git/daemon-git.js";
import type { Ledger } from "../ledger/ledger.js";
import { guardedFile, type EditRequest, type GuardedFile } from "./paths.js";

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

/** Keep the text of a protected file before an edit that was allowed; nothing for any other file. */
export function keepBeforeEdit(ledger: Ledger, req: EditRequest, toolUseId: string | undefined): void {
  const g = guardedFile(req);
  if (!g) return;
  const kept: Kept = { text: read(g.file), toolUseId: toolUseId ?? null };
  ledger.setSetting(KEY(g.file), JSON.stringify(kept));
}

function read(file: string): string | null {
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/** The file at the checkout's HEAD; null when HEAD has no such file, undefined when git cannot tell. */
function atHead(g: GuardedFile): string | null | undefined {
  try {
    if (!execGit(["rev-parse", "-q", "--verify", "HEAD"], { cwd: g.checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) return undefined;
  } catch {
    return undefined;
  }
  try {
    return execGit(["show", `HEAD:${g.rel}`], { cwd: g.checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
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
  const raw = ledger.getSetting(KEY(g.file));
  ledger.setSetting(KEY(g.file), undefined);
  let kept: Kept | undefined;
  try {
    kept = raw ? (JSON.parse(raw) as Kept) : undefined;
  } catch {
    kept = undefined;
  }
  // Kept for another edit (one in between, or one that never landed): not this edit's before.
  if (kept && kept.toolUseId !== (toolUseId ?? null)) kept = undefined;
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
    const accepted = [...(head === undefined ? [] : [head]), ...(opts.owner ?? [])];
    if (accepted.some((t) => g.part(t ?? undefined) === nowPart)) return {};
    // A wholly protected file with no commit to go back to (untracked, or git cannot tell): reported only.
    if (head !== undefined && !(g.kind === "whole" && head === null)) {
      reference = head;
      from = "the last commit";
    }
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let saved: string | undefined;
  if (now !== null) {
    const dir = path.join(opts.orchidDir, "restored");
    mkdirSync(dir, { recursive: true });
    saved = path.join(dir, `${stamp}-${g.rel.replace(/[^\w.-]+/g, "_")}`);
    writeFileSync(saved, now);
  }
  if (from !== undefined) {
    if (reference === null || reference === undefined) rmSync(g.file, { force: true });
    else writeFileSync(g.file, reference);
  }
  const what = g.kind === "purpose" ? "the purpose section of ROADMAP.md" : g.kind === "config" ? "the owner's keys in orchid.config.json" : g.rel;
  ledger.logEvent(EDIT_RESTORED, { file: g.file, rel: g.rel, kind: g.kind, tool: req.tool, agent: opts.actor ?? null, restored: from ?? null, saved: saved ?? null }, "hook");
  const message = from
    ? `Orchid: this ${req.tool} changed ${what}, which only the owner changes, so Orchid put ${g.rel} back as it was ${from}${saved ? ` (your version is in ${saved})` : ""}, and told the owner. Make the change again without touching that part.`
    : `Orchid: this ${req.tool} changed ${g.rel}, which only the owner changes, and Orchid has no earlier version to put back; it told the owner.`;
  return { message };
}
