import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { bashAllowed, decidePermission } from "../../src/supervisor/permissions.js";
import { READ_ONLY_NAMES } from "../../src/supervisor/readonly.js";
import { writeOrchidShim } from "../../src/supervisor/supervisor.js";
import { bashPath, tempDir } from "../helpers.js";
import { posixShell } from "../../src/shell/posix.js";

const config = { ...DEFAULT_CONFIG, hookCommand: "node /opt/orchid/main.js" };
const orch = (tool: string, input: Record<string, unknown> = {}) => decidePermission(tool, input, {}, config);
const worker = (tool: string, input: Record<string, unknown> = {}) => decidePermission(tool, input, { agentId: "sub-1" }, config);

describe("bashAllowed", () => {
  it("allows one plain command from the list, with quoted arguments", () => {
    expect(bashAllowed("git status", ["git"])).toBe(true);
    expect(bashAllowed("git", ["git"])).toBe(true);
    expect(bashAllowed(`orchid checkpoint --note "lexer done; parser next & tests green"`, ["orchid"])).toBe(true);
    expect(bashAllowed("orchid checkpoint --note 'cost $5 > budget'", ["orchid"])).toBe(true);
  });

  it("refuses chains with a part that is not allowed, writes, substitution and look-alike programs", () => {
    for (const cmd of ["git status && rm -rf /", "git log > x", "git $(whoami)", "git `id`", 'orchid x "$(id)"', "gitk", "rm -rf /", "git status\nrm x", "", "git log | sh", "cat a | git apply"]) {
      expect(bashAllowed(cmd, ["git", "orchid"]), cmd).toBe(false);
    }
  });

  it("allows read-only programs, chains of allowed parts, and pipes into read-only programs", () => {
    for (const cmd of [
      "ls -la /home/x/.local/state/orchid/",
      "git log | head",
      "cd /w && git status --short && git log --oneline -3",
      `grep -rn "a\\|b" src/ | grep -v "^src/x.ts" | head -40`,
      "sed -n 1,80p test/x.test.ts",
      "sed -n '/^export/,/^}/p' a.ts",
      "wc -l a.ts b.ts",
      "find src -name '*.ts' -newer x",
      "rg -n foo src | sort | uniq -c",
      "jq '.a' f.json; diff a b",
      "git diff 2>/dev/null | tail -5",
    ]) {
      expect(bashAllowed(cmd, ["git", "orchid"]), cmd).toBe(true);
    }
  });

  it("refuses the arguments that make a read-only program write or run something", () => {
    for (const cmd of ["find . -name x -delete", "find . -exec rm {} ;", "sed -i s/a/b/ f", "sed -ni 1p f", "sed 's/a/b/w out' f", "sed -f script f", "sort -o out f", "uniq a b", "rg --pre cat x", "rg --hostname-bin=./evil.sh --hyperlink-format=default x .", "rg --hostname-bin ./evil.sh x", "awk '{print}' f", "xargs rm", "tee f"]) {
      expect(bashAllowed(cmd, ["git", "orchid"]), cmd).toBe(false);
    }
  });

  it("refuses GNU abbreviations and unknown options for programs with a writing or running option", () => {
    for (const cmd of [
      "sed --i 's/a/Z/' f",
      "sed --in-pl 's/a/Z/' f",
      "sed -n --expr='w /tmp/out' p",
      "sed -n --expr 'w /tmp/out' p",
      "sed -n -e p --fil=script f",
      "sed -n --sandbo p f",
      "sort --o=/any/path x",
      "sort --outp=/tmp/x x",
      "sort --compress-prog=./evil.sh -S 1k big",
      "sort -T /tmp x",
      "sort --unknown x",
      "uniq --sk=1 a b",
      "uniq -X a",
    ]) {
      expect(bashAllowed(cmd, ["git", "orchid"]), cmd).toBe(false);
    }
    for (const cmd of [
      "sed -n -e 1p -e 2p f",
      "sed -n --expression=1p f",
      "sed -nE 's/(a)/\\1/p' f",
      "sed -n --quiet 1p f",
      "sort -k2,2 -t, -rn x",
      "sort --key=2 --numeric-sort -S 1k x",
      "uniq -f 1 -c a",
      "uniq --skip-fields=1 --count a",
    ]) {
      expect(bashAllowed(cmd, ["git", "orchid"]), cmd).toBe(true);
    }
  });

  it("lets a worker redirect output into its worktree only", () => {
    const wt = tempDir();
    expect(bashAllowed(`git log > ${bashPath(wt)}/log.txt`, ["git"], { worktree: wt })).toBe(true);
    expect(bashAllowed(`cd ${bashPath(wt)} && git log > log.txt`, ["git"], { worktree: wt })).toBe(true);
    expect(bashAllowed("git log > log.txt", ["git"], { worktree: wt })).toBe(false);
    expect(bashAllowed(`git log > ${bashPath(wt)}/../x`, ["git"], { worktree: wt })).toBe(false);
    expect(bashAllowed(`git log > ${bashPath(wt)}/.git/hooks/pre-commit`, ["git"], { worktree: wt })).toBe(false);
    expect(bashAllowed("git log > /tmp/x", ["git"], { worktree: wt })).toBe(false);
    expect(bashAllowed("git log > /dev/null", ["git"])).toBe(true);
  });
});

describe("decidePermission", () => {
  it("refuses to list or message other Claude Code sessions, and says what reaches a worker instead (#602)", () => {
    for (const ask of [orch, worker]) {
      for (const tool of ["ListAgents", "SendMessage", "SendToProject", "SendToProjectContext", "Projects", "RemoteTrigger"]) {
        expect(ask(tool, { to: "x", message: "y" })).toEqual({ allow: false, reason: expect.stringMatching(new RegExp(`${tool} reaches the owner's other Claude Code work.*stream note`)) });
      }
      expect(ask("Bash", { command: `node /opt/orchid/main.js stream note s "the registry is open now"` })).toEqual({ allow: true });
    }
  });

  it("lets the orchestrator run Orchid and git, spawn workers, read and edit (the hook guards edits)", () => {
    expect(orch("Bash", { command: "node /opt/orchid/main.js status" })).toEqual({ allow: true });
    expect(orch("Bash", { command: "orchid status" })).toEqual({ allow: true });
    expect(orch("Bash", { command: "git worktree add ../wt -b feat/x" })).toEqual({ allow: true });
    expect(orch("Agent")).toEqual({ allow: true });
    expect(orch("Read")).toEqual({ allow: true });
    expect(orch("Write", { file_path: "ROADMAP.md" })).toEqual({ allow: true });
  });

  it("refuses the orchestrator other programs and unknown tools, with a reason it can act on", () => {
    const npm = orch("Bash", { command: "npm test" });
    expect(npm.allow).toBe(false);
    expect(!npm.allow && npm.reason).toMatch(/orchestratorBash/);
    expect(orch("mcp__x__y").allow).toBe(false);
  });

  it("gives workers their own program list but no subagents", () => {
    expect(worker("Bash", { command: "npm test" })).toEqual({ allow: true });
    expect(worker("Bash", { command: "pytest -q" })).toEqual({ allow: true });
    expect(worker("Bash", { command: "curl https://example.com" }).allow).toBe(false);
    expect(worker("Agent").allow).toBe(false);
  });

  it("#256: while models are set, refuses a spawn that names its own model; without them, a spawn keeps today's behaviour", () => {
    const models = { ...config, models: { tiers: { small: "haiku", standard: "sonnet", strong: "opus", top: "fable" }, roles: {}, floor: "strong" as const, criticalAreas: [], allowTop: false } };
    for (const tool of ["Agent", "Task"]) {
      const r = decidePermission(tool, { subagent_type: "orchid:blind-reviewer", prompt: "x", model: "haiku" }, {}, models);
      expect(r).toEqual({ allow: false, reason: "Orchid: the model is picked per role; leave `model` out." });
      expect(decidePermission(tool, { subagent_type: "orchid:blind-reviewer", prompt: "x" }, {}, models)).toEqual({ allow: true });
      expect(orch(tool, { prompt: "x", model: "haiku" })).toEqual({ allow: true });
    }
  });

  it("#256: while models are set, refuses any spawn while a settings file would move subagents off the orchestrator's model", () => {
    const models = { ...config, models: { tiers: { small: "haiku", standard: "sonnet", strong: "opus", top: "fable" }, roles: {}, floor: "strong" as const, criticalAreas: [], allowTop: false } };
    const root = tempDir();
    const env = { HOME: tempDir() };
    const spawn = { subagent_type: "claude-code-guide", prompt: "x" };
    expect(decidePermission("Agent", spawn, { root, env }, models)).toEqual({ allow: true });
    mkdirSync(path.join(root, ".claude"));
    writeFileSync(path.join(root, ".claude", "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "haiku" } }));
    const r = decidePermission("Agent", spawn, { root, env }, models);
    expect(r.allow).toBe(false);
    expect(r.allow ? "" : r.reason).toContain(`CLAUDE_CODE_SUBAGENT_MODEL in the env of ${path.join(root, ".claude", "settings.json")}`);
    // Without models, the same spawn passes.
    expect(decidePermission("Agent", spawn, { root, env }, config)).toEqual({ allow: true });
  });

  // Where there is no OS sandbox. In it, a worker may run most of these (test/authority/everyday-lines.test.ts).
  it("names the allowed alternative in every refusal", () => {
    const reason = (d: ReturnType<typeof orch>) => (d.allow ? "" : d.reason);
    expect(reason(orch("Bash", { command: "gh issue view 17 --repo o/r" }))).toContain("orchid issues show <n>");
    expect(reason(worker("Bash", { command: "gh pr list --head x" }))).toContain("orchid pr show <n>");
    expect(reason(worker("Bash", { command: "rm src/a.ts" }))).toContain("orchid archive");
    expect(reason(worker("Bash", { command: "curl https://x" }))).toContain("WebFetch");
    expect(reason(worker("Bash", { command: "sed -i s/a/b/ f" }))).toContain("Edit tool");
    expect(reason(worker("Bash", { command: "mkdir -p /tmp/x && cd /w && ls" }))).toContain("Write and Edit tools");
    expect(reason(worker("Bash", { command: `node -e "x(String.raw\`a\`)"` }))).toContain("single quotes");
    expect(reason(worker("Bash", { command: "until grep -q x f; do sleep 2; done" }))).toContain("one command per step");
    expect(reason(worker("Bash", { command: "git log | python3" }))).toContain("Run it on its own");
  });
});

describe("the default program lists (#279)", () => {
  it("name no read-only program: listing one drops its argument check", () => {
    for (const key of ["skillBash", "workerBash", "orchestratorBash"] as const) {
      expect(DEFAULT_CONFIG[key].filter((p) => READ_ONLY_NAMES.includes(p)), key).toEqual([]);
    }
  });

  it("judge a read-only program the same while a skill runs as without one", () => {
    // find -exec and find -delete stay refused; ugrep's --filter and --pager get the same verdict as without a skill.
    for (const command of ["find . -maxdepth 0 -exec echo hi ;", "find . -delete"]) {
      for (const ctx of [{ skill: "s" }, { skill: "s", agentId: "sub-1" }]) expect(decidePermission("Bash", { command }, ctx, config).allow, `${command} ${JSON.stringify(ctx)}`).toBe(false);
    }
    for (const command of ["grep --filter=x:echo y a.md", "grep --pager=less x a.md", "ls -L .", "cat a.md", "jq . a.json"]) {
      for (const agentId of [undefined, "sub-1"]) {
        // The same verdict and reason; the list of what is allowed differs by what the skill adds (skillBash).
        const verdict = (d: ReturnType<typeof decidePermission>) => ({ allow: d.allow, reason: d.allow ? "" : d.reason.replace(/ Allowed: [\s\S]*$/, "") });
        expect(verdict(decidePermission("Bash", { command }, { skill: "s", agentId }, config)), command).toEqual(verdict(decidePermission("Bash", { command }, { agentId }, config)));
      }
    }
    // Plain reads still work for every agent, through the read-only list.
    expect(decidePermission("Bash", { command: "grep -n x a.md" }, { skill: "s" }, config)).toEqual({ allow: true });
    expect(decidePermission("Bash", { command: "ls -la" }, { agentId: "sub-1" }, config)).toEqual({ allow: true });
  });
});

describe("quoting advice", () => {
  it("explains that backticks inside double quotes run in bash", () => {
    const d = orch("Bash", { command: 'orchid stream note s "use `name(args)`"' });
    expect(d).toMatchObject({ allow: false });
    expect((d as { reason: string }).reason).toContain("put text that holds backticks in single quotes");
    expect(orch("Bash", { command: "orchid stream note s 'use `name(args)`'" })).toEqual({ allow: true });
  });
});

describe("writeOrchidShim", () => {
  it("makes a bare `orchid` run the configured command", () => {
    const dir = tempDir();
    const bin = writeOrchidShim(dir, `${bashPath(process.execPath)} -e "console.log(process.argv.slice(1).join(' '))"`)!;
    // Run as an agent's shell runs it: by its #! line (Git for Windows' bash on Windows).
    const out = execFileSync(posixShell(), [path.join(bin, "orchid"), "status", "--json"], { encoding: "utf8" }).trim();
    expect(out).toBe("status --json");
    // Plain `orchid` needs no script; the folder stays only for Orchid's bwrap on Linux (#629).
    // There the folder is on the session's PATH, so the old script goes; elsewhere nothing changes.
    const plain = writeOrchidShim(dir, "orchid");
    if (existsSync(path.join(bin, "bwrap"))) {
      expect(plain).toBe(bin);
      expect(existsSync(path.join(bin, "orchid"))).toBe(false);
    } else expect(plain).toBeUndefined();
  });
});
