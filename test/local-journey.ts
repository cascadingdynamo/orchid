import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import { runCli } from "../src/cli/app.js";
import { runningTicks } from "../src/db/ticks.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { FakeChatClient } from "../src/discord/fake.js";
import { FakeSessionRunner, type FakeSession } from "../src/supervisor/fake.js";
import { git, stubHome, tempDir, testEnv } from "./helpers.js";
import { startRuntime } from "./real-sandbox.js";

/**
 * A local project for the journey tests, with no remote, no forge and the default config: the real
 * CLI, daemon, hook, command checkers, OS sandbox and Git; only the model (a scripted session) and
 * Discord (the fake client) stand in.
 */

const ORCHID = path.resolve("dist/cli/main.js");

/** The environment a session's commands run with. */
function sessionEnv(s: FakeSession): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(s.options.env)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

let sandboxed: FakeSession | undefined;

/** One Bash call as Claude Code makes it: the PreToolUse hook, canUseTool, then the OS sandbox. A refusal fails the journey. */
export async function bash(s: FakeSession, command: string, ok = true): Promise<string> {
  const env = sessionEnv(s);
  const payload = JSON.stringify({ session_id: s.options.sessionId, cwd: s.options.cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
  const hook = execFileSync(process.execPath, [ORCHID, "hook", "pre-tool-use"], { input: payload, cwd: s.options.cwd, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  expect(hook, `the hook let \`${command}\` through`).not.toMatch(/"permissionDecision":\s*"deny"/);
  const verdict = await s.options.canUseTool!("Bash", { command }, {});
  if (!verdict.allow) throw new Error(`refused \`${command}\`: ${verdict.message}`);
  const r = await inSandbox(s, String(verdict.updatedInput?.command ?? command));
  if (ok) expect(r.code, `\`${command}\`\n${r.out}`).toBe(0);
  return r.out;
}

/** A command in the session's OS sandbox, past the hook and the checkers: what the kernel alone allows. */
export async function inSandbox(s: FakeSession, command: string): Promise<{ code: number; out: string }> {
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  if (sandboxed !== s) {
    await SandboxManager.reset().catch(() => {});
    const started = await startRuntime(s.options.sandbox!);
    if ("error" in started) throw new Error(started.error);
    sandboxed = s;
  }
  // The runtime points a command's TMPDIR here, and opens it only where it exists; a fresh machine has none.
  mkdirSync("/tmp/claude", { recursive: true });
  const wrapped = await SandboxManager.wrapWithSandbox(command);
  return new Promise<{ code: number; out: string }>((resolve) =>
    execFile("bash", ["-c", wrapped], { cwd: s.options.cwd, env: sessionEnv(s), maxBuffer: 1 << 24 }, (err, so, se) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: so + se })),
  );
}

export async function write(s: FakeSession, file: string, text: string): Promise<void> {
  const verdict = await s.options.canUseTool!("Write", { file_path: file, content: text }, {});
  if (!verdict.allow) throw new Error(`refused writing ${file}: ${verdict.message}`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** An empty Git project, `init` run by an owner with no Git identity yet; `terminal`: they answer the setup questions there with `answers`. */
export async function newProject(answers?: string[]) {
  const base = tempDir();
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  const root = path.join(base, "proj");
  for (const d of [home, bin, root]) mkdirSync(d);
  writeFileSync(path.join(bin, "orchid"), `#!/bin/sh\nexec ${process.execPath} ${ORCHID} "$@"\n`);
  chmodSync(path.join(bin, "orchid"), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  stubHome(home);
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(home, ".gitconfig"));
  writeFileSync(path.join(home, ".gitconfig"), "[user]\nuseConfigOnly=true\n");
  git(root, "init", "-q", "-b", "main");
  const cli = async (...args: string[]) => {
    const lines: string[] = [];
    const out = (s: string) => lines.push(s);
    const code = await runCli(args, { cwd: root, env: testEnv({ HOME: home, ORCHID_ROOT: undefined }), out, err: out });
    expect(code, lines.join("\n")).toBe(0);
    return lines.join("\n");
  };
  const init = await cli("init");
  if (answers) {
    expect(init).toMatch(/git config user.name.*git config user.email.*git add -A/);
    expect(await cli("question", "list")).toContain("orchid question answer 1");
    for (const [i, answer] of answers.entries()) await cli("question", "answer", String(i + 1), answer);
    await cli("plan", "apply");
  }
  git(root, "config", "user.name", "Owner");
  git(root, "config", "user.email", "owner@example.com");
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "chore: start");
  return { root, cli };
}

export async function world(root: string, terminal = false) {
  const notices: string[] = [];
  const chat = new FakeChatClient({}, []);
  const turns = new Map<FakeSession, () => void>();
  // A worker's turn lasts until the journey ends it; the orchestrator's ends at once.
  const runner = new FakeSessionRunner((_, s) => (s.options.env.ORCHID_ROLE === "worker" ? new Promise<void>((r) => turns.set(s, r)) : undefined));
  const daemon: Daemon = await startDaemon({ projects: [{ name: "proj", root }], runner, chat: terminal ? undefined : { client: chat, ownerId: "owner" }, log: (s) => notices.push(s) });
  const rp = daemon.projects[0]!;
  // The journey runs the roadmap check itself (daemon.roadmap()): the minute tick that also runs it
  // would land wherever a slow run reaches the minute, and turn Maintenance on before the step that checks it (#619).
  const minute = runningTicks().filter((t) => t.label === "daemon schedules");
  expect(minute).toHaveLength(1);
  minute[0]!.stop();
  const orch = runner.sessions[0]!;
  /** A worker for what `register` names, started; its session once it runs. */
  const worker = async (register: string, type: string) => {
    const id = (await bash(orch, `orchid agent register --role worker ${register}`)).trim().split("\n").at(-1)!;
    await bash(orch, `orchid agent start ${id} --type orchid:${type} --prompt - <<'EOF'\nDo your part.\nEOF`);
    return vi.waitFor(() => {
      const s = runner.sessions.find((x) => x.options.env.ORCHID_AGENT_ID === id);
      if (!s) throw new Error(`${id} has no session yet`);
      return s;
    }, { timeout: 20_000 });
  };

  return {
    root, chat, notices, worker, daemon, ledger: rp.project.ledger,
    orch,
    sync: () => rp.bot!.sync(),
    /** The worker's last words and the end of its turn. */
    finish(s: FakeSession, text: string) {
      s.emit({ type: "text", text });
      turns.get(s)?.();
    },
    async stop() {
      for (const end of turns.values()) end();
      await (await import("@anthropic-ai/sandbox-runtime")).SandboxManager.reset().catch(() => {});
      sandboxed = undefined;
      await daemon.stop();
    },
  };
}
