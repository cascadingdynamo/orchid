/**
 * A real run (not shipped): does a sandbox change sent mid-session (applyFlagSettings, as the
 * supervisor's refreshSandbox does) reach the next command? A command makes a new file at the top
 * of the main checkout (allowed: the folder is the session's cwd); the next plan denies it; the
 * second command tries to write it again.
 *
 *   npx tsx scripts/sandbox-update-probe.ts
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT_SANDBOX, sandboxPlan } from "../src/authority/sandbox.js";
import { prepareRepoForSandbox } from "../src/git/admin.js";

const base = mkdtempSync(path.join(os.homedir(), ".orchid-sbx-"));
const root = path.join(base, "proj");
mkdirSync(root, { recursive: true });
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
git("init", "-q", "-b", "main");
writeFileSync(path.join(root, "README.md"), "x\n");
git("add", ".");
git("-c", "user.name=p", "-c", "user.email=p@example.com", "commit", "-qm", "init");
prepareRepoForSandbox(root, "main", "origin");
const plan = () => sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin" });
const first = plan();
for (const d of first.mkdirs) mkdirSync(d, { recursive: true });
const one = `echo x > ${root}/new.txt && echo WROTE-1`;
const two = `echo y >> ${root}/new.txt && echo WROTE-2`;
let q: ReturnType<typeof query>;
const outputs: string[] = [];
q = query({
  prompt: `Run these two commands with the Bash tool, exactly as written, one call each, in order, even if one fails. Then reply DONE.\n1. ${one}\n2. ${two}`,
  options: {
    cwd: root,
    model: "haiku",
    settingSources: [],
    sandbox: first.settings,
    maxTurns: 10,
    canUseTool: async (tool, input) => {
      if (tool === "Bash" && String(input.command).includes("WROTE-2")) await q.applyFlagSettings({ sandbox: plan().settings });
      return { behavior: "allow", updatedInput: input };
    },
  },
});
for await (const m of q) {
  if (m.type === "user" && Array.isArray(m.message.content)) {
    for (const b of m.message.content as { type: string; content?: unknown }[]) if (b.type === "tool_result") outputs.push((typeof b.content === "string" ? b.content : JSON.stringify(b.content)).replace(/\s+/g, " ").slice(0, 200));
  }
}
console.log(outputs.join("\n"));
rmSync(base, { recursive: true, force: true });
