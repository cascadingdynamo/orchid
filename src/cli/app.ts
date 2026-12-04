import path from "node:path";
import { Command, CommanderError, Option } from "commander";
import { normalizePath, type WorktreeSource } from "../git/worktrees.js";
import type { AgentPatch } from "../ledger/ledger.js";
import { Project, projectPaths } from "../ledger/project.js";
import { PidSessionProbe, type ReconcileResult, type SessionProbe } from "../ledger/reconcile.js";
import { AGENT_ROLES, AGENT_STATUSES, TASK_STATUSES, type AgentRole, type AgentStatus, type TaskStatus } from "../ledger/schema.js";
import { renderStateMarkdown } from "../ledger/state.js";
import { loadConfig } from "../config.js";
import { HANDLERS, type HookName } from "../hooks/handlers.js";
import { initProject } from "../init.js";
import { buildOrchestratorPrompt } from "../orchestrator/prompt.js";
import { TEMPLATES, type TemplateName } from "../templates.js";
import { defaultJobsDbPath, JobQueue } from "../jobs/queue.js";
import { approvalTag, checkMove, enforce } from "../ledger/gates.js";
import { SEVERITIES, type Severity } from "../ledger/schema.js";
import { joinCommand, runJob } from "../jobs/run.js";

export interface CliDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  sessions?: SessionProbe;
  worktrees?: WorktreeSource;
  now?: () => Date;
  /** Reads all of stdin; used by `orchid hook`. */
  stdin?: () => Promise<string>;
  /** The machine-wide job queue for `orchid run`. Default: the one at ORCHID_JOBS_DB or ~/.local/state/orchid/jobs.db. */
  jobs?: JobQueue;
  /** How often a waiting `orchid run` checks for a slot. */
  jobPollMs?: number;
  /** Pass `orchid run` output through to this process (default true). */
  echoRuns?: boolean;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function parseIntStrict(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`Not a whole number: ${value}`);
  return n;
}

const collect = (value: string, previous: string[]) => [...previous, value];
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

  /** Move a task through its gate, in the project's enforcement mode. Returns false if refused. */
  const move = (id: string, to: TaskStatus, opts: { force?: boolean; promoted?: boolean } = {}): boolean => {
    const p = open();
    const config = loadConfig(p.paths.root);
    const task = p.ledger.getTask(id);
    if (!task) throw new Error(`No task with id ${id}`);
    if (opts.force && deps.env.ORCHID_ROLE) throw new Error("--force is for the owner, not for agents.");
    const ctx = { ledger: p.ledger, orchidDir: p.paths.dir, root: p.paths.root };
    let result = checkMove(ctx, task, to, { promoted: opts.promoted });
    // A high-risk plan asks the owner once; the answer is an ordinary ledger question.
    if (!result.ok && to === "ready" && result.patch?.risk === "high" && !p.ledger.listQuestions().some((q) => q.agent_id === approvalTag(id))) {
      const q = p.ledger.askQuestion({
        agent_id: approvalTag(id),
        text: `Approve the high-risk plan for ${id} (${task.title})? It is at ${result.patch.plan_path}.`,
        options: ["Approve", "Reject"],
      });
      result = { ...result, reason: `${result.reason} Asked the owner (question #${q.id}); run this again once it is answered.` };
    }
    const outcome = enforce(p.ledger, config.enforcement, task, to, result, { force: opts.force, actor: deps.env.ORCHID_ACTOR || (deps.env.ORCHID_ROLE ? "agent" : "cli") });
    if (!outcome.applied) {
      deps.err(`Refused: ${result.reason}`);
      return false;
    }
    if (outcome.warning) deps.err(outcome.warning);
    p.ledger.updateTask(id, { status: to, ...(result.patch ?? {}) });
    refresh();
    deps.out(`${id}: ${to}`);
    return true;
  };
  let taskExit = 0;

  task
    .command("add <id> <title>")
    .option("--ref <roadmapRef>", "roadmap section this task comes from")
    .option("--depends <ids>", "comma-separated task ids", list)
    .option("--owner <agentId>")
    .option("--lane <lane>", "fix or feature", "feature")
    .addOption(new Option("--severity <severity>").choices(SEVERITIES))
    .option("--priority <n>", "higher runs sooner within its lane", parseIntStrict)
    .option("--parent <id>", "the task this one follows up")
    .addOption(new Option("--status <status>", "default: inbox when an agent adds it, ready when you do").choices(TASK_STATUSES))
    .action((id: string, title: string, opts) => {
      // Work an agent finds goes to the inbox; you decide whether it is worth doing.
      const status = (opts.status as TaskStatus | undefined) ?? (deps.env.ORCHID_ROLE ? "inbox" : "ready");
      open().ledger.addTask({
        id,
        title,
        roadmap_ref: opts.ref,
        depends_on: opts.depends,
        owner_agent: opts.owner,
        status,
        lane: opts.lane,
        severity: opts.severity as Severity | undefined,
        priority: opts.priority,
        parent: opts.parent,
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
    .option("--force", "owner only: move past a gate anyway (logged)")
    .action((id: string, opts) => {
      const t = open().ledger.updateTask(id, {
        title: opts.title,
        roadmap_ref: opts.ref,
        depends_on: opts.depends,
        owner_agent: opts.owner,
      });
      if (opts.status) {
        if (!move(id, opts.status as TaskStatus, { force: opts.force })) taskExit = 1;
        return;
      }
      refresh();
      deps.out(`${t.id}: ${t.status}`);
    });

  task
    .command("promote <id>")
    .description("Owner only: take a task out of the inbox (inbox → planned).")
    .action((id: string) => {
      if (deps.env.ORCHID_ROLE) throw new Error("Only the owner promotes inbox items. Ask with `orchid question ask`.");
      if (!move(id, "planned", { promoted: true })) taskExit = 1;
    });

  task
    .command("ready <id>")
    .description("planned → ready: checks .orchid/plans/<id>.md (Scope, Risk, Test plan, Files); high risk needs your approval.")
    .option("--force", "owner only: move past the gate anyway (logged)")
    .action((id: string, opts: { force?: boolean }) => {
      if (!move(id, "ready", { force: opts.force })) taskExit = 1;
    });

  task
    .command("done <id>")
    .description("verifying → done: needs a passing `orchid run` on the task branch's head commit, from a clean tree.")
    .option("--force", "owner only: move past the gate anyway (logged)")
    .action((id: string, opts: { force?: boolean }) => {
      if (!move(id, "done", { force: opts.force })) taskExit = 1;
    });

  task
    .command("priority <id> <n>")
    .description("Set a task's priority; higher runs sooner within its lane.")
    .action((id: string, n: string) => {
      const t = open().ledger.updateTask(id, { priority: parseIntStrict(n) });
      refresh();
      deps.out(`${t.id}: priority ${t.priority}`);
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

  program
    .command("checkpoint")
    .description("Save decisions, next steps and a note to the ledger before a clear.")
    .requiredOption("--note <text>", "where things stand, in a few sentences")
    .option("--decision <text>", "a decision made (repeatable)", collect, [])
    .option("--next <text>", "a next step (repeatable)", collect, [])
    .option("--question <text>", "an open question for the human (repeatable)", collect, [])
    .option("--session <id>", "session id, if known")
    .action((opts: { note: string; decision: string[]; next: string[]; question: string[]; session?: string }) => {
      const p = open("orchestrator");
      const cp = p.ledger.transaction(() => {
        for (const text of opts.question) p.ledger.askQuestion({ text, agent_id: "orchestrator" });
        return p.ledger.addCheckpoint({
          note: opts.note,
          decisions: opts.decision,
          next_steps: opts.next,
          session_id: opts.session ?? deps.env.ORCHID_SESSION_ID,
        });
      });
      refresh();
      deps.out(`Checkpoint ${cp.id} saved. You can stop now.`);
    });

  program
    .command("prompt")
    .description("Print the prompt a fresh orchestrator would get.")
    .action(() => {
      const p = open();
      deps.out(buildOrchestratorPrompt(p, loadConfig(p.paths.root)));
    });

  let hookExit = 0;

  program
    .command("run [kind] [command...]")
    .description(
      "Run a test, build or check through the machine-wide queue and record it as evidence: orchid run test -- npm test. " +
        "Start it in the background from an agent: a Bash call times out long before a busy queue does.",
    )
    .option("--task <id>", "task this run is evidence for (default: ORCHID_TASK_ID)")
    .option("--stream <id>", "stream this run belongs to")
    .option("--queue", "show who holds and who waits for each pool, and stop")
    .option("--json", "with --queue, print JSON")
    .action(async (kind: string | undefined, command: string[], opts: { task?: string; stream?: string; queue?: boolean; json?: boolean }) => {
      const queue = deps.jobs ?? new JobQueue(defaultJobsDbPath(deps.env));
      try {
        if (opts.queue) {
          const rows = queue.list();
          if (opts.json) return json(rows);
          if (!rows.length) return deps.out("No jobs running or waiting.");
          deps.out(
            rows
              .map((j) => `${j.state === "running" ? "RUNNING" : "waiting"}  ${j.pool}/${j.kind}  ${j.task_id ?? "-"}  ${j.command}  (${j.project}, pid ${j.pid})`)
              .join("\n"),
          );
          return;
        }
        if (!kind || !command.length) throw new Error("Usage: orchid run <kind> -- <command>. See orchid run --help.");
        const p = open("run");
        const config = loadConfig(p.paths.root);
        const result = await runJob({
          kind,
          command: joinCommand(command),
          cwd: deps.cwd,
          project: p.paths.root,
          logDir: path.join(p.paths.dir, "runs"),
          config,
          ledger: p.ledger,
          queue,
          task_id: opts.task ?? (deps.env.ORCHID_TASK_ID || undefined),
          stream_id: opts.stream,
          env: deps.env,
          pollMs: deps.jobPollMs,
          log: deps.err,
          echo: deps.echoRuns,
        });
        hookExit = result.exitCode;
      } finally {
        if (!deps.jobs) queue.close();
      }
    });
  program
    .command("hook <name>")
    .description(`Run a Claude Code hook (${Object.keys(HANDLERS).join(", ")}). Reads the payload from stdin.`)
    .action(async (name: string) => {
      const handler = HANDLERS[name as HookName];
      if (!handler) throw new Error(`Unknown hook ${name}`);
      const raw = await (deps.stdin ?? readStdin)();
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const p = open("hook");
      const result = handler(payload, { project: p, config: loadConfig(p.paths.root), env: deps.env });
      if (result.stdout) deps.out(result.stdout);
      if (result.stderr) deps.err(result.stderr);
      hookExit = result.exitCode;
    });

  program
    .command("init")
    .description("Set up this repository for Orchid: config, roadmap, hooks, .gitignore and the ledger.")
    .option("--command <cmd>", "how hooks run Orchid", "orchid")
    .addOption(new Option("--template <name>", "project template").choices(Object.keys(TEMPLATES)).default("default"))
    .option("--rules <files>", "comma-separated rules files for the orchestrator", list)
    .action((opts: { command: string; template: TemplateName; rules?: string[] }) => {
      const root = projectPaths(deps.cwd, deps.env).root;
      const report = initProject({ root, command: opts.command, template: opts.template, rules: opts.rules });
      refresh();
      if (report.created.length) deps.out(`Created: ${report.created.join(", ")}`);
      if (report.updated.length) deps.out(`Updated: ${report.updated.join(", ")}`);
      if (report.unchanged.length) deps.out(`Left as is: ${report.unchanged.join(", ")}`);
      deps.out("Orchid is set up. Start Claude Code in this folder; the orchestrator gets its state on startup and after every /clear.");
    });

  program
    .command("supervise")
    .description("Run the supervisor and the Discord bot until stopped (Ctrl+C).")
    .option("--projects <file>", "JSON list of projects to run together (default: this repository)")
    .option("--no-discord", "run without Discord (alerts go to the terminal)")
    .option("--dashboard <port>", "serve a read-only status page on 127.0.0.1:<port>", parseIntStrict)
    .option("--watch-only", "mirror the ledger to Discord without running an orchestrator")
    .action(async (opts: { projects?: string; discord: boolean; dashboard?: number; watchOnly?: boolean }) => {
      const { startDaemon, loadProjects } = await import("../daemon.js");
      const projects = opts.projects
        ? loadProjects(path.resolve(deps.cwd, opts.projects))
        : [{ name: path.basename(projectPaths(deps.cwd, deps.env).root), root: projectPaths(deps.cwd, deps.env).root }];
      if (opts.watchOnly) for (const p of projects) p.supervise = false;

      let chat;
      if (opts.discord) {
        const need = (k: string) => {
          const v = deps.env[k];
          if (!v) throw new Error(`Missing ${k}. Set it, or run with --no-discord.`);
          return v;
        };
        const { DiscordJsChatClient } = await import("../discord/discordjs.js");
        chat = { client: new DiscordJsChatClient(need("DISCORD_TOKEN"), need("DISCORD_GUILD_ID")), ownerId: need("DISCORD_OWNER_ID") };
      }
      const { NtfyNotifier } = await import("../discord/notify.js");
      const notifier = deps.env.NTFY_URL ? new NtfyNotifier(deps.env.NTFY_URL) : undefined;
      const { SdkSessionRunner } = await import("../supervisor/sdk.js");
      const { authProblem, findClaude, readAuthStatus } = await import("../supervisor/auth.js");

      // Make sure the orchestrator will run on the Claude subscription login.
      const claude = findClaude();
      const supervised = projects.filter((p) => p.supervise !== false);
      if (supervised.length) {
        if (!claude) throw new Error("The `claude` CLI is not on PATH. Install Claude Code and log in first.");
        const status = readAuthStatus(claude);
        for (const p of supervised) {
          const problem = authProblem(status, loadConfig(p.root).allowApiBilling);
          if (problem) throw new Error(`${p.name}: ${problem}`);
        }
        deps.out(`Using ${claude} (logged in with ${status.authMethod ?? "unknown method"}). API key variables are removed from the orchestrator's environment.`);
      }

      const daemon = await startDaemon({ projects, runner: new SdkSessionRunner(), chat, notifier, log: deps.out, claudeExecutable: claude });
      let server: import("node:http").Server | undefined;
      if (opts.dashboard) {
        const { startDashboard } = await import("../dashboard.js");
        server = await startDashboard(daemon.projects, opts.dashboard);
        deps.out(`Dashboard on http://127.0.0.1:${opts.dashboard}`);
      }
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      deps.out("Stopping...");
      server?.close();
      await daemon.stop();
    });

  try {
    await program.parseAsync(argv, { from: "user" });
    return hookExit || taskExit;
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
