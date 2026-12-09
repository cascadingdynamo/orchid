import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathKey, real, UnresolvablePath, type Fold } from "./real-path.js";
export { pathKey, real, tryReal, UnresolvablePath } from "./real-path.js";
/** The agents the protected paths hold for. */
type AgentKind = "orchestrator" | "worker";

/**
 * What an agent may not edit, for the orchestrator and workers alike: one list, read by the
 * supervisor's permission callback and the PreToolUse hook. Before, the orchestrator's limits
 * lived in the hook and a worker had none (it could rewrite the main checkout's gates).
 */

/** Files no agent edits in the main checkout. */
export const PROTECTED_FILES = ["orchid.config.json", ".claude/settings.json", ".claude/settings.local.json"] as const;
/** Settings files match by name anywhere (`.claude/settings*.json`), in any checkout. */
const SETTINGS = /(^|\/)\.claude\/settings[^/]*\.json$/;
/** The config keys only the owner changes, in any checkout (a worktree's config lands on main). */
export const OWNER_CONFIG_KEYS = [
  "gates", "enforcement", "actors", "attribution", "questions", "idle", "discord",
  "allowedTools", "workerBash", "orchestratorBash", "skillBash", "orchestratorEditable", "permissionMode", "requireLedgerEntryForAgents",
  "agentSandbox", "backups",
  // Where main is and what Orchid lands into (#89): the forge main's head is read from, the base
  // branch and its remote. A stream PR changing them waits for the owner.
  "github", "forge", "merge.base", "release.remote", "release.branch",
  // Whether streams land through a PR and which checks it needs: requirePr off makes a stream land
  // locally, and an empty list makes any CI pass.
  "merge.requirePr", "merge.requiredChecks",
  // What Orchid may spend (#232): the stream cap, lane slots, usage pacing and the hard limit, and
  // API billing with its budget. An agent raising any of them spends the owner's usage or money.
  "maxStreams", "lanes", "usage", "allowApiBilling", "apiBudget",
] as const;
/**
 * The only places under `.orchid/` an agent edits with the Edit tools: task plans, stream notes,
 * and drafts for the owner. Everything else there is the daemon's own (the ledger, the lock,
 * backup.git, run/, staging/, mirrors, STATE.md): it changes only through `orchid` commands.
 * The default orchestratorEditable names these, not all of `.orchid/`.
 */
export const AGENT_STATE = [".orchid/plans/", ".orchid/streams/", ".orchid/skills/drafts/", ".orchid/decisions/drafts/"] as const;

/** A config value by key; a dotted key reads into a section (`merge.base`). */
export function configValue(raw: Record<string, unknown> | undefined, key: string): unknown {
  let at: unknown = raw;
  for (const part of key.split(".")) at = at && typeof at === "object" && !Array.isArray(at) ? (at as Record<string, unknown>)[part] : undefined;
  return at ?? null;
}

/** Set `key` in `raw` to `value`, or delete it when `value` is undefined; a dotted key writes into its section. */
export function setConfigValue(raw: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split(".");
  const last = parts.pop()!;
  let at = raw;
  for (const part of parts) {
    const next = at[part];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      if (value === undefined) return;
      at[part] = {};
    }
    at[part] = { ...(at[part] as Record<string, unknown>) };
    at = at[part] as Record<string, unknown>;
  }
  if (value === undefined) delete at[last];
  else at[last] = value;
}
export const PURPOSE_START = "<!-- orchid:purpose";
export const PURPOSE_END = "<!-- /orchid:purpose -->";

function inside(dir: string, file: string): string | undefined {
  const rel = path.relative(real(dir), real(file));
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : undefined;
}

export interface EditRequest {
  kind: AgentKind;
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
    return JSON.stringify(OWNER_CONFIG_KEYS.map((k) => configValue(raw, k)));
  } catch {
    return undefined;
  }
}

/**
 * The one protected-paths list. A rule is handed the path's key (pathKey: on Windows and macOS in
 * lower case, on Windows without trailing dots and spaces) and compares it with the key of its own
 * names, so `.CLAUDE\Settings.json` meets the settings rule; only protectedHit() runs the rules.
 * `partial` marks files an edit may change in part (Orchid reads
 * the result and compares the owner's part); a shell write cannot be read first, so for the
 * shell those are refused whole. Paths are relative to a checkout (the main one or a worktree).
 */
interface Protected {
  /** `rel` comes folded (protectedHit); a rule folds its own names with the same `key` (#164, #180). */
  match: (rel: string, kind: AgentKind, mainCheckout: boolean, key: (name: string) => string) => boolean;
  why: (rel: string) => string;
  partial?: "config" | "purpose";
  /**
   * Names a protected path of this rule can have below a folder, for protectedUnder(): what a
   * symlink or submodule link at that folder would put out of Orchid's sight.
   */
  under?: readonly string[];
}

const segments = (rel: string) => rel.split("/");

/**
 * The one place a path meets the PROTECTED rules: the rule `rel` falls under, names compared as the
 * file system compares them: this host's for an edit (the default), every OS's at once for a name
 * in a git tree that lands (`fold` "any", #308).
 */
function protectedHit(rel: string, kind: AgentKind, mainCheckout: boolean, fold: Fold = "host"): Protected | undefined {
  const key = (name: string) => pathKey(name, fold);
  const folded = key(rel);
  return PROTECTED.find((p) => p.match(folded, kind, mainCheckout, key));
}

/** Whether `rel` is the checkout's own `name` (orchid.config.json, ROADMAP.md) as the file system compares names. */
const isTop = (rel: string, name: string, fold: Fold = "host") => pathKey(rel, fold) === pathKey(name, fold);

export const PROTECTED: readonly Protected[] = [
  { match: (rel) => segments(rel).includes(".git"), why: () => "Agents do not edit .git.", under: ["config"] },
  // Git's own config can name programs git runs (aliases with !, pagers, hooks).
  { match: (rel) => /(^|\/)\.gitconfig$|(^|\/)\.config\/git\//.test(rel), why: () => "Git's config can run programs; only the owner changes it.", under: ["config", "git/config"] },
  { match: (rel) => SETTINGS.test(rel), why: (rel) => `${rel} holds Claude Code's permissions; only the owner changes it.`, under: ["settings.json"] },
  // The ledger and the supervisor's lock are written only through Orchid, by every agent.
  { match: (rel) => /^\.orchid\/(orchid\.db.*|supervisor\.json)$/.test(rel), why: () => "Orchid's ledger and lock change only through `orchid` commands.", under: ["orchid.db"] },
  // The rest of the daemon's state (backup.git, run/, staging/, mirrors ...), by every agent.
  {
    match: (rel) => segments(rel)[0] === ".orchid" && !AGENT_STATE.some((p) => rel.startsWith(p)),
    why: (rel) => `${rel} is the daemon's own state; it changes only through \`orchid\` commands. Agents edit only ${AGENT_STATE.join(", ")}.`,
  },
  { match: (rel, kind) => kind === "worker" && segments(rel)[0] === ".orchid", why: () => ".orchid/ is Orchid's state; workers record through `orchid` commands." },
  {
    match: (rel, _kind, _main, key) => path.posix.basename(rel) === key("orchid.config.json"),
    why: () =>
      `${OWNER_CONFIG_KEYS.slice(0, 6).join(", ")}, the permission lists, the forge and merge settings, and what Orchid may spend (maxStreams, lanes, usage, allowApiBilling or apiBudget) in orchid.config.json are the owner's: change other keys only, with the Edit tool.`,
    partial: "config",
  },
  { match: (rel, _kind, _main, key) => path.posix.basename(rel) === key("ROADMAP.md"), why: () => "The purpose section of ROADMAP.md is the owner's (orchid purpose set); edit the rest with the Edit tool.", partial: "purpose" },
];

/**
 * On Windows, a file name that is a device whatever its folder or extension (`NUL`, `con.txt`,
 * `COM1.log`, `CONIN$`): writing it reaches the device, not a file in the folder judged (#180).
 */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(\.[^\\/]*)?$/i;
function deviceProblem(file: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const name = file.split(/[\\/]/).pop() ?? "";
  return DEVICE_NAME.test(name.replace(/[. ]+$/, "").replace(/ +(?=\.)/, ""))
    ? `${name} is a Windows device name (CON, NUL, COM1 ...), which reaches a device rather than a file; write to /dev/null or name the file otherwise.`
    : undefined;
}

/** A path relative to the main checkout or the worktree, or as written when it is in neither. */
function relativeTo(file: string, root: string, worktree?: string): { rel: string; mainCheckout: boolean } {
  const inTree = worktree ? inside(worktree, file) : undefined;
  if (inTree !== undefined) return { rel: inTree, mainCheckout: false };
  const inRoot = inside(root, file);
  if (inRoot !== undefined) return { rel: inRoot, mainCheckout: true };
  return { rel: file.split(path.sep).join("/"), mainCheckout: false };
}

/**
 * Why an agent's shell may not write `file`, or undefined. A shell write's result cannot be read
 * before it happens, so files an edit may change in part (the config, ROADMAP.md) are refused
 * whole here. `file` is absolute, or relative when Orchid cannot tell where the command runs: it
 * is then judged by its name.
 */
export function shellWriteProblem(file: string, scope: { kind: AgentKind; root: string; worktree?: string }): string | undefined {
  return refuseUnresolvable(() => shellWriteProblemIn(file, scope));
}

/** `judge()`, with a path that cannot be resolved (a symlink loop) refused rather than judged as written. */
function refuseUnresolvable(judge: () => string | undefined): string | undefined {
  try {
    return judge();
  } catch (e) {
    if (e instanceof UnresolvablePath) return e.message;
    throw e;
  }
}

function shellWriteProblemIn(file: string, scope: { kind: AgentKind; root: string; worktree?: string }): string | undefined {
  const device = deviceProblem(file);
  if (device) return device;
  const { rel, mainCheckout } = path.isAbsolute(file) ? relativeTo(file, scope.root, scope.worktree) : { rel: path.posix.normalize(file.split(path.sep).join("/")), mainCheckout: false };
  const hit = protectedHit(rel, scope.kind, mainCheckout);
  return hit ? hit.why(rel) : undefined;
}

/**
 * The rule a branch's change to `rel` falls under as seen from the main checkout once merged: the
 * one rule protectedChange() applies. A git tree is checked out on Windows and macOS too, so its
 * names are folded as every OS folds them, whatever OS Orchid runs on (#308): on Linux
 * `roadmap.md` and `.claude/settings.json.` are files of their own, but not where the owner checks out.
 */
const landingHit = (rel: string) => protectedHit(rel, "orchestrator", true, "any");

/**
 * A protected path that could lie under `rel`, as the landing rule folds names, or undefined: the
 * path that a symlink or a submodule link at `rel` would make whatever its target holds
 * (`.claude` -> `.claude/settings.json`). The name `rel` itself must be what makes it protected,
 * so a link at `docs/x` puts nothing out of sight: what it points to is in the tree under its own
 * name, and judged there. Shared by every check of a link at a folder (#326).
 */
export function protectedUnder(rel: string): string | undefined {
  for (const rule of PROTECTED) {
    for (const name of rule.under ?? []) {
      // Met by the rule that names it, so the example is that rule's own file.
      const below = `${rel}/${name}`;
      if (protectedHit(below, "orchestrator", true, "any") === rule) return below;
    }
  }
  return undefined;
}

/**
 * Whether a branch's change to `rel` can need the owner before it lands, by its path alone: the
 * paths protectedChange() may hold, so a reader of what a branch changes reads only these (#308).
 */
export const isProtectedPath = (rel: string): boolean => landingHit(rel) !== undefined;

/**
 * Why a change to `rel` (relative to the repository) on a branch must wait for the owner before it
 * lands, or undefined. The same list as for edits, as seen from the main checkout once merged: for
 * the root orchid.config.json only its owner keys count, and for ROADMAP.md only the purpose.
 * `before`/`after` are the file's text on the base and the branch (undefined: absent).
 */
export function protectedChange(rel: string, before: string | undefined, after: string | undefined): string | undefined {
  const hit = landingHit(rel);
  if (!hit) return undefined;
  // Another spelling of the owner's file (ORCHID.CONFIG.JSON, ROADMAP.md.) is a file of its own
  // here, so its own before and after say nothing: on Windows or macOS it replaces the owner's.
  for (const name of ["orchid.config.json", "ROADMAP.md"]) {
    if (rel !== name && isTop(rel, name, "any")) return `${rel} is ${name} on Windows and macOS, so it would replace the owner's ${name} there.`;
  }
  if (hit.partial === "config") {
    if (!isTop(rel, "orchid.config.json", "any")) return undefined;
    const a = ownerKeys(before ?? "{}");
    const b = ownerKeys(after ?? "{}");
    return a !== undefined && a === b ? undefined : hit.why(rel);
  }
  if (hit.partial === "purpose") {
    if (!isTop(rel, "ROADMAP.md", "any")) return undefined;
    return purposeOf(before ?? "") === purposeOf(after ?? "") ? undefined : "The purpose section of ROADMAP.md is the owner's.";
  }
  return hit.why(rel);
}

/** Why an agent may not make this edit, or undefined when it may. */
export function editProblem(req: EditRequest): string | undefined {
  return refuseUnresolvable(() => editProblemIn(req));
}

function editProblemIn(req: EditRequest): string | undefined {
  const file = String(req.input.file_path ?? req.input.notebook_path ?? "");
  if (!file) return undefined;
  const device = deviceProblem(file);
  if (device) return device;
  const abs = path.isAbsolute(file) ? file : (req.worktree ?? req.root) + path.sep + file;
  const inTree = req.worktree ? inside(req.worktree, abs) : undefined;
  if (req.kind === "worker" && req.worktree && inTree === undefined) return `${file} is outside your worktree (${req.worktree}). Workers edit only inside their own worktree.`;
  const rel = inTree ?? inside(req.root, abs);
  if (rel === undefined) return req.kind === "worker" ? undefined : `${file} is outside the project.`;
  const mainCheckout = inTree === undefined;
  const hit = protectedHit(rel, req.kind, mainCheckout);
  if (!hit) return undefined;
  if (hit.partial === "config" && isTop(rel, "orchid.config.json")) {
    if (mainCheckout) return "orchid.config.json in the main checkout is the owner's. If your work needs a change, ask with `orchid question ask`.";
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : "{}";
    const after = contentAfter(req.tool, req.input, current);
    if (after === undefined || ownerKeys(after) === undefined || ownerKeys(after) !== ownerKeys(current)) return hit.why(rel);
    return undefined;
  }
  if (hit.partial === "purpose" && isTop(rel, "ROADMAP.md")) {
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : "";
    const after = contentAfter(req.tool, req.input, current);
    if (after === undefined || purposeOf(after) !== purposeOf(current)) return "The purpose section of ROADMAP.md is the owner's (orchid purpose set); leave it as it is.";
    return undefined;
  }
  // A config or roadmap deeper in the tree is the project's own file, not Orchid's.
  if (hit.partial) return undefined;
  return hit.why(rel);
}
