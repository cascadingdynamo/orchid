import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { isEditable } from "../../src/hooks/handlers.js";
import { mergeHooks } from "../../src/init.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { addWorktree, orchidSourceArgs, repoWithoutGitignore, tempDir, tempRepo } from "../helpers.js";

async function orchid(cwd: string, argv: string[], options: { stdin?: unknown; env?: NodeJS.ProcessEnv } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    cwd,
    env: options.env ?? {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    stdin: async () => (options.stdin === undefined ? "" : JSON.stringify(options.stdin)),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const hook = (cwd: string, name: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) =>
  orchid(cwd, ["hook", name], { stdin: { cwd, session_id: "s1", ...payload }, env });

function decision(out: string): string | undefined {
  return out ? JSON.parse(out).hookSpecificOutput?.permissionDecision : undefined;
}

describe("orchid init", () => {
  it("creates config, roadmap, .gitignore, hooks and the ledger, and is safe to run twice", async () => {
    const repo = repoWithoutGitignore();
    const first = await orchid(repo, ["init", "--template", "node"]);
    expect(first.code).toBe(0);
    expect(first.out).toContain("orchid.config.json");

    const settings = JSON.parse(readFileSync(path.join(repo, ".claude/settings.json"), "utf8"));
    expect(Object.keys(settings.hooks).sort()).toEqual(
      ["PostCompact", "PostToolUse", "PreCompact", "PreToolUse", "SessionEnd", "SessionStart", "SubagentStart", "SubagentStop"].sort(),
    );
    expect(settings.hooks.PreToolUse[0]).toEqual({
      matcher: "*",
      hooks: [{ type: "command", command: "orchid hook pre-tool-use" }],
    });
    expect(settings.hooks.PostToolUse[0].matcher).toBe("Read");
    expect(settings.hooks.PostToolUse[0].hooks[0]).toEqual({ type: "command", command: "orchid hook post-tool-use", if: "Read(//**/*.png)" });
    expect(readFileSync(path.join(repo, ".gitignore"), "utf8")).toContain(".orchid/");
    expect(JSON.parse(readFileSync(path.join(repo, "orchid.config.json"), "utf8")).rules).toContain(".orchid-rules/worker.md");
    expect(JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")).scripts.test).toBe("node --test");
    expect(readFileSync(path.join(repo, ".orchid/STATE.md"), "utf8")).toContain("# Orchid state");

    const second = await orchid(repo, ["init", "--template", "node"]);
    expect(second.out).not.toContain("Created");
    const again = JSON.parse(readFileSync(path.join(repo, ".claude/settings.json"), "utf8"));
    expect(again).toEqual(settings);
    expect(readFileSync(path.join(repo, ".gitignore"), "utf8").match(/\.orchid\//g)).toHaveLength(1);
  });

  it("keeps the user's own hooks and settings when merging", () => {
    const merged = mergeHooks(
      {
        permissions: { allow: ["Bash(npm test)"] },
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "my-guard.sh" }] },
            { matcher: "Edit", hooks: [{ type: "command", command: "old/orchid hook pre-tool-use" }] },
          ],
        },
      },
      "node /opt/orchid/dist/cli/main.js",
    ) as { permissions: unknown; hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
    expect(merged.permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(merged.hooks.PreToolUse!.map((g) => g.hooks[0]!.command)).toEqual([
      "my-guard.sh",
      "node /opt/orchid/dist/cli/main.js hook pre-tool-use",
    ]);
  });

  it("refuses to touch an invalid settings.json", async () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, ".claude"));
    writeFileSync(path.join(repo, ".claude/settings.json"), "{ not json");
    const r = await orchid(repo, ["init"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not valid JSON/);
    expect(readFileSync(path.join(repo, ".claude/settings.json"), "utf8")).toBe("{ not json");
  });
});

describe("SessionStart hook", () => {
  it("after /clear, gives the fresh orchestrator its agents, tasks, questions and last checkpoint", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init"]);
    const wt = addWorktree(repo, "wt-a");
    await orchid(repo, ["task", "add", "T1", "Build the parser"]);
    await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1", "--worktree", wt, "--status", "running", "--summary", "halfway through the lexer"]);
    await orchid(repo, ["checkpoint", "--note", "Parser is split into lexer and grammar.", "--decision", "Use a hand-written lexer", "--next", "Review worker-1's lexer", "--question", "Support unicode identifiers?"]);

    await hook(repo, "session-start", { source: "startup", session_id: "old" });
    const r = await hook(repo, "session-start", { source: "clear", session_id: "new" });
    expect(r.code).toBe(0);
    const ctx = JSON.parse(r.out).hookSpecificOutput;
    expect(ctx.hookEventName).toBe("SessionStart");
    const prompt: string = ctx.additionalContext;
    expect(prompt).toContain("You are the Orchid orchestrator");
    expect(prompt).toContain("worker-1");
    expect(prompt).toContain("halfway through the lexer");
    expect(prompt).toContain("Build the parser");
    expect(prompt).toContain("Support unicode identifiers?");
    expect(prompt).toContain("Parser is split into lexer and grammar.");
    expect(prompt).toContain("- Review worker-1's lexer");
    expect(prompt).toContain("Roadmap: ROADMAP.md");

    const status = JSON.parse((await orchid(repo, ["status", "--json"])).out);
    expect(status.agents[0].status).toBe("running");
    const events = (await orchid(repo, ["prompt"])).out;
    expect(events).toContain("worker-1");
  });

  it("gives a plain linked worker only the applicable preferences, and otherwise nothing", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const r = await hook(wt, "session-start", { source: "startup" });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect((await orchid(repo, ["preference", "For workers, always answer in Dutch."])).code).toBe(0);
    const worker = await hook(wt, "session-start", { source: "startup" });
    const context = JSON.parse(worker.out).hookSpecificOutput.additionalContext;
    expect(context).toContain("Answer in Dutch.");
    expect(context).not.toContain("You are the Orchid orchestrator");
    expect((await hook(wt, "session-start", {}, { ORCHID_SUPERVISED: "1" })).out).toBe("");
  });
});

describe("PreToolUse hook", () => {
  it("stops the orchestrator editing source files but allows ledger and docs files", async () => {
    const repo = tempRepo();
    const src = await hook(repo, "pre-tool-use", { tool_name: "Edit", tool_input: { file_path: path.join(repo, "src/app.ts") } });
    expect(decision(src.out)).toBe("deny");
    const outside = await hook(repo, "pre-tool-use", { tool_name: "Write", tool_input: { file_path: "/etc/passwd" } });
    expect(decision(outside.out)).toBe("deny");
    const roadmap = await hook(repo, "pre-tool-use", { tool_name: "Edit", tool_input: { file_path: path.join(repo, "ROADMAP.md") } });
    expect(roadmap.out).toBe("");
    const doc = await hook(repo, "pre-tool-use", { tool_name: "Write", tool_input: { file_path: "docs/plan.md" } });
    expect(doc.out).toBe("");
  });

  it("lets a worker edit, both a subagent and a session in a linked worktree", async () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-a");
    const sub = await hook(repo, "pre-tool-use", { agent_id: "sub-1", tool_name: "Edit", tool_input: { file_path: "src/a.ts" } });
    expect(sub.out).toBe("");
    const linked = await hook(wt, "pre-tool-use", { tool_name: "Edit", tool_input: { file_path: path.join(wt, "src/a.ts") } });
    expect(linked.out).toBe("");
  });

  it("refuses to spawn a worker that is not in the ledger", async () => {
    const repo = tempRepo();
    const r = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: "do the thing" } });
    expect(decision(r.out)).toBe("deny");
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toMatch(/orchid agent register/);
  });

  it("supplies standing preferences to the right unsupervised role exactly once (#424)", async () => {
    const repo = tempRepo();
    expect((await orchid(repo, ["preference", "For workers, always use bullets for handoffs."])).code).toBe(0);
    expect((await orchid(repo, ["preference", "For the orchestrator, always reply in German."])).code).toBe(0);
    const start = await hook(repo, "session-start", {});
    const plain = JSON.parse(start.out).hookSpecificOutput.additionalContext;
    expect(plain).toContain("Reply in German.");
    expect(plain).not.toContain("Use bullets for handoffs.");
    expect((await hook(repo, "session-start", {}, { ORCHID_SUPERVISED: "1" })).out).toBe("");
    expect((await hook(repo, "subagent-start", { agent_id: "explore", agent_type: "Explore" })).out).toBe("");
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1"])).out;
    await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: `[orchid:${id}] Write the parser.` } });
    const worker = await hook(repo, "subagent-start", { agent_id: "sub-abc", agent_type: "general-purpose" });
    const context = JSON.parse(worker.out).hookSpecificOutput;
    expect(context.hookEventName).toBe("SubagentStart");
    expect(context.additionalContext).toContain("Use bullets for handoffs.");
    expect(context.additionalContext).not.toContain("Reply in German.");
  });

  it("tracks a worker from spawn to stop through SubagentStart and SubagentStop", async () => {
    const repo = tempRepo();
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1"])).out;
    const spawn = await hook(repo, "pre-tool-use", {
      tool_name: "Agent",
      tool_use_id: "toolu_1",
      tool_input: { description: "lexer", prompt: `[orchid:${id}] Write the lexer.` },
    });
    expect(spawn.out).toBe("");

    await hook(repo, "subagent-start", { agent_id: "sub-abc", agent_type: "general-purpose" });
    let agent = JSON.parse((await orchid(repo, ["agent", "show", id])).out);
    expect(agent).toMatchObject({ status: "running", session_id: "sub-abc" });

    // A second spawn with the same id is refused, since the agent is no longer queued.
    const again = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: `[orchid:${id}]` } });
    expect(decision(again.out)).toBe("deny");

    await hook(repo, "subagent-stop", { agent_id: "sub-abc", last_assistant_message: "Lexer done, 14 tests pass." });
    agent = JSON.parse((await orchid(repo, ["agent", "show", id])).out);
    expect(agent).toMatchObject({ status: "done", last_summary: "Lexer done, 14 tests pass." });
  });

  it("#37: starting a reviewer leaves a verifying task alone", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init", "--template", "node"]);
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    ledger.addTask({ id: "T1", title: "lexer", status: "verifying" });
    ledger.close();
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--task", "T1"])).out;
    const spawn = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: `[orchid:${id}] Review T1.` } });
    expect(decision(spawn.out)).toBeUndefined();
    await hook(repo, "subagent-start", { agent_id: "sub-r", agent_type: "orchid:reviewer" });
    const check = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(check.getTask("T1")!.status).toBe("verifying");
    expect(check.getAgent(id)!.status).toBe("running");
    check.close();
  });

  it("#37: a self-declared reviewer on a task not yet past running passes the same gate as an implementer", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init", "--template", "node"]);
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    const cfg = path.join(repo, "orchid.config.json");
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), enforcement: "block" }));
    ledger.addTask({ id: "T2", title: "parser", status: "planned" });
    ledger.addTask({ id: "T3", title: "printer", status: "ready" });
    ledger.close();
    const planned = (await orchid(repo, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--task", "T2"])).out;
    const refused = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: `[orchid:${planned}] Review T2.` } });
    expect(decision(refused.out)).toBe("deny");
    const ready = (await orchid(repo, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--task", "T3"])).out;
    expect(decision((await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: `[orchid:${ready}] Review T3.` } })).out)).toBeUndefined();
    const check = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(check.getTask("T2")!.status).toBe("planned");
    expect(check.getTask("T3")!.status).toBe("running");
    check.close();
  });

  it("#256: while models are set, refuses a registered spawn that names its own model; without them, it passes", async () => {
    for (const models of [{}, undefined]) {
      const repo = tempRepo();
      writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(models ? { models } : {}));
      const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--task", "T1"])).out;
      const r = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { subagent_type: "orchid:blind-reviewer", model: "haiku", prompt: `[orchid:${id}] Review T1.` } });
      if (models) {
        expect(decision(r.out)).toBe("deny");
        expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toBe("Orchid: the model is picked per role; leave `model` out.");
        const without = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { subagent_type: "orchid:blind-reviewer", prompt: `[orchid:${id}] Review T1.` } });
        expect(decision(without.out)).toBeUndefined();
      } else {
        expect(decision(r.out)).toBeUndefined();
      }
    }
  });

  it("#256 under the supervisor: the sessions-of-their-own refusal comes before the model refusal", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models: {} }));
    const reason = (r: { out: string }) => JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason as string;
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" };
    // A worker type that also names a model: told workers run in sessions of their own.
    const typed = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { subagent_type: "orchid:implementer", model: "haiku", prompt: "go" } }, orch);
    expect(reason(typed)).toMatch(/^Orchid: Orchid's workers run in sessions of their own/);
    // A worker's session starts none, model or not.
    const fromWorker = await hook(repo, "pre-tool-use", { session_id: "w-s", tool_name: "Agent", tool_input: { subagent_type: "Explore", model: "haiku", prompt: "x" } }, { ...orch, ORCHID_ROLE: "worker" });
    expect(reason(fromWorker)).toMatch(/^Orchid: Workers do not start subagents/);
    // An Explore spawn the supervisor allows still may not name its own model.
    const explore = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { subagent_type: "Explore", model: "haiku", prompt: "look" } }, orch);
    expect(reason(explore)).toBe("Orchid: the model is picked per role; leave `model` out.");
    // The Task tool name is a spawn too: the same two refusals, in the same order.
    const task = await hook(repo, "pre-tool-use", { tool_name: "Task", tool_input: { subagent_type: "orchid:implementer", model: "haiku", prompt: "go" } }, orch);
    expect(reason(task)).toMatch(/^Orchid: Orchid's workers run in sessions of their own/);
    const taskExplore = await hook(repo, "pre-tool-use", { tool_name: "Task", tool_input: { subagent_type: "Explore", model: "haiku", prompt: "look" } }, orch);
    expect(reason(taskExplore)).toBe("Orchid: the model is picked per role; leave `model` out.");
  });

  it("#256: while models are set, refuses any spawn while a settings file or the session's environment would move subagents off the orchestrator's model", async () => {
    const repo = tempRepo();
    const home = tempDir();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models: {}, requireLedgerEntryForAgents: false }));
    const spawn = { tool_name: "Agent", tool_input: { subagent_type: "feature-dev:code-reviewer", prompt: "Review." } };
    // Nothing sets a subagent model: a plain spawn passes, supervised (FORCE on) or not. Supervised,
    // the orchestrator starts only Explore and Plan subagents (#106).
    const explore = { tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "Look." } };
    expect(decision((await hook(repo, "pre-tool-use", spawn, { HOME: home })).out)).toBeUndefined();
    expect(decision((await hook(repo, "pre-tool-use", explore, { HOME: home, ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" })).out)).toBeUndefined();
    // Supervised, the environment Claude Code gives its hooks must hold subagents to the model.
    const unforced = await hook(repo, "pre-tool-use", explore, { HOME: home, ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: "haiku" });
    expect(decision(unforced.out)).toBe("deny");
    expect(JSON.parse(unforced.out).hookSpecificOutput.permissionDecisionReason).toContain("CLAUDE_CODE_SUBAGENT_MODEL");
    // A settings file that sets one is refused by name, supervised or not.
    mkdirSync(path.join(repo, ".claude"), { recursive: true });
    writeFileSync(path.join(repo, ".claude", "settings.local.json"), JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "0" } }));
    const r = await hook(repo, "pre-tool-use", spawn, { HOME: home });
    expect(decision(r.out)).toBe("deny");
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toContain(path.join(repo, ".claude", "settings.local.json"));
  });

  it("can be switched off in orchid.config.json", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ requireLedgerEntryForAgents: false }));
    const r = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: "anything" } });
    expect(r.out).toBe("");
  });
});

describe("PreCompact hook", () => {
  function transcript(dir: string) {
    const file = path.join(dir, "t.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "go" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Waiting on worker-2's tests." }] } }),
        "not json",
      ].join("\n"),
    );
    return file;
  }

  it("saves an automatic checkpoint and lets compaction run when unsupervised", async () => {
    const repo = tempRepo();
    const r = await hook(repo, "pre-compact", { trigger: "auto", transcript_path: transcript(tempDir()) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Keep the summary short/);
    const prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toContain("Automatic checkpoint before a auto compaction");
    expect(prompt).toContain("Waiting on worker-2's tests.");
  });

  it("lets a supervised orchestrator compact until its allowance (default 1) is used up", async () => {
    const repo = tempRepo();
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    ledger.startSession("s1", "startup");
    ledger.close();
    const r = await hook(repo, "pre-compact", { trigger: "auto", session_id: "s1" }, { ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Keep the summary short/);
    // The supervisor counts compactions itself; PostCompact must not add to it.
    await hook(repo, "post-compact", { session_id: "s1" }, { ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1" });
    const after = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(after.getSession("s1")!.compactions).toBe(0);
    after.close();
  });

  it("blocks auto compaction under the supervisor once the allowance is used, and asks it to clear instead", async () => {
    const repo = tempRepo();
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    ledger.startSession("s1", "startup");
    ledger.recordCompaction("s1");
    ledger.close();
    const r = await hook(repo, "pre-compact", { trigger: "auto", session_id: "s1" }, { ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1" });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/supervisor will checkpoint and clear/);
    const manual = await hook(repo, "pre-compact", { trigger: "manual" }, { ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1" });
    expect(manual.code).toBe(0);
  });

  it("PostCompact counts compactions on the session", async () => {
    const repo = tempRepo();
    await hook(repo, "post-compact", { session_id: "s9" });
    await hook(repo, "post-compact", { session_id: "s9" });
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(ledger.getSession("s9")!.compactions).toBe(2);
    ledger.close();
  });
});

describe("SessionStart hook under the supervisor", () => {
  it("leaves the supervisor's session source alone", async () => {
    const repo = tempRepo();
    let ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    ledger.startSession("s1", "clear");
    ledger.close();
    await hook(repo, "session-start", { session_id: "s1", source: "startup" }, { ORCHID_SUPERVISED: "1" });
    ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(ledger.getSession("s1")!.source).toBe("clear");
    ledger.close();
  });
});

describe("SessionEnd hook", () => {
  it("records a normal exit as stop and /clear as clear, so neither looks like a crash", async () => {
    const repo = tempRepo();
    await hook(repo, "session-start", { session_id: "a", source: "startup" });
    await hook(repo, "session-end", { session_id: "a", reason: "prompt_input_exit" });
    await hook(repo, "session-start", { session_id: "b", source: "startup" });
    await hook(repo, "session-end", { session_id: "b", reason: "clear" });
    await hook(repo, "session-start", { session_id: "c", source: "startup" });
    await hook(repo, "session-end", { session_id: "c", reason: "other" }, { ORCHID_SUPERVISED: "1" });
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(ledger.getSession("a")!.end_reason).toBe("stop");
    expect(ledger.getSession("b")!.end_reason).toBe("clear");
    expect(ledger.getSession("c")!.ended_at).toBeNull(); // the supervisor owns its sessions
    ledger.close();
  });
});

describe("configured command", () => {
  it("uses hookCommand in the prompt and in refusals, and logs refusals", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ hookCommand: "node /opt/orchid/main.js" }));
    const prompt = (await orchid(repo, ["prompt"])).out;
    expect(prompt).toContain("`node /opt/orchid/main.js agent register");
    expect(prompt).not.toMatch(/`orchid /);
    const r = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { prompt: "x" } });
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toContain("node /opt/orchid/main.js agent register");
    await hook(repo, "pre-tool-use", { tool_name: "Write", tool_input: { file_path: "src/x.ts" } });
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(ledger.listEvents({ kind: "guard.denied" }).map((e) => e.payload.tool)).toEqual(["Agent", "Write"]);
    ledger.close();
  });
});

describe("isEditable", () => {
  it("matches folder prefixes and exact files inside the root only", () => {
    const allowed = [".orchid/", "ROADMAP.md", "docs/"];
    expect(isEditable("/r/docs/a.md", "/r", allowed)).toBe(true);
    expect(isEditable("/r/docs", "/r", allowed)).toBe(true);
    expect(isEditable("/r/ROADMAP.md", "/r", allowed)).toBe(true);
    expect(isEditable("/r/ROADMAP.md.bak", "/r", allowed)).toBe(false);
    expect(isEditable("/r/docsx/a.md", "/r", allowed)).toBe(false);
    expect(isEditable("/r/../etc/x", "/r", allowed)).toBe(false);
  });
});

describe("hook binary", () => {
  it("reads stdin and exits 2 when blocking, as Claude Code expects", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ compactionsAllowed: 0 }));
    const [node, args] = orchidSourceArgs("hook", "pre-compact");
    const r = spawnSync(node, args, {
      cwd: repo,
      input: JSON.stringify({ trigger: "auto", session_id: "s1", cwd: repo }),
      env: { ...process.env, ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1" },
      encoding: "utf8",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/compaction blocked/);
  });
});

describe("hooks in a worker's own session (#106)", () => {
  it("under the supervisor, refuse tagged and worker spawns from the orchestrator, every spawn from a worker, and claim no row", async () => {
    const repo = tempRepo();
    const id = (await orchid(repo, ["agent", "register", "--role", "worker", "--task", "T1"])).out;
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SUPERVISED: "1" };
    for (const tool_input of [{ prompt: `[orchid:${id}] go` }, { subagent_type: "general-purpose", prompt: `[orchid:${id}] go` }, { subagent_type: "orchid:implementer", prompt: "go" }, { subagent_type: "Explore", prompt: `[orchid:${id}] go` }]) {
      const r = await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input }, orch);
      expect(decision(r.out)).toBe("deny");
      expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toMatch(/sessions of their own/);
    }
    expect(decision((await hook(repo, "pre-tool-use", { tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "find the parser" } }, orch)).out)).toBeUndefined();
    const worker = { ORCHID_ROLE: "worker", ORCHID_SUPERVISED: "1" };
    const w = await hook(repo, "pre-tool-use", { session_id: "w-s", tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "x" } }, worker);
    expect(JSON.parse(w.out).hookSpecificOutput.permissionDecisionReason).toMatch(/Workers do not start subagents/);
    // A subagent that starts anyway runs nobody's row.
    await hook(repo, "subagent-start", { agent_id: "sub-x", agent_type: "orchid:implementer" }, orch);
    expect(JSON.parse((await orchid(repo, ["agent", "show", id])).out)).toMatchObject({ status: "queued", session_id: null });
  });

  it("know the worker by its session: its heartbeat and its compactions count", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init"]);
    const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    try {
      ledger.registerAgent({ id: "w1", role: "worker", session_id: "w1-session", status: "running" });
    } finally {
      ledger.close();
    }
    const env = { ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "w1-session", ORCHID_AGENT_ID: "w1", ORCHID_SUPERVISED: "1" };
    await hook(repo, "pre-tool-use", { session_id: "w1-session", tool_name: "Read", tool_input: { file_path: path.join(repo, "README.md"), offset: 1 } }, env);
    await hook(repo, "pre-compact", { session_id: "w1-session", trigger: "auto" }, env);
    // The orchestrator's session is no worker's.
    await hook(repo, "pre-tool-use", { session_id: "w1-session", tool_name: "Read", tool_input: { file_path: path.join(repo, "README.md"), offset: 1 } }, { ...env, ORCHID_ROLE: "orchestrator" });
    const after = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    try {
      expect(after.getSetting("heartbeat:w1")).toBeDefined();
      expect(after.getSetting("compactions:w1")).toBe("1");
    } finally {
      after.close();
    }
  });
});
