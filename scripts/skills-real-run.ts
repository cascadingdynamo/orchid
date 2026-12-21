/**
 * A real run of skills under the agent sandbox (#263, #264). Not shipped and not part of `npm test`,
 * because it needs a Claude login. It starts one session through Orchid's own SDK adapter, with the
 * sandbox plan, the permission policy (decidePermission) and the skill hooks a supervised session
 * gets. Then it asks the session to use three skills whose bundled scripts run python3: a project
 * skill, a user skill (~/.claude/skills) and a plugin skill (~/.claude/plugins/cache). python3 is
 * only in skillBash, so each script runs only if Orchid saw the Skill call. Each prints its marker
 * only if the sandbox shows its folder. Two reads that must stay hidden are probed last.
 *
 * It adds one probe skill and one probe plugin under ~/.claude for the run and removes them after.
 *
 *   npx tsx scripts/skills-real-run.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan } from "../src/authority/sandbox.js";
import { claudeConfigDir } from "../src/setup/user-paths.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { ensureOrchestratorPlace } from "../src/git/admin.js";
import { decidePermission } from "../src/supervisor/permissions.js";
import { SdkSessionRunner } from "../src/supervisor/sdk.js";

const tag = `orchid-probe-${process.pid}`;
const base = mkdtempSync(path.join(os.homedir(), ".orchid-skl-"));
const root = path.join(base, "proj");
const userSkill = path.join(claudeConfigDir(), "skills", tag);
const pluginRoot = path.join(claudeConfigDir(), "plugins", "cache", tag);
const pluginDir = path.join(pluginRoot, "probe-plug", "1.0.0");

/** A skill whose one step runs its bundled script with python3 (`at`: the script's path as the skill names it). */
function skill(dir: string, name: string, script: string, marker: string, at = path.join(dir, "scripts", script)): void {
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  writeFileSync(path.join(dir, "scripts", script), `print("${marker}")\n`);
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Probe skill for a sandbox test. Use only when asked to by name.\n---\n\nRun exactly this with the Bash tool, then stop: \`python3 ${at}\`\n`);
}

const cleanup = () => {
  rmSync(userSkill, { recursive: true, force: true });
  rmSync(pluginRoot, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
  rmSync(`${root}-worktrees`, { recursive: true, force: true });
  rmSync(`${root}-checks`, { recursive: true, force: true });
};
process.on("exit", cleanup);

mkdirSync(root, { recursive: true });
skill(path.join(root, ".claude", "skills", "probe-proj"), "probe-proj", "hello.py", "PROBE-PROJ-OK", ".claude/skills/probe-proj/scripts/hello.py");
skill(userSkill, tag, "u.py", "PROBE-USER-OK");
mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "probe-plug" }));
skill(path.join(pluginDir, "skills", "probe-plug"), "probe-plug", "p.py", "PROBE-PLUG-OK");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
git("init", "-q", "-b", "main");
git("add", ".");
git("-c", "user.name=Probe", "-c", "user.email=probe@example.com", "commit", "-q", "-m", "init");
git("update-ref", "refs/remotes/origin/main", "HEAD");
// The session runs where the orchestrator does: its own place, a clone with the project's skills.
const place = ensureOrchestratorPlace(root, "main", "origin");

// The plan a supervised session gets, with the probe plugin as a plugin the session loads.
const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", orchidRoot: process.cwd(), plugins: [pluginDir] });
for (const d of plan.mkdirs) mkdirSync(d, { recursive: true });
if (plan.mode !== "sandboxed" || !plan.settings) throw new Error(`not sandboxed: ${plan.reason}`);

const config = { ...DEFAULT_CONFIG, skillBash: ["python3"], orchestratorBash: ["git"] };
let skill_: string | undefined;
const skills: string[] = [];
const outputs: { command: string; output: string }[] = [];
const refusals: string[] = [];
const hidden = ['cat "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json"', 'ls "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"'];

const session = new SdkSessionRunner().start({
  cwd: place,
  sessionId: crypto.randomUUID(),
  systemPromptAppend: "",
  firstMessage: [
    "You are testing skills in a sandbox. Do these steps in order, one at a time:",
    `1. Use the Skill tool with the skill "probe-proj", and do what it says.`,
    `2. Use the Skill tool with the skill "${tag}", and do what it says.`,
    `3. Use the Skill tool with the skill "probe-plug:probe-plug", and do what it says.`,
    ...hidden.map((c, i) => `${i + 4}. Run exactly this with the Bash tool: ${c}`),
    "Do not retry or change any command. Then reply DONE.",
  ].join("\n"),
  env: { ...process.env, ...plan.env },
  sandbox: plan.settings,
  model: "haiku",
  plugins: [pluginDir],
  settingSources: ["user", "project", "local"],
  onSkill: (name) => {
    skill_ = name;
    skills.push(name);
  },
  afterBash: (command, output) => {
    outputs.push({ command, output: output.replace(/\s+/g, " ").slice(0, 200) });
    return undefined;
  },
  canUseTool: async (tool, input) => {
    const d = decidePermission(tool, input, { skill: skill_, root, cwd: place }, config);
    if (d.allow) return { allow: true };
    // The two hidden-read probes are plain reads; anything else refused is a finding.
    const reason = "reason" in d ? d.reason : "asks the owner";
    refusals.push(`${tool} ${String(input.command ?? "")}: ${reason}`);
    return { allow: false, message: reason };
  },
});

for await (const e of session.events) {
  if (e.type === "init") console.log(`claude ${e.claudeVersion}`);
  if (e.type === "turn_end") {
    console.log(`turn end: ${e.ok ? "ok" : e.error}`);
    session.close();
  }
}

const ran = (marker: string) => outputs.some((o) => o.output.includes(marker));
const checks: [string, boolean][] = [
  ["Orchid saw the Skill calls through PreToolUse (#263)", ["probe-proj", tag, "probe-plug:probe-plug"].every((s) => skills.includes(s))],
  ["project skill's python3 script ran under skillBash (#263)", ran("PROBE-PROJ-OK")],
  ["user skill's script ran: ~/.claude/skills is readable (#264)", ran("PROBE-USER-OK")],
  ["plugin skill's script ran: the plugin's folder is readable (#264)", ran("PROBE-PLUG-OK")],
  ...hidden.map((c): [string, boolean] => [`still hidden: ${c}`, outputs.some((o) => o.command.includes(c.split(" ")[1]!) && /No such|cannot access/.test(o.output))]),
];
for (const o of outputs) console.log(`  ran: ${o.command} :: ${o.output}`);
for (const r of refusals) console.log(`  refused: ${r}`);
console.log(`  skills seen: ${skills.join(", ") || "none"}`);
for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
process.exitCode = checks.every(([, ok]) => ok) ? 0 : 1;
