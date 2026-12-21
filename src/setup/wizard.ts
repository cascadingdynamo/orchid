import { PRINCIPLES_FILE, writePrinciples } from "./principles.js";
import { existsSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";
import { writeProtected } from "../authority/protected-write.js";
import path from "node:path";
import { CONFIG_FILE } from "../config.js";
import type { ChatClient } from "../discord/chat.js";
import { inviteUrl } from "../discord/invite.js";
import { setupChannels } from "../discord/control.js";
import { initProject } from "../init.js";
import { firstRunProblem } from "../git/first-run.js";
import type { AttributionConfig } from "../attribution/attribution.js";
import { commandArgs, ORCHID_PLUGIN, ownerCommand, pluginInstallSteps } from "../plugin/plugin.js";
import { TEMPLATES, type TemplateName } from "../templates.js";
import type { Shell } from "../update/update.js";
import { formatChecks, machineChecks, projectChecks } from "./doctor.js";
import { orchidEnvFile, readEnvFile, writeEnvFile } from "./env.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * `orchid setup`: from a fresh machine to a supervised project in a few answers. Checks the
 * prerequisites, sets up the project from a preset, installs Orchid's Claude Code plugin, and
 * optionally walks through the Discord bot. Every step can be re-run; nothing is overwritten.
 */

export type Ask = (question: string, options?: { secret?: boolean; default?: string }) => Promise<string>;

export interface WizardOptions {
  root: string;
  env: NodeJS.ProcessEnv;
  shell: Shell;
  ask: Ask;
  out: (text: string) => void;
  /** Answer every question with its default (no Discord unless `discord` is true). */
  yes?: boolean;
  template?: TemplateName;
  /** true: set up Discord; false: skip; undefined: ask. */
  discord?: boolean;
  /** Install the plugin with the claude CLI (default: ask, yes). */
  installPlugin?: boolean;
  /** For tests: the Discord client to create channels with. */
  chat?: (token: string, guild: string) => ChatClient;
  home?: string;
  orchidPlugin?: string;
}

/** The preset that fits the files in the folder. */
export function detectTemplate(root: string): TemplateName {
  if (existsSync(path.join(root, "package.json")) || existsSync(path.join(root, "tsconfig.json"))) return "node";
  if (["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"].some((f) => existsSync(path.join(root, f)))) return "python";
  return "default";
}

const yesNo = (answer: string, dflt: boolean) => (answer.trim() ? /^y(es)?$/i.test(answer.trim()) : dflt);
const SNOWFLAKE = /^\d{17,20}$/;

/**
 * The promise a step before the wizard makes (initRepository): what to run is said at the end. Only
 * this module says it, because runWizard's ending runs on every exit path and keeps it (#556).
 */
export const SAID_AT_THE_END = "Setup says what to run when it ends.";

/** Machine checks only Claude Code fails: setup still does every step that doesn't need it (#556). */
const CLAUDE_CHECKS = new Set(["Claude Code", "Claude login"]);

interface WizardState {
  /** What is still missing, each with the command that fixes it; said once, in the ending. */
  todo: string[];
  /** The project step ran, so its checks are worth showing. */
  project: boolean;
  /** Installing the plugin was left for a run with Claude Code ready. */
  pluginLater: boolean;
  /** The command the closing list asks for again: `orchid setup`, or with --discord after a failed Discord step. */
  rerun: string;
  start: string;
}

export async function runWizard(o: WizardOptions): Promise<number> {
  const s: WizardState = { todo: [], project: false, pluginLater: false, rerun: "orchid setup", start: "orchid supervise --no-discord" };
  let code = 1;
  try {
    code = await wizardSteps(o, s);
    return code;
  } finally {
    // Every exit, early ones included, ends with what is still missing (#556): the git name and email,
    // the login, a skipped step. Nothing promised earlier is left unsaid.
    // Each item is said once: the closing list leaves out the check lines it says itself (Commits) or
    // contradicts (Plugins, when the plugin waits for Claude Code), and a ✗ already printed in full is only named.
    const first = firstRunProblem(o.root);
    const shown = projectChecks({ root: o.root, env: o.env, shell: o.shell, home: o.home, orchidPlugin: o.orchidPlugin }).filter((c) => !(first && c.name === "Commits") && !(s.pluginLater && c.name === "Plugins"));
    if (s.project) o.out("\n" + formatChecks(shown, code === 0));
    if (code !== 0) {
      const rerun = `Then run \`${s.rerun}\` again${s.pluginLater ? "; it installs Orchid's Claude Code plugin, which needs Claude Code" : ""}.`;
      o.out(`\nStill to do:\n${[...s.todo, ...(first ? [first] : []), rerun].map((t) => `  - ${t}`).join("\n")}`);
    } else {
      o.out(first ? `\nNot ready to start yet. ${first}\nThen start it here with: ${s.start}\nCheck everything again any time with: orchid doctor` : `\nDone. Start it here with: ${s.start}\nCheck everything again any time with: orchid doctor`);
    }
  }
}

async function wizardSteps(o: WizardOptions, s: WizardState): Promise<number> {
  const ask: Ask = o.yes ? async (_q, opts) => opts?.default ?? "" : o.ask;
  o.out("Orchid setup. Checking this machine first.\n");
  const machine = machineChecks({ env: o.env, shell: o.shell, root: o.root });
  // No closing count here: the ending says what is left, once.
  o.out(formatChecks(machine.filter((c) => c.name !== "Discord"), false));
  const blocking = machine.filter((c) => c.level === "fail" && c.blocking);
  if (blocking.length) s.todo.push(`Fix ${blocking.map((c) => c.name).join(" and ")} (marked ✗ above).`);
  // Node, git or the config: the project step needs them. Claude Code alone blocks only installing the plugin.
  if (blocking.some((c) => !CLAUDE_CHECKS.has(c.name))) return 1;
  const claudeReady = !blocking.length;
  if (!claudeReady) o.out(`\nClaude Code is not ready (marked ✗ above), so setup does the steps that don't need it now. ${SAID_AT_THE_END}`);

  // The project.
  o.out(`\nProject: ${o.root}`);
  if (existsSync(path.join(o.root, CONFIG_FILE))) {
    o.out(`${CONFIG_FILE} is already here; keeping it. Checking hooks and files.`);
  }
  if (!existsSync(path.join(o.root, CONFIG_FILE)) && !existsSync(path.join(o.root, ".orchid", "adopt"))) {
    o.out("If this project already has history, `orchid adopt` drafts a roadmap, doc areas and a release preset from it. You can run it before or after setup.");
  }
  const detected = o.template ?? detectTemplate(o.root);
  const names = Object.keys(TEMPLATES) as TemplateName[];
  let template = detected;
  if (!o.template && !existsSync(path.join(o.root, CONFIG_FILE))) {
    o.out(names.map((n) => `  ${n}: ${TEMPLATES[n].description}`).join("\n"));
    const answer = (await ask(`Preset [${detected}]: `, { default: detected })).trim() || detected;
    if (!names.includes(answer as TemplateName)) {
      s.todo.push(`Choose a preset that exists: ${names.join(", ")}.`);
      o.out(`No preset "${answer}".`);
      return 1;
    }
    template = answer as TemplateName;
  }
  // Credit lines, asked once for a new config; yes (the default) is recommended.
  let attribution: AttributionConfig | undefined;
  let api = false;
  if (!existsSync(path.join(o.root, CONFIG_FILE))) {
    attribution = {
      claude: yesNo(await ask('Keep Claude Code\'s credit lines (Co-Authored-By, "Generated with Claude Code") in commits and PRs? [Y/n, Y recommended] ', { default: "y" }), true),
      orchid: yesNo(await ask('Add a "via Orchid" line to the PRs and releases Orchid creates? [Y/n, Y recommended] ', { default: "y" }), true),
    };
    // How Claude use is paid for, asked once for a new config (#142); the subscription is recommended.
    api = /^a(pi)?$/i.test((await ask("Pay for Claude with your Claude subscription, or with an API account billed per token? [S/a, S recommended] ", { default: "s" })).trim());
  }
  const report = initProject({ root: o.root, template, attribution });
  s.project = true;
  await apiBudgetStep(o, ask, api);
  if (report.created.length) o.out(`Created: ${report.created.join(", ")}`);
  if (report.updated.length) o.out(`Updated: ${report.updated.join(", ")}`);
  for (const line of report.base) o.out(line);
  if (!existsSync(path.join(o.root, PRINCIPLES_FILE)) && yesNo(await ask(`Add ${PRINCIPLES_FILE}, a short "how we build here" (small modules, clear interfaces, comments that say why) that workers are pointed at? [Y/n] `, { default: "y" }), true)) {
    writePrinciples(o.root);
    o.out(`Created: ${PRINCIPLES_FILE}. Edit it to fit the project; the modularity and comment checks follow it.`);
  }

  // Orchid's Claude Code plugin: skills and role subagents in every session.
  const claude = machine.find((c) => c.name === "Claude Code")?.detail.split(" at ").at(-1);
  s.pluginLater = !claudeReady && o.installPlugin !== false;
  const install = claudeReady && (o.installPlugin ?? yesNo(await ask("Install Orchid's Claude Code plugin (skills and role subagents) for this project? [Y/n] ", { default: "y" }), true));
  if (install && claude) {
    const steps = pluginInstallSteps(ORCHID_PLUGIN);
    const failed = steps.findIndex((step) => {
      const args = commandArgs(step).slice(1);
      const r = o.shell.run(claude, args, o.root);
      if (r.code === 0 || (args[1] === "marketplace" && /marketplace\b[^\n]*\balready (?:added|exists|registered)\b/i.test(`${r.stdout}\n${r.stderr}`))) return false;
      o.out(`Could not ${args[1] === "marketplace" ? "add the marketplace" : "install the plugin"} (${(r.stderr || r.stdout).trim().split(LINE_BREAK)[0]}). Run these yourself, in order:`);
      return true;
    });
    if (failed < 0) o.out(`Plugin ${ORCHID_PLUGIN} is installed for this project.`);
    else for (const step of steps.slice(failed)) o.out(`  ${ownerCommand(step)}`);
  }

  // Discord, optional.
  const file = orchidEnvFile(o.env);
  const saved = readEnvFile(file);
  const configured = ["DISCORD_TOKEN", "DISCORD_OWNER_ID", "DISCORD_GUILD_ID"].every((k) => o.env[k] || saved[k]);
  const wantDiscord = o.discord ?? (configured ? false : yesNo(await ask("Steer Orchid from Discord? You can skip this and use the terminal. [y/N] ", { default: "n" }), false));
  if (configured && o.discord === undefined) o.out(`Discord is already set up (${o.env.DISCORD_TOKEN ? "from the environment" : file}).`);
  s.start = `orchid supervise${wantDiscord || configured ? "" : " --no-discord"}`;
  const discordFailed = wantDiscord ? await discordSteps(o, ask, file) : undefined;
  if (discordFailed) {
    s.todo.push(`Discord: ${discordFailed}`);
    s.rerun = "orchid setup --discord";
  }
  return s.todo.length ? 1 : 0;
}

/**
 * With API billing (chosen now, or already on in the config with no budget): ask for the monthly
 * budget (#142). Orchid spends nothing on the API until it is above 0.
 */
async function apiBudgetStep(o: WizardOptions, ask: Ask, chosen: boolean): Promise<void> {
  const file = path.join(o.root, CONFIG_FILE);
  let raw: { allowApiBilling?: boolean; apiBudget?: { monthlyUsd?: number; accountMonthlyUsd?: number } };
  try {
    raw = JSON.parse(readRegularFile(file, PROJECT_FILE_MAX)) as typeof raw;
  } catch {
    return;
  }
  if (!chosen && (!raw.allowApiBilling || (raw.apiBudget?.monthlyUsd ?? 0) > 0)) return;
  const answer = (await ask("Monthly API budget for this project, in US dollars (Orchid stops when this month's spend reaches it; 0 spends nothing) [0]: ", { default: "0" })).trim() || "0";
  let monthlyUsd = Number(answer);
  if (!Number.isFinite(monthlyUsd) || monthlyUsd < 0) {
    o.out(`"${answer}" is not an amount of 0 or more; the budget stays 0. Set apiBudget.monthlyUsd in ${CONFIG_FILE} later.`);
    monthlyUsd = 0;
  }
  writeProtected(file, JSON.stringify({ ...raw, allowApiBilling: true, apiBudget: { ...raw.apiBudget, monthlyUsd } }, null, 2) + "\n", o.root);
  o.out(monthlyUsd > 0 ? `API billing is on, with a budget of $${monthlyUsd} a month.` : `API billing is on with no budget, so Orchid spends nothing until you set apiBudget.monthlyUsd in ${CONFIG_FILE}.`);
}

/** The Discord walk-through; on a failure, why, for the closing list (which asks for `orchid setup --discord` again). */
async function discordSteps(o: WizardOptions, ask: Ask, file: string): Promise<string | undefined> {
  o.out(
    [
      "",
      "Discord, in four steps:",
      "1. Create a private server with only you in it, and turn on Community (Server Settings, Enable Community) so forum channels work.",
      "2. At https://discord.com/developers/applications create an application. Under Bot, turn on the Message Content intent.",
      "3. Copy the application's ID (General Information).",
    ].join("\n"),
  );
  const app = (await ask("Application ID: ")).trim();
  if (!SNOWFLAKE.test(app)) {
    return `the application ID "${app}" is not 17 to 20 digits.`;
  }
  o.out(`4. Invite the bot to your server with this link:\n   ${inviteUrl(app)}\n\nThen turn on Developer Mode (User Settings, Advanced) so you can copy IDs with a right-click.`);
  const guild = (await ask("Server ID (right-click the server icon, Copy Server ID): ")).trim();
  const owner = (await ask("Your user ID (right-click your name, Copy User ID): ")).trim();
  if (!SNOWFLAKE.test(guild) || !SNOWFLAKE.test(owner)) {
    return "the server and user IDs must be 17 to 20 digits.";
  }
  const token = (await ask("Bot token (Bot, Reset Token; it is not shown as you paste): ", { secret: true })).trim();
  if (!token) {
    return "no bot token was given.";
  }
  writeEnvFile(file, { DISCORD_TOKEN: token, DISCORD_GUILD_ID: guild, DISCORD_OWNER_ID: owner, DISCORD_APP_ID: app }, o.env);
  o.out(`Saved to ${file} (readable only by you, outside every repository).`);
  if (o.chat) {
    const client = o.chat(token, guild);
    try {
      await client.connect();
      const r = await setupChannels(client, undefined, { category: "Orchid" });
      if (r.created.length) o.out(`Created channels: ${r.created.join(", ")}.`);
      for (const f of r.failed) o.out(`Could not set up ${f.name}: ${f.error}`);
      if (!r.failed.length) o.out("Discord is ready. Mute #activity and the tasks forum if you like.");
    } catch (err) {
      o.out(`Could not reach the server yet (${(err as Error).message.split(LINE_BREAK)[0]}). Invite the bot with the link above; \`orchid supervise\` creates the channels when it starts.`);
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  }
  return undefined;
}
