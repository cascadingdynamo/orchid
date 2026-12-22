import { existsSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { CONFIG_NAME, ownerDirection, releaseBlock, type OwnerFiles } from "./owner-files.js";
import { projectPlaces } from "./places.js";
import { pathKey, real, UnresolvablePath, type Fold } from "./real-path.js";
import { toLf } from "../text/lines.js";
export { pathKey, real, tryReal, UnresolvablePath } from "./real-path.js";
export type { OwnerFiles } from "./owner-files.js";
/** The agents the protected paths hold for. */
type AgentKind = "orchestrator" | "worker";

/**
 * What an agent may not edit, for the orchestrator and workers alike: one list, read by the
 * supervisor's permission callback and the PreToolUse hook. Before, the orchestrator's limits
 * lived in the hook and a worker had none (it could rewrite the main checkout's gates).
 */

/** Files no agent edits in the main checkout. */
export const PROTECTED_FILES = ["orchid.config.json", ".claude/settings.json", ".claude/settings.local.json"] as const;
/** The settings files' name, a pattern: `.claude/settings*.json` matches by name anywhere, in any checkout. */
export const SETTINGS_NAME = "settings*.json";
/** The settings rule, made from SETTINGS_NAME (round 13): a written glob is judged against the same pattern (PROTECTED_NAMES). */
const SETTINGS = new RegExp(`(^|/)\\.claude/${SETTINGS_NAME.replace(".", "\\.").replace("*", "[^/]*")}$`);
/** The ledger's name, a pattern: `orchid.db`, `orchid.db-wal` and the like. */
const LEDGER_NAME = "orchid.db*";

/**
 * Every name a protected path below is made of (round 13), as a name pattern (`*` is any text): the
 * folders the rules name, the settings and ledger patterns the rules are made from, and the files
 * matched by name. A shell word bash may still rewrite is judged as each of these its pattern may
 * meet (src/authority/bash.ts writtenProblem). A rule that names a new name adds it here.
 */
export const PROTECTED_NAMES: readonly string[] = [".git", ".gitconfig", ".config", "git", ".claude", SETTINGS_NAME, ".orchid", LEDGER_NAME, "supervisor.json", "orchid.config.json", "ROADMAP.md"];

/** PROTECTED_NAMES and each name of the configured owner-direction files (`docs` and `PLAN.md` for docs/PLAN.md, #343). */
export function protectedNames(owner: OwnerFiles): readonly string[] {
  return [...new Set([...PROTECTED_NAMES, ...owner.roadmaps.flatMap((f) => f.split("/"))])];
}

/** The protected files at a checkout's top, by path (a folder written whole must not hold them): the owner's settings and config, and the roadmaps (#343). */
export function protectedTopFiles(owner: OwnerFiles): readonly string[] {
  return [...PROTECTED_FILES, ...owner.roadmaps];
}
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
  // The models sessions run on (#256): a lower floor or a remapped tier puts critical work on a
  // weaker model, and allowTop spends more usage. An agent changing them waits for the owner.
  "model", "models",
  // Which paths a merge settles by rebuilding them (#339 P8): an agent naming sources there would
  // have `orchid stream regenerate` drop main's side of a source conflict, with CI still green.
  "generated",
  // Which file is the roadmap (#343): the protected paths follow it, so moving it would unprotect
  // the roadmap Orchid plans from and protect a file of the agent's choosing.
  "roadmap",
  // The orchestrator's role note appears with the owner's preferences (#424).
  "roleNote",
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

/**
 * `config` with every owner key as `owner` has it (unset where `owner` has none): the one way the
 * watch puts a forged config back and the in-process readers take the owner-approved keys
 * (src/authority/trusted-config.ts). The rest of `config` is kept; neither argument is changed.
 */
export function withOwnerKeys(config: Record<string, unknown> | undefined, owner: Record<string, unknown> | undefined): Record<string, unknown> {
  const out = { ...(config ?? {}) };
  for (const k of OWNER_CONFIG_KEYS) {
    const was = configValue(owner, k);
    setConfigValue(out, k, was === null ? undefined : was);
  }
  return out;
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
  /** A worker's own temp folder (its TMPDIR), when known: it may edit there too (#617). */
  tmp?: string;
}

/**
 * What an edit does to a text: the text after it, or why it does not apply (`missing`: an old_string
 * is not there; `ambiguous`: one is there more than once and replace_all is off; `breaks`: a
 * replace_all deletion whose matches are followed by a line break in some places and not in others).
 */
type Applied = { after: string } | { missing: true } | { ambiguous: true } | { breaks: true };

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function applyEdit(tool: string, input: Record<string, unknown>, current: string): Applied {
  if (tool === "Write") return typeof input.content === "string" ? { after: input.content } : { missing: true };
  const apply = (at: Applied, e: Record<string, unknown>): Applied => {
    if (!("after" in at)) return at;
    const text = at.after;
    const from = String(e.old_string ?? "");
    const to = String(e.new_string ?? "");
    if (!from) return { after: to + text };
    const count = text.split(from).length - 1;
    if (count === 0) return { missing: true };
    // Claude Code's Edit refuses an old_string that is not unique; Orchid cannot tell which one lands.
    if (count > 1 && !e.replace_all) return { ambiguous: true };
    // With an empty new_string and an old_string that does not end in a line break, Claude Code's Edit
    // removes the line break after the match too, when the file has `old_string + "\n"` (seen on
    // 2.1.339): deleting `QZQ` from `purpQZQ\nose` joins the two lines. With replace_all it removes
    // every `old_string + "\n"` and leaves the matches with no line break after them; Orchid refuses
    // that mix rather than rely on the detail (the after-edit check in after-edit.ts backs this up).
    // The break is LF, or CRLF where the text still has one (the file as it is on disk, read raw):
    // there the tool's LF is the file's CRLF, so deleting ` (done)` at a line end of a Windows
    // roadmap takes the CRLF in that reading as it takes the LF in the tool's.
    const withBreak = new RegExp(escapeRegExp(from) + "\\r?\\n", "g");
    const eatsBreak = to === "" && !from.endsWith("\n") && new RegExp(withBreak.source).test(text);
    if (eatsBreak) {
      if (e.replace_all && (text.match(withBreak)?.length ?? 0) !== count) return { breaks: true };
      return { after: e.replace_all ? text.replace(withBreak, () => "") : text.replace(new RegExp(withBreak.source), () => "") };
    }
    if (e.replace_all) return { after: text.split(from).join(to) };
    return { after: text.replace(from, () => to) };
  };
  if (tool === "Edit") return apply({ after: current }, input);
  if (tool === "MultiEdit" && Array.isArray(input.edits)) return (input.edits as Record<string, unknown>[]).reduce(apply, { after: current });
  return { missing: true };
}

/**
 * The file as it would be after the edit, or undefined when Orchid cannot tell: an unknown tool, an
 * edit whose old_string is not in the text (the edit then matches text Orchid did not see), or one
 * whose old_string is in it more than once without replace_all.
 */
export function contentAfter(tool: string, input: Record<string, unknown>, current: string): string | undefined {
  const a = applyEdit(tool, input, current);
  return "after" in a ? a.after : undefined;
}

/** CRLF turned into LF and nothing else: a lone CR stays, as Claude Code's Edit reads a file. */
const crlfToLf = (text: string) => text.replace(/\r\n/g, "\n");

/** The edit's strings read through `eol`, like the file. */
function inputThrough(input: Record<string, unknown>, eol: (t: string) => string): Record<string, unknown> {
  const one = (e: Record<string, unknown>) => ({ ...e, ...(typeof e.old_string === "string" ? { old_string: eol(e.old_string) } : {}), ...(typeof e.new_string === "string" ? { new_string: eol(e.new_string) } : {}) });
  return Array.isArray(input.edits) ? { ...input, edits: (input.edits as Record<string, unknown>[]).map(one) } : one(input);
}

/** The edit's old and new strings, run together (to look for a lone CR in them). */
function editStrings(input: Record<string, unknown>): string {
  const all = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
  // Joined with NUL: a separator that could complete a CR at a string's end into a CRLF would hide it.
  return all.map((e) => `${typeof e.old_string === "string" ? e.old_string : ""}\0${typeof e.new_string === "string" ? e.new_string : ""}`).join("\0");
}

/**
 * Every way an edit may land on `current`, as before and after, or why Orchid cannot tell. Three
 * readings, the file and the edit's strings read alike: as they are; as Claude Code's Edit reads them
 * (CRLF turned into LF, a lone CR kept: verified on 2.1.339); and with every ending in LF (a lone CR
 * too). Claude's own reading must match, or the edit changes text Orchid did not see (`missing`).
 * An old_string found more than once in any reading is `ambiguous`. The readings that match must
 * agree on the result (`disagree`): a lone CR can make one old_string match a different place in
 * each reading, and Orchid would check one place while Claude edits another.
 */
function readingsOf(tool: string, input: Record<string, unknown>, current: string): { before: string; after: string }[] | CannotTell {
  if (tool === "Write") {
    const a = applyEdit(tool, input, current);
    return "after" in a ? [{ before: current, after: a.after }] : "missing";
  }
  // With no lone CR in the file or the edit, the raw reading is the tool's with CRLF put back: it
  // adds nothing, and an old_string starting or ending inside a CRLF would only split it there.
  const loneCr = /\r(?!\n)/.test(current) || /\r(?!\n)/.test(editStrings(input));
  const views = [...(loneCr ? [(t: string) => t] : []), crlfToLf, toLf].map((eol) => ({ before: eol(current), applied: applyEdit(tool, inputThrough(input, eol), eol(current)) }));
  if (views.some((v) => "ambiguous" in v.applied)) return "ambiguous";
  if (views.some((v) => "breaks" in v.applied)) return "breaks";
  if (!("after" in views[loneCr ? 1 : 0]!.applied)) return "missing";
  const out = views.flatMap((v) => ("after" in v.applied ? [{ before: v.before, after: v.applied.after }] : []));
  if (new Set(out.map((r) => toLf(r.after))).size === 1) return out;
  // Name the cause: a lone CR read two ways, or (with none) the line endings of the file and the edit.
  return loneCr ? "disagree" : "disagreeEndings";
}

type CannotTell = "missing" | "ambiguous" | "disagree" | "disagreeEndings" | "breaks";
const cannotTell: Record<CannotTell, (rel: string) => string> = {
  missing: (rel) => `Orchid can't find this edit's old_string in ${rel} as the Edit tool reads it (CRLF as LF, a lone CR kept), so it can't tell what the edit changes. Read the file again and edit text that is in it.`,
  ambiguous: (rel) => `This edit's old_string is in ${rel} more than once (as the file is, with CRLF read as LF, or with every line ending read as LF), so Orchid can't tell which one the edit changes. Include more of the surrounding text so it matches once.`,
  breaks: (rel) => `This edit deletes every match of its old_string in ${rel}, and some matches are followed by a line break and some are not; the Edit tool then removes some line breaks too, so Orchid can't tell exactly what changes. Put the line break in old_string, or delete the matches one at a time.`,
  disagree: (rel) => `This edit's old_string matches different text in ${rel} depending on how a lone CR in it is read, so Orchid can't tell which text the edit changes. Include more of the surrounding text so it matches the same place either way.`,
  disagreeEndings: (rel) => `This edit changes different text in ${rel} depending on whether its line endings are read as CRLF or LF, so Orchid can't tell which text the edit changes. Include the whole line, with its line break, in old_string.`,
};

function ownerSections(raw: string): string {
  // A CRLF roadmap and an LF edit of it hold the same purpose (#165).
  const text = toLf(raw);
  const a = text.indexOf(PURPOSE_START);
  const b = text.indexOf(PURPOSE_END);
  const purpose = a >= 0 && b > a ? text.slice(a, b) : a >= 0 ? text.slice(a) : "";
  const scope = releaseBlock(text);
  // With broken markers only the owner can tell which part belongs to the release.
  return JSON.stringify([purpose, scope ?? text, scope === undefined]);
}

function ownerKeys(text: string): string | undefined {
  try {
    // A UTF-8 BOM is not JSON; a config saved with one is read without it, not refused.
    const raw = JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown>;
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
   * For a `partial` rule, the files it is about, relative to a checkout's top: the config, or the
   * roadmaps the config names (ownerFiles, #343). Only these are the owner's; a file of the same
   * name elsewhere in the tree is the project's own.
   */
  files?: (owner: OwnerFiles) => readonly string[];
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
 * in a git tree that lands (`fold` "any", #308). `outside`: the path is in no checkout and no place of
 * the project, so the project's own files matched by name (the roadmap, orchid.config.json: the
 * `partial` rules) are not it (round 14: `/tmp/x/ROADMAP.md` is not the project's roadmap).
 * `partialAt` "top": those are the checkout's own only at the path the config gives (round 16,
 * #343); "any": a file of the same name anywhere (a path Orchid can't place may be the one).
 * `owner`: the owner-direction files, from the config (owner-files.ts), never a list of its own.
 */
function protectedHit(rel: string, kind: AgentKind, mainCheckout: boolean, owner: OwnerFiles, outside = false, partialAt: "top" | "any" = "any", fold: Fold = "host"): Protected | undefined {
  const key = (name: string) => pathKey(name, fold);
  const folded = key(rel);
  return PROTECTED.find((p) => {
    if (!p.partial) return p.match(folded, kind, mainCheckout, key);
    if (outside) return false;
    const files = p.files!(owner);
    return partialAt === "top" ? files.some((f) => key(f) === folded) : files.some((f) => key(path.posix.basename(f)) === path.posix.basename(folded));
  });
}

/** Whether `rel` is one of `files` (the checkout's orchid.config.json, its configured roadmap) as the file system compares names. */
const isOwn = (rel: string, files: readonly string[], fold: Fold = "host") => files.some((f) => pathKey(rel, fold) === pathKey(f, fold));

export const PROTECTED: readonly Protected[] = [
  // `.git ` and `.git.` too (PR #283 review): Windows opens them as `.git`, and elsewhere they are a
  // repository a `.git` file can name (`gitdir: ../.git `) whose config would then be the agent's.
  { match: (rel) => segments(rel).some((s) => /^\.git[. ]*$/.test(s)), why: () => "Agents do not edit .git.", under: ["config"] },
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
    // Matched through `files` (protectedHit), as the roadmap is.
    match: () => false,
    files: () => [CONFIG_NAME],
    why: () =>
      `${OWNER_CONFIG_KEYS.slice(0, 6).join(", ")}, the permission lists, the forge and merge settings, and what Orchid may spend (maxStreams, lanes, usage, allowApiBilling or apiBudget), the models it runs on (model, models) and the generated paths a merge rebuilds (generated) in orchid.config.json are the owner's, as are the roadmap path (roadmap) and role note (roleNote). Change other keys only, with the Edit tool.`,
    partial: "config",
  },
  // The roadmaps the config names (#343): where Orchid reads the purpose and the plan from.
  { match: () => false, files: (owner) => owner.roadmaps, why: (rel) => `Only the owner changes the purpose section of ${rel} and its release scope. Edit the rest with the Edit tool.`, partial: "purpose" },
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

/**
 * A path relative to the main checkout or the worktree; else relative to another place of the project
 * (a stream's worktree or clone, src/authority/places.ts); else as written, `outside` all of them.
 * The places are asked only for a path in neither tree.
 */
function relativeTo(file: string, root: string, worktree?: string): { rel: string; mainCheckout: boolean; outside?: boolean } {
  const inTree = worktree ? inside(worktree, file) : undefined;
  if (inTree !== undefined) return { rel: inTree, mainCheckout: false };
  const inRoot = inside(root, file);
  if (inRoot !== undefined) return { rel: inRoot, mainCheckout: true };
  for (const place of projectPlaces(root)) {
    const rel = inside(place, file);
    if (rel !== undefined) return { rel, mainCheckout: false };
  }
  return { rel: file.split(path.sep).join("/"), mainCheckout: false, outside: true };
}

/**
 * Why an agent's shell may not write `file`, or undefined. A shell write's result cannot be read
 * before it happens, so files an edit may change in part (the config, ROADMAP.md) are refused
 * whole here. `file` is absolute, or relative when Orchid cannot tell where the command runs: it
 * is then judged by its name.
 */
export function shellWriteProblem(file: string, scope: { kind: AgentKind; root: string; worktree?: string }, relative: "unplaced" | "checkout" = "unplaced"): string | undefined {
  return refuseUnresolvable(() => shellWriteProblemIn(file, scope, relative));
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

function shellWriteProblemIn(file: string, scope: { kind: AgentKind; root: string; worktree?: string }, relative: "unplaced" | "checkout"): string | undefined {
  const device = deviceProblem(file);
  if (device) return device;
  const placed = path.isAbsolute(file) || relative === "checkout";
  const { rel, mainCheckout, outside } = path.isAbsolute(file) ? relativeTo(file, scope.root, scope.worktree) : { rel: path.posix.normalize(file.split(path.sep).join("/")), mainCheckout: false, outside: false };
  // The checkout's own roadmap and orchid.config.json are where the config puts them (round 16,
  // #343), as editProblem and protectedChange read them: another ROADMAP.md deeper in the tree is the
  // project's own file. A path Orchid can't place (relative to an unknown folder) may be the one.
  const owner = ownerDirection(scope.root);
  const hit = protectedHit(rel, scope.kind, mainCheckout, owner, outside, placed ? "top" : "any");
  if (hit) return hit.why(rel);
  // A folder the roadmap is in (docs for docs/ROADMAP.md): renamed away, deleted, or replaced by a
  // link or another tree, it takes the roadmap with it (#343 review), as a link there does on a branch.
  const held = outside ? undefined : ownerFileUnder(rel, owner);
  return held ? `${rel} holds ${held}, the owner's roadmap: moving, deleting or replacing ${rel} changes it. Change the files in ${rel} one by one instead.` : undefined;
}

/**
 * The owner-direction file under the folder `rel` (docs/ROADMAP.md under docs), names compared as
 * `fold` says, or undefined: THE rule for a folder above one, used by the shell checks (a folder
 * moved, deleted or written over) and by protectedUnder (a link at that folder on a branch).
 */
function ownerFileUnder(rel: string, owner: OwnerFiles, fold: Fold = "host"): string | undefined {
  const folder = `${pathKey(path.posix.normalize(rel).replace(/\/+$/, ""), fold)}/`;
  return owner.roadmaps.find((f) => pathKey(f, fold).startsWith(folder));
}

/**
 * The rule a branch's change to `rel` falls under as seen from the main checkout once merged: the
 * one rule protectedChange() applies. A git tree is checked out on Windows and macOS too, so its
 * names are folded as every OS folds them, whatever OS Orchid runs on (#308): on Linux
 * `roadmap.md` and `.claude/settings.json.` are files of their own, but not where the owner checks out.
 */
const landingHit = (rel: string, owner: OwnerFiles) => protectedHit(rel, "orchestrator", true, owner, false, "any", "any");

/**
 * A protected path that could lie under `rel`, as the landing rule folds names, or undefined: the
 * path that a symlink or a submodule link at `rel` would make whatever its target holds
 * (`.claude` -> `.claude/settings.json`). The name `rel` itself must be what makes it protected,
 * so a link at `docs/x` puts nothing out of sight: what it points to is in the tree under its own
 * name, and judged there. Shared by every check of a link at a folder (#326). A folder the
 * configured roadmap is in (`docs` for docs/ROADMAP.md, #343) is one too.
 */
export function protectedUnder(rel: string, owner: OwnerFiles): string | undefined {
  for (const rule of PROTECTED) {
    for (const name of rule.under ?? []) {
      // Met by the rule that names it, so the example is that rule's own file.
      const below = `${rel}/${name}`;
      if (protectedHit(below, "orchestrator", true, owner, false, "any", "any") === rule) return below;
    }
  }
  return ownerFileUnder(rel, owner, "any");
}

/**
 * Whether a branch's change to `rel` can need the owner before it lands, by its path alone: the
 * paths protectedChange() may hold, so a reader of what a branch changes reads only these (#308).
 */
export const isProtectedPath = (rel: string, owner: OwnerFiles): boolean => landingHit(rel, owner) !== undefined;

/**
 * Why a change to `rel` (relative to the repository) on a branch must wait for the owner before it
 * lands, or undefined. The same list as for edits, as seen from the main checkout once merged: for
 * the root orchid.config.json only its owner keys count, and for ROADMAP.md only the purpose and release scope.
 * `before`/`after` are the file's text on the base and the branch (undefined: absent). `owner`: the
 * owner-direction files from the main checkout's config (ownerFiles, #343).
 */
export function protectedChange(rel: string, before: string | undefined, after: string | undefined, owner: OwnerFiles): string | undefined {
  const hit = landingHit(rel, owner);
  if (!hit) return undefined;
  // Another spelling of the owner's file (ORCHID.CONFIG.JSON, ROADMAP.md.) is a file of its own
  // here, so its own before and after say nothing: on Windows or macOS it replaces the owner's.
  for (const name of [CONFIG_NAME, ...owner.roadmaps]) {
    if (rel !== name && isOwn(rel, [name], "any")) return `${rel} is ${name} on Windows and macOS, so it would replace the owner's ${name} there.`;
  }
  if (!isOwn(rel, hit.files?.(owner) ?? [rel], "any")) return undefined;
  if (hit.partial === "config") {
    const a = ownerKeys(before ?? "{}");
    const b = ownerKeys(after ?? "{}");
    return a !== undefined && a === b ? undefined : hit.why(rel);
  }
  if (hit.partial === "purpose") return ownerSections(before ?? "") === ownerSections(after ?? "") ? undefined : hit.why(rel);
  return hit.why(rel);
}

/**
 * What of the file an edit names is protected, for checking the file after the edit lands
 * (after-edit.ts): the whole file, or for the checkout's orchid.config.json and ROADMAP.md the part
 * that is the owner's, read from a text (undefined: the file is absent). Undefined when the file is
 * not on the protected list for this agent, or Orchid cannot tell where it is. The same reading of the
 * path as editProblem, so the two never disagree on which file is meant.
 */
export interface GuardedFile {
  /** The file, absolute. */
  file: string;
  /** Relative to `checkout`, with `/`. */
  rel: string;
  /** The checkout it is in: the main one or the worktree. */
  checkout: string;
  kind: "whole" | "config" | "purpose";
  part: (text: string | undefined) => string | undefined;
}

export function guardedFile(req: EditRequest): GuardedFile | undefined {
  try {
    const file = String(req.input.file_path ?? req.input.notebook_path ?? "");
    if (!file) return undefined;
    const abs = path.resolve(path.isAbsolute(file) ? file : (req.worktree ?? req.root) + path.sep + file);
    const inTree = req.worktree ? inside(req.worktree, abs) : undefined;
    const rel = inTree ?? inside(req.root, abs);
    if (rel === undefined) return undefined;
    const checkout = inTree !== undefined ? req.worktree! : req.root;
    const owner = ownerDirection(req.root);
    const hit = protectedHit(rel, req.kind, inTree === undefined, owner);
    if (!hit) return undefined;
    // A config or roadmap of the same name elsewhere in the tree is the project's own file.
    if (hit.partial && !isOwn(rel, hit.files!(owner))) return undefined;
    if (hit.partial === "config") return { file: real(abs), rel, checkout, kind: "config", part: (t) => ownerKeys(t ?? "{}") };
    if (hit.partial === "purpose") return { file: real(abs), rel, checkout, kind: "purpose", part: (t) => ownerSections(t ?? "") };
    return { file: real(abs), rel, checkout, kind: "whole", part: (t) => t };
  } catch (e) {
    if (e instanceof UnresolvablePath) return undefined;
    throw e;
  }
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
  // The worker's own temp folder holds nothing of the owner's or of Orchid's; links are followed (inside reads real paths).
  if (req.kind === "worker" && req.tmp && inTree === undefined && inside(req.tmp, abs) !== undefined) return undefined;
  if (req.kind === "worker" && req.worktree && inTree === undefined) return `${file} is outside your worktree (${req.worktree}). Workers edit only inside their own worktree.`;
  const rel = inTree ?? inside(req.root, abs);
  if (rel === undefined) return req.kind === "worker" ? undefined : `${file} is outside the project.`;
  const mainCheckout = inTree === undefined;
  const owner = ownerDirection(req.root);
  const hit = protectedHit(rel, req.kind, mainCheckout, owner);
  if (!hit) return undefined;
  // A config or roadmap of the same name elsewhere in the tree is the project's own file, not Orchid's.
  if (hit.partial && !isOwn(rel, hit.files!(owner))) return undefined;
  if (hit.partial === "config") {
    if (mainCheckout) return "orchid.config.json in the main checkout is the owner's. If your work needs a change, ask with `orchid question ask`.";
    // Every reading of the edit (readingsOf) must keep the owner's keys.
    const current = existsSync(abs) ? readRegularFile(abs, PROJECT_FILE_MAX) : "{}";
    const readings = readingsOf(req.tool, req.input, current);
    if (typeof readings === "string") return cannotTell[readings](rel);
    if (readings.some((r) => ownerKeys(r.after) === undefined || ownerKeys(r.after) !== ownerKeys(r.before))) return hit.why(rel);
    return undefined;
  }
  if (hit.partial === "purpose") {
    const current = existsSync(abs) ? readRegularFile(abs, PROJECT_FILE_MAX) : "";
    const readings = readingsOf(req.tool, req.input, current);
    if (typeof readings === "string") return cannotTell[readings](rel);
    if (readings.some((r) => ownerSections(r.after) !== ownerSections(r.before))) return hit.why(rel);
    return undefined;
  }
  return hit.why(rel);
}
