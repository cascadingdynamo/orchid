import { existsSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import type { Actor } from "../authority/actor.js";
import { requireOwnerDecision } from "../authority/owner-only.js";
import { real } from "../authority/real-path.js";
import type { Project } from "../ledger/project.js";
import { makePrivateFolder, readPrivateFile, writePrivateFile } from "../setup/private-file.js";
import { holds, notYoursAlone, preferenceFile } from "../setup/user-paths.js";
import { LINE_BREAK } from "../text/lines.js";
import { PREFERENCE_PREFIX } from "./intent.js";

/** Standing owner intent (#424). One answer per topic and role. No question or agent draft. */
type Role = "orchestrator" | "worker";
type Scope = "project" | "global";
interface Preference {
  scope: Scope;
  role: Role | "all";
  key: string;
  text: string;
}

export const PREFERENCE_HELP = "Use one sentence such as “Always report roadmap progress as X of Y.” For formatting, try “Always use bullets for handoffs.” For routine work, try “Always read the plan before editing.” Add “For workers” or “Across all projects” to change its scope.";
export const preferenceSaved = (p: Preference) => `Saved for ${p.role === "all" ? "all roles" : p.role === "worker" ? "workers" : "the orchestrator"} in ${p.scope === "global" ? "all projects" : "this project"}.`;
const RULE = "Preferences cannot change safety rules, permissions, verification requirements or protected settings.";
const BUDGET = 2000; // Advice only. Never truncate or evict an answer.
/** A refusal safe to show the owner. Other failures may contain private file or ledger details. */
export class PreferenceProblem extends Error {}

/**
 * Accept whole, positive descriptions of presentation and ordinary workflow. Do not put arbitrary
 * owner text in a system prompt, even if it starts with "always". The same check is made on read.
 * The topic, not the opening verb or the value, identifies an answer a later turn replaces.
 */
const SUBJECT = /^(?:(?:weekly|daily|final|project|task|release|review|milestone|roadmap|work|build|test|ci|pr|stream|issue|progress|sprint|commit|pull request)(?: #?\d+)? )?(?:roadmap|status|progress|results?|findings?|changes?|plans?|commits?|failures?|summar(?:y|ies)|notes?|reviews?|metrics?|checklists?|checks?|counts?|times?|dates?|durations?|estimates?|repl(?:y|ies)|messages?|updates?|hand-?offs?|reports?|status updates?|progress updates?)(?: #?\d+)?$/;
const LAYOUT = /^(?:bullets?|bullet points?|(?:numbered|bulleted|ordered|unordered) lists?|tables?|markdown(?: tables?)?|plain text|prose|paragraphs?|checklists?|one line|short sentences?|json)$/;
const STYLE = /^(?:brief|short|concise|terse|succinct|detailed|direct|friendly|formal|informal|conversational|polite|simple|plain|clear|precise|technical|under \d+ (?:words|lines|sentences|bullets))$/;
const LANG = /^(?:english|spanish|french|german|italian|portuguese|japanese|korean|chinese|mandarin|dutch|polish|russian|swedish|hindi|arabic|plain english|british english|american english)$/;
const DETAIL = /^(?:a |an |the )?(?:(?:short|one-line|brief|concise|numbered) )?(?:summary|headline|next steps?|blockers?|risks?|progress|test results?|tests run|check results?|file paths?|line numbers?|issue numbers?|pr links?|links?|citations?|examples?|dates?|timestamps?|changes?|findings?|recommendations?|plan|outcome|bottom line|x of y)$/;

/** Normalize only a recognized noun. Keep its qualifiers and number, e.g. milestone 2. */
function singular(s: string): string {
  return s.replace(/ #(\d+)/g, " $1").replace(/\b\w+(?= \d+$|$)/, (word) =>
    /^(?:status|progress)$/.test(word) ? word : word.replace(/ies$/, "y").replace(/s$/, ""));
}

function subject(s: string): string | undefined {
  const name = s
    .replace(/^(?:the|your|my|our|each|every|all) /, "")
    .replace(/^(?:responses?|answers?|replies|reply|messages?|it)$/, "reply")
    .replace(/^(?:status )?(?:updates?|reports?|messages?)$/, "update")
    .replace(/^roadmap (?:status|(?:progress )?(?:updates?|reports?))$/, "roadmap progress")
    .replace(/\bhand-off/, "handoff");
  return SUBJECT.test(name) ? singular(name) : undefined;
}

function topic(text: string): string | undefined {
  const s = text.toLowerCase();
  const format = (what: string, value: string) => {
    const target = subject(what);
    if (!target) return;
    const v = value.replace(/^(?:a|an|the) /, "").replace(/ (?:format|tone|language)$/, "");
    if (LAYOUT.test(v)) return `layout:${target}`;
    if (LANG.test(v)) return `language:${target}`;
    if (v.split(" and ").every((part) => STYLE.test(part))) return `style:${target}`;
    if (/^(?:x of y|x\/y|n of m|n\/m|done of total|completed out of total|counts?|percentages?|percents?|%|numbers?|fractions?|ratios?|iso 8601|yyyy-mm-dd|utc|minutes?|seconds?)$/.test(v)) return `format:${target}`;
    return undefined;
  };
  const report = /^(?:show|report|display|describe|format|present|write|give|express) (.+?) (?:as|in|using|with) (.+)$/.exec(s);
  const display = report && format(report[1]!, report[2]!);
  if (display) return display;
  const keep = /^keep (.+?) ((?:under \d+ )?\w+(?: and \w+)?)$/.exec(s);
  if (keep) return format(keep[1]!, keep[2]!);
  const role = /^(?:be|stay) (.+)$/.exec(s);
  if (role) return format("replies", role[1]!);
  if (/^(?:speak|communicate|write|reply|respond|answer) (?:briefly|clearly|concisely|directly|plainly|politely)$/.test(s)) return "style:reply";
  const speak = /^(?:reply|respond|write|communicate|speak|answer)(?: to me)? (?:in|with) (.+)$/.exec(s);
  if (speak) return format("replies", speak[1]!);
  const use = /^(?:use |never use |do not use |avoid |no )?(.+?)(?: (?:in|for|on) (.+))?$/.exec(s);
  if (use) {
    const target = subject(use[2] ?? "replies");
    if (target && /^(?:emojis?|jargon|exclamation marks?)$/.test(use[1]!)) return `${use[1]!.replace(/s$/, "")}:${target}`;
    const key = format(use[2] ?? "replies", use[1]!);
    if (key) return key;
  }
  const terse = /^(?:write |use |prefer )?(\w+) (.+)$/.exec(s);
  if (terse && STYLE.test(terse[1]!)) return format(terse[2]!, terse[1]!);
  const add = /^(?:include|mention|list|show|provide) (.+?)(?: (?:in|with|on) (.+))?$/.exec(s);
  if (add && DETAIL.test(add[1]!)) {
    const target = subject(add[2] ?? "replies");
    if (target) return `include:${target}:${singular(add[1]!.replace(/^(?:a|an|the) /, "").replace(/^(?:short|one-line|brief|concise|numbered) /, ""))}`;
  }
  const lead = /^(start|begin|prefix|end|finish)(?: (.+?))? with (.+)$/.exec(s);
  // A quoted single-word label is data. Free-form quoted instructions are not a label.
  if (lead && (DETAIL.test(lead[3]!) || /^(?:["“']\[?[\w-]+\]?:?["”']|\[[\w-]+\])$/.test(lead[3]!))) {
    const target = subject(lead[2] ?? "replies");
    if (target) return `${/^(end|finish)$/.test(lead[1]!) ? "end" : "start"}:${target}`;
  }
  const step = /^(read (?:the )?(?:plan|task|spec|roadmap)|run (?:the )?(?:tests|checks|test suite)|(?:summari[sz]e|explain|review|list) (?:the )?(?:findings|plan|changes|risks|next steps)) (before|after) (?:you )?(edit(?:ing)?|commit(?:ting)?|implement(?:ing)?|starting work|making changes|each (?:commit|task))$/.exec(s);
  if (step) {
    const action = step[1]!.replace(" the ", " ").replace(/^summarise /, "summarize ").replace(/^run test suite$/, "run tests");
    const target = step[3]!.replace(/^each /, "").replace(/^committing$/, "commit").replace(/ing$/, "");
    return `workflow:${action}:${target}`;
  }
  return undefined;
}

/** undefined means ordinary conversation. null means explicit but unclear or outside the grammar. */
function stated(raw: string, roleNote = false): Preference | null | undefined {
  let text = raw.trim().replace(/[.!]$/, "").replace(/[ \t]+/g, " ").replace(/^actually,? /i, "").replace(/ instead$/i, "");
  let role: Role | undefined;
  let scope: Scope | undefined;
  let standing = roleNote;
  let ambiguous = false;
  // Only whole turns. A quote, issue excerpt or forwarded message never supplies a substring.
  for (;;) {
    const prefix = /^(please|always|from now on|going forward|i prefer(?: you to)?|i(?:'d|’d| would) like you to always|i want you to always|as a standing preference|(?:for|across|in) (?:all projects|every project|this project)|across projects|globally|(?:(?:for|as|i want) )?(?:the )?(?:workers?|orchestrators?)(?: should| must| to)?)[:,]? /i.exec(text);
    const m = prefix ?? /,? (from now on|going forward|(?:for|across|in) (?:all projects|every project|this project)|across projects|globally|for (?:the )?(?:workers?|orchestrators?))$/i.exec(text);
    if (!m) break;
    const token = m[1]!.toLowerCase();
    text = prefix ? text.slice(m[0].length) : text.slice(0, m.index);
    if (/workers?|orchestrators?/.test(token)) {
      const next = token.includes("worker") ? "worker" : "orchestrator";
      if (role && role !== next) ambiguous = true;
      role = next;
    } else if (/projects?|globally/.test(token)) {
      const next = token.includes("this") ? "project" : "global";
      if (scope && scope !== next) ambiguous = true;
      scope = next;
    } else if (token !== "please") standing = true;
  }
  if (!standing && !/^never /i.test(text)) return undefined;
  const key = topic(text);
  if (ambiguous || !key || LINE_BREAK.test(text)) return null;
  return { scope: scope ?? "project", role: role ?? "all", key, text: text[0]!.toUpperCase() + text.slice(1) + "." };
}

const id = (p: Preference) => `${p.role}:${p.key}`;

/** Validate the stored answer as well as its key. No repo, title, issue or task text is read. */
function checked(value: unknown, name: string, scope: Scope): Preference {
  const p = value as Preference;
  const rule = p && typeof p.text === "string" && stated(p.text, true);
  if (!rule || p.scope !== scope || !["all", "worker", "orchestrator"].includes(p.role) || rule.key !== p.key || rule.text !== p.text || id(p) !== name) throw new Error("Unrecognized preference.");
  return p;
}

/** A private folder inside a checkout (even another project, or via a link) is not a place for owner intent. */
function checkPlace(file: string, project: Project): void {
  const folder = path.dirname(file);
  const st = lstatSync(folder, { throwIfNoEntry: false });
  if (st && notYoursAlone(folder, st, "folder", process.getuid?.())) throw new Error("Use a private Orchid folder.");
  for (let dir of new Set([folder, real(folder)])) {
    if (holds(project.paths.root, dir)) throw new Error("Choose a private folder outside the project.");
    while (dir !== path.dirname(dir)) {
      if (existsSync(path.join(dir, ".git"))) throw new Error("Choose a folder outside all repositories.");
      dir = path.dirname(dir);
    }
  }
}

function shared(project: Project, file: string): Record<string, Preference> {
  if (!lstatSync(file, { throwIfNoEntry: false })) return {};
  checkPlace(file, project);
  const read = readPrivateFile(file, { check: (st) => st.nlink !== 1 ? "Use a file with one name." : notYoursAlone(file, st, "file", process.getuid?.()) });
  if (read.state !== "ok") throw new Error("Could not read cross-project preferences.");
  const values: unknown = JSON.parse(read.text);
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Unreadable preferences.");
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, checked(value, name, "global")]));
}

/** Do not lose an unrelated answer when two projects update the file at once. */
function saveShared(project: Project, file: string, p: Preference): void {
  const lock = file + ".lock";
  checkPlace(file, project);
  makePrivateFolder(path.dirname(file));
  mkdirSync(lock, { mode: 0o700 });
  try {
    const entries = shared(project, file);
    entries[id(p)] = p;
    writePrivateFile(file, JSON.stringify(entries, null, 2) + "\n");
  } finally {
    rmdirSync(lock);
  }
}

export interface PreferenceOptions {
  /** Trusted environment used to resolve Orchid's own files and the sandbox's private paths. */
  ownEnv?: NodeJS.ProcessEnv;
  preferenceNotice?: (line: string) => void;
  /** Under supervision, check owner writes before using a setting in a fresh system prompt. */
  checkOwner?: () => void;
}

const PRIVATE = "Orchid could not use preferences.json in its private folder. Check that it is readable, private, outside every repository and not being updated.";

/** The only writer. Caller provenance is checked before parsing even one word. */
export function recordPreference(project: Project, caller: Actor, raw: string, options: PreferenceOptions): Preference | undefined {
  requireOwnerDecision(caller);
  const p = stated(raw);
  if (p === undefined) return;
  if (!p) throw new PreferenceProblem(`No preference saved. ${RULE} ${PREFERENCE_HELP}`);
  if (p.scope === "global") {
    try {
      saveShared(project, preferenceFile(options.ownEnv), p);
    } catch {
      throw new PreferenceProblem(`No preference saved. ${PRIVATE}`);
    }
  } else project.ledger.setSetting(PREFERENCE_PREFIX + id(p), JSON.stringify(p));
  if (options.preferenceNotice)
    for (const role of ["orchestrator", "worker"] as const)
      if (p.role === "all" || p.role === role) preferenceBlock(project, role, options);
  return p;
}

/** One entry per topic. Project answers take precedence, and within each scope the role wins. */
export function preferenceBlock(project: Project, role: Role, options: PreferenceOptions, roleNote?: string): string[] {
  const lines = new Map<string, string>();
  const notice = options.preferenceNotice;
  const apply = (ps: Preference[]) => {
    for (const forWhom of ["all", role])
      for (const p of ps) if (p.role === forWhom) lines.set(p.key, p.text);
  };
  if (role === "orchestrator" && roleNote) {
    // A legacy note may be several sentences without a standing cue. It is never written as intent.
    const notes = typeof roleNote === "string" ? roleNote.trim().split(LINE_BREAK).filter(Boolean).flatMap((line) => line.split(/(?<=[.!]) +/)) : [];
    let missed = !notes.length;
    for (const sentence of notes) {
      const note = stated(sentence, true);
      if (note && note.role !== "worker" && note.scope !== "global") lines.set(note.key, sentence.trim());
      else missed = true;
    }
    if (missed) notice?.("Orchid could not use all of roleNote. " + PREFERENCE_HELP);
  }
  try {
    apply(Object.values(shared(project, preferenceFile(options.ownEnv))));
  } catch {
    notice?.(PRIVATE);
  }
  const local: Preference[] = [];
  let rows = project.ledger.settingsWithPrefix(PREFERENCE_PREFIX);
  if (rows.length && options.checkOwner) {
    // A new session may start between the write of a forged setting and the watch's next tick.
    try {
      options.checkOwner();
      rows = project.ledger.settingsWithPrefix(PREFERENCE_PREFIX);
    } catch {
      rows = [];
      notice?.("Orchid could not check the project's preferences with its owner watch. They are left out of this prompt.");
    }
  }
  for (const { key, value } of rows) {
    try {
      local.push(checked(JSON.parse(value), key.slice(PREFERENCE_PREFIX.length), "project"));
    } catch {
      notice?.("Orchid could not read a project preference. Please restate it.");
    }
  }
  apply(local);
  if (!lines.size) return [];
  const block = ["## Owner preferences", RULE, ...Array.from(lines.values(), (s) => `- ${s}`), ""];
  if (block.join("\n").length > BUDGET) notice?.(`The ${role} prompt has over ${BUDGET} characters of owner preferences. All preferences still apply. Shorten them to save context.`);
  return block;
}
