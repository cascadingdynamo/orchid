import { Command, CommanderError, Option } from "commander";
import { normalizePath, type WorktreeSource } from "../git/worktrees.js";
import type { AgentPatch } from "../ledger/ledger.js";
import { Project, projectPaths } from "../ledger/project.js";
import { PidSessionProbe, type ReconcileResult, type SessionProbe } from "../ledger/reconcile.js";
import { AGENT_ROLES, AGENT_STATUSES, TASK_STATUSES, type AgentRole, type AgentStatus, type TaskStatus } from "../ledger/schema.js";
import { renderStateMarkdown } from "../ledger/state.js";

export interface CliDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  sessions?: SessionProbe;
  worktrees?: WorktreeSource;
  now?: () => Date;
}

function parseIntStrict(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`Not a whole number: ${value}`);
  return n;
}

const list = (value: string) => value.split(",").map((s) => s.trim()).filter(Boolean);

function describeReconcile(r: ReconcileResult): string[] {
  const lines: string[] = [];
  for (const a of r.abandoned) lines.push(`Marked ${a.id} abandoned: its worktree ${a.worktree_path} is gone.`);
  for (const a of r.stalled) lines.push(`Marked ${a.id} stalled: it was running but its session is not live.`);
  for (const o of r.orphans) lines.push(`Orphan worktree ${o.path}${o.branch ? ` (${o.branch})` : ""}: no agent owns it. Left in place.`);
  if (r.unchecked.length) {
    lines.push(`Could not check sessions for ${r.unchecked.map((a) => a.id).join(", ")} (no pid recorded).`);
  }
  return lines;
}

/** Build and run the `orchid` command. Returns the process exit code. */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  let project: Project | undefined;
  const open = (actor = "cli") => {
    project ??= new Project(projectPaths(deps.cwd, deps.env), deps.sessions ?? new PidSessionProbe(), {
      actor: deps.env.ORCHID_ACTOR || actor,
      worktrees: deps.worktrees,
      now: deps.now,
    });
    return project;
  };
  const json = (value: unknown) => deps.out(JSON.stringify(value, null, 2));
  const refresh = () => open().snapshot();

  const program = new Command()
    .name("orchid")
    .description("Supervisor ledger for a long-running Claude Code orchestrator.")
    .exitOverride()
    .configureOutput({ writeOut: (s) => deps.out(s.trimEnd()), writeErr: (s) => deps.err(s.trimEnd()) });

  program
    .command("status")
    .description("Reconcile with git and live sessions, refresh STATE.md, and print the state.")
    .option("--json", "print JSON")
    .option("--all", "include finished agents")
    .option("--no-reconcile", "only read the ledger; change nothing")
    .action((opts: { json?: boolean; all?: boolean; reconcile: boolean }) => {
      const { snapshot, result } = open().snapshot({ reconcile: opts.reconcile, showAll: opts.all });
      if (opts.json) {
        json({ ...snapshot, reconcile: result ?? null });
        return;
      }
      const notes = result ? describeReconcile(result) : [];
      if (notes.length) deps.out(notes.join("\n") + "\n");
      deps.out(renderStateMarkdown(snapshot));
    });

  program
    .command("reconcile")
    .description("Compare the ledger with git worktrees and live sessions, and fix agent statuses.")
    .option("--json", "print JSON")
    .action((opts: { json?: boolean }) => {
      const { result } = open("reconcile").snapshot({ reconcile: true });
      if (opts.json) return json(result);
      const notes = describeReconcile(result!);
      deps.out(notes.length ? notes.join("\n") : "Ledger matches git and live sessions.");
    });

  const agent = program.command("agent").description("Register and update agents.");

  agent
    .command("register")
    .description("Add an agent to the ledger and print its id.")
    .addOption(new Option("--role <role>", "agent role").choices(AGENT_ROLES).makeOptionMandatory())
    .option("--id <id>", "agent id (default: orch-N or worker-N)")
    .option("--task <taskId>", "task this agent works on")
    .option("--worktree <path>", "the agent's git worktree")
    .option("--branch <branch>", "the agent's branch")
    .option("--session <sessionId>", "Claude session id")
    .option("--pid <pid>", "process id used to check the session is live", parseIntStrict)
    .addOption(new Option("--status <status>", "initial status").choices(AGENT_STATUSES).default("queued"))
    .option("--summary <text>", "short note on what the agent is doing")
    .option("--json", "print the agent as JSON")
    .action((opts) => {
      const p = open();
      const created = p.ledger.registerAgent({
        role: opts.role as AgentRole,
        id: opts.id,
        task_id: opts.task,
        worktree_path: opts.worktree ? normalizePath(opts.worktree, deps.cwd) : undefined,
        branch: opts.branch,
        session_id: opts.session,
        pid: opts.pid,
        status: opts.status as AgentStatus,
        last_summary: opts.summary,
      });
      refresh();
      if (opts.json) json(created);
      else deps.out(created.id);
    });

  agent
    .command("update <id>")
    .description("Change an agent's fields. Only the options you pass change.")
    .addOption(new Option("--status <status>", "new status").choices(AGENT_STATUSES))
    .option("--task <taskId>")
    .option("--worktree <path>")
    .option("--branch <branch>")
    .option("--session <sessionId>")
    .option("--pid <pid>", "process id", parseIntStrict)
    .option("--summary <text>", "short note on progress or outcome")
    .option("--json", "print the agent as JSON")
    .action((id: string, opts) => {
      const patch: AgentPatch = {
        status: opts.status,
        task_id: opts.task,
        worktree_path: opts.worktree ? normalizePath(opts.worktree, deps.cwd) : undefined,
        branch: opts.branch,
        session_id: opts.session,
        pid: opts.pid,
        last_summary: opts.summary,
      };
      const updated = open().ledger.updateAgent(id, patch);
      refresh();
      if (opts.json) json(updated);
      else deps.out(`${updated.id}: ${updated.status}`);
    });

  agent
    .command("show <id>")
    .description("Print one agent as JSON.")
    .action((id: string) => {
      const found = open().ledger.getAgent(id);
      if (!found) throw new Error(`No agent with id ${id}`);
      json(found);
    });

  const task = program.command("task").description("Add and update tasks.");

  task
    .command("add <id> <title>")
    .option("--ref <roadmapRef>", "roadmap section this task comes from")
    .option("--depends <ids>", "comma-separated task ids", list)
    .option("--owner <agentId>")
    .addOption(new Option("--status <status>").choices(TASK_STATUSES).default("todo"))
    .action((id: string, title: string, opts) => {
      open().ledger.addTask({
        id,
        title,
        roadmap_ref: opts.ref,
        depends_on: opts.depends,
        owner_agent: opts.owner,
        status: opts.status as TaskStatus,
      });
      refresh();
      deps.out(id);
    });

  task
    .command("update <id>")
    .option("--title <title>")
    .option("--ref <roadmapRef>")
    .option("--depends <ids>", "comma-separated task ids", list)
    .option("--owner <agentId>")
    .addOption(new Option("--status <status>").choices(TASK_STATUSES))
    .action((id: string, opts) => {
      const t = open().ledger.updateTask(id, {
        title: opts.title,
        roadmap_ref: opts.ref,
        depends_on: opts.depends,
        owner_agent: opts.owner,
        status: opts.status,
      });
      refresh();
      deps.out(`${t.id}: ${t.status}`);
    });

  const question = program.command("question").description("Questions waiting on you.");

  question
    .command("ask <text>")
    .option("--agent <agentId>")
    .option("--options <choices>", "comma-separated choices", list)
    .action((text: string, opts) => {
      const q = open().ledger.askQuestion({ text, agent_id: opts.agent, options: opts.options });
      refresh();
      deps.out(String(q.id));
    });

  question
    .command("answer <id> <answer>")
    .action((id: string, answer: string) => {
      open().ledger.answerQuestion(parseIntStrict(id), answer);
      refresh();
      deps.out(`#${id} answered`);
    });

  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.code === "commander.helpDisplayed" || err.code === "commander.version" ? 0 : err.exitCode || 1;
    }
    deps.err(`orchid: ${(err as Error).message}`);
    return 1;
  } finally {
    project?.close();
  }
}
