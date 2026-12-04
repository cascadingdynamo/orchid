import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { bashAllowed, decidePermission } from "../../src/supervisor/permissions.js";
import { writeOrchidShim } from "../../src/supervisor/supervisor.js";
import { tempDir } from "../helpers.js";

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

  it("refuses chaining, pipes, redirects, substitution and look-alike programs", () => {
    for (const cmd of ["git status && rm -rf /", "git log | head", "git log > x", "git $(whoami)", "git `id`", 'orchid x "$(id)"', "gitk", "rm -rf /", "git status\nrm x", ""]) {
      expect(bashAllowed(cmd, ["git", "orchid"]), cmd).toBe(false);
    }
  });
});

describe("decidePermission", () => {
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
    const bin = writeOrchidShim(dir, `${process.execPath} -e "console.log(process.argv.slice(1).join(' '))"`)!;
    const out = execFileSync(path.join(bin, "orchid"), ["status", "--json"], { encoding: "utf8" }).trim();
    expect(out).toBe("status --json");
    expect(writeOrchidShim(dir, "orchid")).toBeUndefined();
  });
});
