import { trackedFiles } from "../git/gate-read.js";
import { consumeAnswer, isYes } from "../ledger/answers.js";
import { writeProtected } from "../authority/protected-write.js";
import { cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularBytes, readRegularFile } from "../fs/regular-file.js";
import path from "node:path";
import { moveToArchive, requestArchive, saveRequest, type ArchiveRecommendation, type ArchiveRequest } from "../archive/archive.js";
import type { Ledger } from "../ledger/ledger.js";
import { readSkill, type Skill, type SkillsReport } from "./skills.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * Skill management (Marc, 2026-12-05: skills, without "skill creep"). Self-written skills are
 * project know-how only, named `orchid-<name>`, capped per project, proposed on Discord before
 * they exist, and retired (archived, never deleted) once they stop being used. Installed skills
 * such as Superpowers are never shadowed or replaced.
 *
 * What Claude Code exposes, checked 2026-12-05 against code.claude.com/docs/en/skills, /hooks and
 * the Agent SDK pages: skills are files (`.claude/skills/<name>/SKILL.md`, plugins' `skills/`);
 * the Skill tool fires PreToolUse like any tool (a `/name` the owner types does not); one skill
 * is turned off with the `skillOverrides` setting, which does not reach plugin skills; a plugin
 * as a whole with `enabledPlugins`. There is no API to register or list skills beyond these.
 */

export const SKILL_PREFIX = "orchid-";
export const DRAFTS = ".orchid/skills/drafts";

// ---- usage ------------------------------------------------------------------

export interface SkillUse {
  count: number;
  last?: string;
  /** When Orchid first saw the skill installed, so "unused" has a start. */
  seen?: string;
}

const useKey = (name: string) => `skill.uses:${name}`;
const activeKey = (agent: string) => `skill.active:${agent}`;

/** The name the Skill tool calls a skill by: plugin skills are `<plugin>:<skill>`. */
export const usageName = (s: Pick<Skill, "name" | "plugin">) => (s.plugin ? `${s.plugin.split("@")[0]}:${s.name}` : s.name);

export function skillUse(ledger: Ledger, name: string): SkillUse {
  return JSON.parse(ledger.getSetting(useKey(name)) ?? '{"count":0}') as SkillUse;
}

/** The Skill tool was called: count it, and remember which skill this agent is working under. */
export function recordSkillUse(ledger: Ledger, name: string, agent: string | undefined, now = new Date()): void {
  const u = skillUse(ledger, name);
  ledger.setSetting(useKey(name), JSON.stringify({ ...u, count: u.count + 1, last: now.toISOString(), seen: u.seen ?? now.toISOString() }));
  if (agent) ledger.setSetting(activeKey(agent), name);
  ledger.logEvent("skill.used", { skill: name, agent: agent ?? null }, "hook");
}

/** A file written while a skill was in use: part of that skill's residue if it is ever retired. */
export function recordSkillWrite(ledger: Ledger, agent: string | undefined, file: string): void {
  const skill = agent ? ledger.getSetting(activeKey(agent)) : undefined;
  if (skill) ledger.logEvent("skill.wrote", { skill, file }, "hook");
}

/** Note first sight of every listed skill (the start of its "unused" clock). */
export function markSeen(ledger: Ledger, skills: Skill[], now = new Date()): void {
  for (const s of skills) {
    const u = skillUse(ledger, usageName(s));
    if (!u.seen) ledger.setSetting(useKey(usageName(s)), JSON.stringify({ ...u, seen: now.toISOString() }));
  }
}

// ---- proposals ----------------------------------------------------------------

export interface Proposal {
  name: string;
  /** The project skill this one changes, or undefined for a new skill. */
  extends?: string;
  /** Why no existing skill fits, for a new one. */
  noneFits?: string;
  by: string;
  question: number;
  status: "asked" | "added" | "refused";
}

const proposalKey = (name: string) => `skill.proposal:${name}`;
export const proposalTag = (name: string) => `skill-proposal:${name}`;

export function projectSkills(report: SkillsReport): Skill[] {
  return report.skills.filter((s) => s.source === "project");
}

/**
 * Propose the draft at `.orchid/skills/drafts/<name>/SKILL.md` to the owner. A new skill must be
 * named orchid-<name>, must not share a name with any installed skill, must say why no existing
 * one fits, and must fit under the cap. Extending a project skill replaces its SKILL.md.
 */
export function proposeSkill(
  ledger: Ledger,
  root: string,
  report: SkillsReport,
  input: { name: string; extends?: string; noneFits?: string; by: string; cap: number },
): Proposal {
  const target = input.extends ?? input.name;
  if (!target.startsWith(SKILL_PREFIX)) throw new Error(`Orchid's skills are named ${SKILL_PREFIX}<name> (got "${target}"), so they never shadow an installed skill.`);
  const draft = path.join(root, DRAFTS, input.name, "SKILL.md");
  if (!existsSync(draft)) throw new Error(`Write the draft first: ${path.join(DRAFTS, input.name, "SKILL.md")} (frontmatter name and description, then the steps).`);
  const meta = readSkill(draft, input.name);
  if (meta.description.length < 20) throw new Error("The draft needs a description: one line on when to use it (frontmatter `description:`).");
  const mine = projectSkills(report);
  if (input.extends) {
    if (!mine.some((s) => s.name === input.extends)) throw new Error(`${input.extends} is not one of this project's skills (orchid skills to list them).`);
  } else {
    const clash = report.skills.find((s) => s.name === input.name || s.name.replace(/^[\w-]+:/, "") === input.name);
    if (clash) throw new Error(`A skill named ${input.name} already exists (${clash.source}${clash.plugin ? `, ${clash.plugin}` : ""}). Extend it instead, or pick another name.`);
    if (!input.noneFits || input.noneFits.trim().length < 15) {
      const ours = mine.filter((s) => s.name.startsWith(SKILL_PREFIX)).map((s) => s.name);
      throw new Error(`Extend an existing skill (--extends <name>${ours.length ? `: ${ours.join(", ")}` : ""}), or say why none fits (--none-fits "...").`);
    }
    const count = mine.filter((s) => s.name.startsWith(SKILL_PREFIX)).length;
    if (count >= input.cap) throw new Error(`The project has ${count} of its ${input.cap} skills. Merge or retire one first (orchid skills merge|retire).`);
  }
  const open = getProposal(ledger, input.name);
  if (open?.status === "asked") return open;
  const q = ledger.askQuestion({
    agent_id: proposalTag(input.name),
    kind: "confirm",
    text: input.extends
      ? `Update the skill ${input.extends} with ${input.by}'s draft? It is for: ${meta.description}\nThe current version is archived, not deleted.`
      : `Add a new project skill, ${input.name}? It is for: ${meta.description}\nWhy no existing skill fits: ${input.noneFits!.trim()}`,
    recommend: "approve",
    why: input.extends ? "It improves a skill you already have, and the old version is archived." : "It is under the skill cap and says why no existing skill fits.",
  });
  const p: Proposal = { name: input.name, extends: input.extends, noneFits: input.noneFits, by: input.by, question: q.id, status: "asked" };
  ledger.setSetting(proposalKey(input.name), JSON.stringify(p));
  ledger.logEvent("skill.proposed", { ...p }, input.by);
  return p;
}

export function getProposal(ledger: Ledger, name: string): Proposal | undefined {
  const raw = ledger.getSetting(proposalKey(name));
  return raw ? (JSON.parse(raw) as Proposal) : undefined;
}

/** Install the approved proposals; mark refused ones. A replaced SKILL.md goes to the archive. */
export function applyProposals(ledger: Ledger, root: string, now = new Date(), by?: string): Proposal[] {
  const done: Proposal[] = [];
  for (const q of ledger.listQuestions()) {
    if (!q.agent_id?.startsWith("skill-proposal:") || q.status === "open") continue;
    const p = getProposal(ledger, q.agent_id.slice("skill-proposal:".length));
    if (!p || p.status !== "asked" || p.question !== q.id) continue;
    consumeAnswer(ledger, q);
    if (!isYes(q)) {
      ledger.setSetting(proposalKey(p.name), JSON.stringify({ ...p, status: "refused" }));
      ledger.logEvent("skill.refused", { name: p.name, question: q.id }, by);
      continue;
    }
    const draftDir = path.join(root, DRAFTS, p.name);
    const target = path.join(".claude", "skills", p.extends ?? p.name);
    if (p.extends && existsSync(path.join(root, target, "SKILL.md"))) {
      const copy = path.join(target, "SKILL.md");
      // Archive a copy of the version being replaced, then overwrite it.
      mkdirSync(path.join(root, ".orchid", "tmp"), { recursive: true });
      const kept = path.join(".orchid", "tmp", `${p.extends}-SKILL.md`);
      cpSync(path.join(root, copy), path.join(root, kept));
      moveToArchive(root, [kept], { reason: `the previous ${p.extends} skill, replaced by an approved update`, by: p.by }, now);
      writeFileSync(path.join(root, copy), readRegularBytes(path.join(draftDir, "SKILL.md"), PROJECT_FILE_MAX));
    } else {
      mkdirSync(path.dirname(path.join(root, target)), { recursive: true });
      renameSync(draftDir, path.join(root, target));
    }
    const next = { ...p, status: "added" as const };
    ledger.setSetting(proposalKey(p.name), JSON.stringify(next));
    ledger.logEvent("skill.added", { name: p.extends ?? p.name, extends: p.extends ?? null, approved: { question: q.id, at: q.answered_at } }, by);
    done.push(next);
  }
  return done;
}

// ---- residue and retiring ----------------------------------------------------------

/** Where well-known skills leave their output, beyond `docs/<name>/`. */
const KNOWN_OUTPUT: Record<string, string[]> = { superpowers: ["docs/superpowers", "docs/plans"] };

export interface Residue {
  /** Files and folders to archive with the skill. */
  files: string[];
  /** Lines in docs and rules that mention the skill (left for a cleanup task, not edited here). */
  references: string[];
  /** Settings entries that name it. */
  settings: string[];
}

/** The files git tracks; none outside a repository. A list git can't give throws: never "nothing mentions it" (#322 review). */
function tracked(root: string): string[] {
  const r = trackedFiles(root);
  if (r.ok) return r.out;
  if (r.kind === "no-repo") return [];
  throw new Error(`Orchid can't look for what mentions the skill: ${r.why}. ${r.fix}`);
}

export function residue(ledger: Ledger, root: string, skill: { name: string; plugin?: string; dir?: string }): Residue {
  const base = (skill.plugin ?? skill.name).split("@")[0]!.replace(/^[\w-]+:/, "");
  const files = new Set<string>();
  for (const dir of [...(KNOWN_OUTPUT[base] ?? []), `docs/${base}`, `.${base}`]) if (existsSync(path.join(root, dir))) files.add(dir);
  for (const e of ledger.eventsSince(0, "skill.wrote")) {
    const p = e.payload as { skill?: string; file?: string };
    if (!p.file || (p.skill !== skill.name && !(skill.plugin && p.skill?.startsWith(`${base}:`)))) continue;
    const rel = path.relative(root, path.resolve(root, p.file)).split(path.sep).join("/");
    if (!rel.startsWith("../") && existsSync(path.join(root, rel)) && ![...files].some((f) => rel.startsWith(`${f}/`))) files.add(rel);
  }
  const references: string[] = [];
  const word = new RegExp(`(^|[^\\w-])${base.replace(/[-]/g, "\\-")}([^\\w-]|$)`, "i");
  for (const f of tracked(root)) {
    if (!/\.(md|mdx|txt)$/.test(f) || f.startsWith(".archive/") || [...files].some((x) => f === x || f.startsWith(`${x}/`))) continue;
    if (skill.dir && f.startsWith(skill.dir)) continue;
    let text = "";
    try {
      text = readText(path.join(root, f));
    } catch {
      continue;
    }
    text.split(LINE_BREAK).forEach((l, i) => {
      if (word.test(l)) references.push(`${f}:${i + 1}`);
    });
  }
  const settings: string[] = [];
  for (const f of [".claude/settings.json", ".claude/settings.local.json"]) {
    const text = existsSync(path.join(root, f)) ? readText(path.join(root, f)) : "";
    if (text && word.test(text)) settings.push(f);
  }
  return { files: [...files].sort(), references, settings };
}

export function formatResidue(r: Residue): string {
  return [
    r.files.length ? `Files it left: ${r.files.join(", ")}` : "No files left behind.",
    r.references.length ? `Mentions in docs (a cleanup task updates them): ${r.references.slice(0, 8).join(", ")}${r.references.length > 8 ? ` and ${r.references.length - 8} more` : ""}` : "",
    r.settings.length ? `Settings that name it: ${r.settings.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Ask to retire a skill: a project skill's folder and its residue move to the archive, a plugin is
 * turned off in the project's settings (its files are not the project's). Nothing happens until the
 * owner approves. `skillOnly` (Orchid's own retire check) looks for no plugin, so a plugin that shares
 * the skill's name is never turned off.
 */
export function requestRetire(
  ledger: Ledger,
  root: string,
  report: SkillsReport,
  input: { name: string; reason: string; by: string; context?: string; recommend?: ArchiveRecommendation; skillOnly?: boolean },
): { request: ArchiveRequest; residue: Residue } {
  const skill = report.skills.find((s) => s.name === input.name);
  const plugin = input.skillOnly ? undefined : report.plugins.find((p) => p.id === input.name || p.id.split("@")[0] === input.name);
  if (!skill && !plugin) throw new Error(`No skill or plugin named ${input.name} (orchid skills lists them).`);
  if (skill?.source === "orchid") throw new Error("Orchid's own skills are part of Orchid; they are not retired per project.");
  if (skill && skill.source === "user") throw new Error(`${input.name} is your personal skill (~/.claude/skills), not the project's. Turn it off here with orchid skills disable ${input.name}.`);
  const dir = skill?.source === "project" ? path.relative(root, path.dirname(skill.path)).split(path.sep).join("/") : undefined;
  const pluginId = plugin?.id ?? (input.skillOnly ? undefined : skill?.plugin);
  const res = residue(ledger, root, { name: input.name, plugin: pluginId, dir });
  const paths = [...(dir ? [dir] : []), ...res.files];
  const detail = [input.context ?? "", pluginId ? `The plugin ${pluginId} is turned off for this project (its files are not touched).` : "", formatResidue(res)].filter(Boolean).join("\n");
  if (!paths.length && !pluginId) throw new Error(`${input.name} has nothing in the project to archive.`);
  // A plugin with no residue still needs the question: requestArchive needs a path, so use the settings file's copy.
  const request = paths.length
    ? requestArchive(ledger, root, { paths, reason: input.reason, by: input.by, kind: `skill:${input.name}`, detail, after: { skill: input.name, disablePlugin: pluginId }, recommend: input.recommend })
    : askPluginOff(ledger, input, pluginId!, detail);
  ledger.setSetting(`skill.retire.refs:${request.id}`, JSON.stringify(res.references));
  return { request, residue: res };
}

function askPluginOff(ledger: Ledger, input: { name: string; reason: string; by: string }, plugin: string, detail: string): ArchiveRequest {
  const id = `p${Date.now().toString(36)}`;
  const q = ledger.askQuestion({ agent_id: `archive:${id}`, kind: "confirm", text: `Retire ${input.name}? Reason: ${input.reason}\n${detail}`, recommend: "approve", why: "Turning the plugin off is undone by turning it on again." });
  const r: ArchiveRequest = { id, paths: [], reason: input.reason, by: input.by, kind: `skill:${input.name}`, after: { skill: input.name, disablePlugin: plugin }, question: q.id, status: "asked" };
  saveRequest(ledger, r);
  return r;
}

function readJson(file: string): Record<string, unknown> {
  try {
    return JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Turn a plugin off for this project (`enabledPlugins` in .claude/settings.json). */
export function disablePlugin(root: string, id: string): void {
  const file = path.join(root, ".claude", "settings.json");
  const data = readJson(file);
  data.enabledPlugins = { ...((data.enabledPlugins as Record<string, boolean>) ?? {}), [id]: false };
  writeProtected(file, JSON.stringify(data, null, 2) + "\n", root);
}

/** Turn one skill off or on for this project, in .claude/settings.local.json (`skillOverrides`). */
export function setSkillOverride(root: string, name: string, value: "off" | "on"): void {
  const file = path.join(root, ".claude", "settings.local.json");
  const data = readJson(file);
  const overrides = { ...((data.skillOverrides as Record<string, string>) ?? {}) };
  if (value === "on") delete overrides[name];
  else overrides[name] = "off";
  data.skillOverrides = overrides;
  writeProtected(file, JSON.stringify(data, null, 2) + "\n", root);
}

/** After an approved retire: turn the plugin off, file the cleanup task for mentions, remember it. */
export function afterRetire(ledger: Ledger, root: string, r: ArchiveRequest, by?: string): void {
  const name = r.after?.skill;
  if (!name) return;
  if (r.after?.disablePlugin) disablePlugin(root, r.after.disablePlugin);
  const retired = new Set(retiredSkills(ledger));
  retired.add(name);
  if (r.after?.disablePlugin) retired.add(r.after.disablePlugin.split("@")[0]!);
  ledger.setSetting("skills.retired", JSON.stringify([...retired]));
  const refs = JSON.parse(ledger.getSetting(`skill.retire.refs:${r.id}`) ?? "[]") as string[];
  if (refs.length) {
    const id = `T-retire-${name}`.slice(0, 40);
    if (!ledger.getTask(id)) {
      ledger.addTask({
        id,
        title: `Update docs that mention the retired skill ${name}`,
        status: "inbox",
        roadmap_ref: `Cleanup: ${name} was retired. Keep what is still true in Orchid's docs, archive finished plans (orchid archive), and drop dead mentions: ${refs.slice(0, 20).join(", ")}`,
      });
    }
  }
  ledger.logEvent("skill.retired", { name, plugin: r.after?.disablePlugin ?? null, archived: r.paths, question: r.question ?? null }, by);
}

export function retiredSkills(ledger: Ledger): string[] {
  return JSON.parse(ledger.getSetting("skills.retired") ?? "[]") as string[];
}

/**
 * The project skills Orchid manages (#269): ones it added through a proposal the owner approved
 * (proposeSkill, then applyProposals), as the ledger records it. A name alone proves nothing: the
 * owner may hand-write an orchid- skill. Maps each name to its approval question.
 */
export function managedSkills(ledger: Ledger): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of ledger.eventsSince(0, "skill.added")) {
    const p = e.payload as { name?: string; extends?: string | null; approved?: { question?: number } };
    const proposal = p.name ? getProposal(ledger, p.name) : undefined;
    // A new skill Orchid added: its own proposal, approved, and that approval's question.
    if (p.name && !p.extends && proposal?.status === "added" && !proposal.extends && p.approved?.question === proposal.question) out.set(p.name, proposal.question);
  }
  return out;
}

/** The latest time Orchid saw a sign of use: a Skill call, a file written under it, or its addition or update. */
function lastSign(ledger: Ledger, name: string): { calls: number; lastCall?: string; lastWrite?: string; lastChange?: string } {
  const u = skillUse(ledger, name);
  const lastWrite = ledger.eventsSince(0, "skill.wrote").filter((e) => (e.payload as { skill?: string }).skill === name).at(-1)?.ts;
  const lastChange = ledger.eventsSince(0, "skill.added").filter((e) => (e.payload as { name?: string }).name === name).at(-1)?.ts;
  return { calls: u.count, lastCall: u.last, lastWrite, lastChange };
}

const day = (iso: string | undefined) => (iso ? iso.slice(0, 10) : undefined);

/** Inactivity alone is no case for archiving (#269): Orchid's own retire question recommends keeping. */
const KEEP: ArchiveRecommendation = { answer: "reject", why: "No sign of use is not proof the skill is unneeded, and keeping it costs little. Approve if you know it is no longer used." };

/**
 * Orchid-managed project skills with no sign of use for `days` get one question each, never again
 * once asked (#269; the owner's rule: Orchid manages the skills it creates and respects the skills it
 * inherits). Plugins, user skills, hand-written project skills and Orchid's bundled skills are never
 * offered. Inactivity is shown as what it is, next to the skill's purpose, anything recalled about it,
 * and what Orchid cannot see; Orchid recommends keeping it. Returns the names asked.
 */
export function suggestRetirements(ledger: Ledger, root: string, report: SkillsReport, days: number, now = new Date(), options: { recalled?: (name: string) => string[] } = {}): string[] {
  markSeen(ledger, report.skills, now);
  const asked: string[] = [];
  const cutoff = now.getTime() - days * 86_400_000;
  const managed = managedSkills(ledger);
  for (const s of projectSkills(report)) {
    const approval = managed.get(s.name);
    if (approval === undefined || ledger.getSetting(`skill.retire.asked:${s.name}`)) continue;
    const sign = lastSign(ledger, s.name);
    const seen = skillUse(ledger, s.name).seen;
    const latest = [sign.lastCall, sign.lastWrite, sign.lastChange, seen].filter((x): x is string => Boolean(x)).map(Date.parse).filter(Number.isFinite);
    if (!latest.length || Math.max(...latest) >= cutoff) continue;
    // Asked once, whatever the answer: a kept skill is not offered again (time passing is not new evidence).
    ledger.setSetting(`skill.retire.asked:${s.name}`, now.toISOString());
    const recalled = (options.recalled?.(s.name) ?? []).slice(0, 3);
    const context = [
      `Orchid added it after your approval (#${approval})${sign.lastChange ? ` on ${day(sign.lastChange)}` : ""}. It is for: ${s.description || "(no description)"}`,
      `What Orchid saw in ${days} days: Skill tool calls: ${sign.calls ? `${sign.calls} in all, the last on ${day(sign.lastCall)}` : "none"}; files written while it was in use: ${sign.lastWrite ? `the last on ${day(sign.lastWrite)}` : "none"}.`,
      "What Orchid cannot see: a /" + s.name + " you type yourself (Claude Code runs no hook for it, #11), or an agent that reads the skill without the Skill tool. So this is no proof it is unneeded.",
      ...(recalled.length ? ["Recalled about it:", ...recalled.map((r) => `- ${r}`)] : []),
      "Say no to keep it; Orchid will not ask about it again.",
    ].join("\n");
    try {
      requestRetire(ledger, root, report, { name: s.name, reason: `no sign of use by agents in ${days} days`, by: "orchid", context, recommend: KEEP, skillOnly: true });
      asked.push(s.name);
    } catch {
      // Nothing to archive in the project: skip it.
    }
  }
  return asked;
}

/** Usage lines for `orchid skills --usage`. */
export function usageLines(ledger: Ledger, report: SkillsReport, now = new Date()): string[] {
  const retired = new Set(retiredSkills(ledger));
  return report.skills.map((s) => {
    const u = skillUse(ledger, usageName(s));
    const ago = u.last ? `${Math.floor((now.getTime() - Date.parse(u.last)) / 86_400_000)}d ago` : "never";
    return `${s.name} (${s.source}${s.plugin ? ` · ${s.plugin}` : ""}): used ${u.count}x, last ${ago}${retired.has(s.name) ? " · retired" : ""}`;
  });
}
