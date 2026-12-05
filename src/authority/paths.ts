import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ActorKind } from "./actor.js";

/**
 * What an agent may not edit, for the orchestrator and workers alike: one list, read by the
 * supervisor's permission callback and the PreToolUse hook. Before, the orchestrator's limits
 * lived in the hook and a worker had none (it could rewrite the main checkout's gates).
 */

/** Files no agent edits in the main checkout. */
export const PROTECTED_FILES = ["orchid.config.json", ".claude/settings.json", ".claude/settings.local.json"] as const;
/** Settings files match by name anywhere (`.claude/settings*.json`), in any checkout. */
const SETTINGS = /^\.claude\/settings[^/]*\.json$/;
/** The config keys only the owner changes, in any checkout (a worktree's config lands on main). */
export const OWNER_CONFIG_KEYS = [
  "gates", "enforcement", "actors", "attribution", "questions", "idle",
  "allowedTools", "workerBash", "orchestratorBash", "skillBash", "orchestratorEditable", "permissionMode", "requireLedgerEntryForAgents",
] as const;
export const PURPOSE_START = "<!-- orchid:purpose";
export const PURPOSE_END = "<!-- /orchid:purpose -->";

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    try {
      return path.join(realpathSync(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

function inside(dir: string, file: string): string | undefined {
  const rel = path.relative(real(dir), real(file));
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : undefined;
}

export interface EditRequest {
  kind: Exclude<ActorKind, "owner">;
  tool: string;
  input: Record<string, unknown>;
  /** The main checkout. */
  root: string;
  /** A worker's worktree, when known. */
  worktree?: string;
}

/** The file as it would be after the edit, or undefined when Orchid cannot tell. */
export function contentAfter(tool: string, input: Record<string, unknown>, current: string): string | undefined {
  if (tool === "Write") return typeof input.content === "string" ? input.content : undefined;
  const apply = (text: string, e: Record<string, unknown>) => {
    const from = String(e.old_string ?? "");
    const to = String(e.new_string ?? "");
    if (!from) return to + text;
    return e.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
  };
  if (tool === "Edit") return apply(current, input);
  if (tool === "MultiEdit" && Array.isArray(input.edits)) return (input.edits as Record<string, unknown>[]).reduce(apply, current);
  return undefined;
}

function purposeOf(text: string): string {
  const a = text.indexOf(PURPOSE_START);
  const b = text.indexOf(PURPOSE_END);
  return a >= 0 && b > a ? text.slice(a, b) : a >= 0 ? text.slice(a) : "";
}

function ownerKeys(text: string): string | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify(OWNER_CONFIG_KEYS.map((k) => raw[k] ?? null));
  } catch {
    return undefined;
  }
}

/** Why an agent may not make this edit, or undefined when it may. */
export function editProblem(req: EditRequest): string | undefined {
  const file = String(req.input.file_path ?? req.input.notebook_path ?? "");
  if (!file) return undefined;
  const abs = path.isAbsolute(file) ? file : path.resolve(req.worktree ?? req.root, file);
  const inTree = req.worktree ? inside(req.worktree, abs) : undefined;
  if (req.kind === "worker" && req.worktree && inTree === undefined) return `${file} is outside your worktree (${req.worktree}). Workers edit only inside their own worktree.`;
  const rel = inTree ?? inside(req.root, abs);
  if (rel === undefined) return req.kind === "worker" ? undefined : `${file} is outside the project.`;
  const mainCheckout = inTree === undefined;
  if (rel.split("/")[0] === ".git") return "Agents do not edit .git.";
  if (SETTINGS.test(rel)) return `${rel} holds Claude Code's permissions; only the owner changes it.`;
  if (req.kind === "worker" && (rel === ".orchid" || rel.startsWith(".orchid/"))) return ".orchid/ is Orchid's state; workers record through `orchid` commands.";
  if (rel === "orchid.config.json") {
    if (mainCheckout) return "orchid.config.json in the main checkout is the owner's. Ask with `orchid question ask`.";
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : "{}";
    const after = contentAfter(req.tool, req.input, current);
    if (after === undefined || ownerKeys(after) === undefined || ownerKeys(after) !== ownerKeys(current)) {
      return `${OWNER_CONFIG_KEYS.slice(0, 6).join(", ")} and the permission lists in orchid.config.json are the owner's: change other keys only.`;
    }
  }
  if (rel === "ROADMAP.md") {
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : "";
    const after = contentAfter(req.tool, req.input, current);
    if (after === undefined || purposeOf(after) !== purposeOf(current)) return "The purpose section of ROADMAP.md is the owner's (orchid purpose set); leave it as it is.";
  }
  return undefined;
}
