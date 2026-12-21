import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/app.js";
import { startDaemon, type Daemon } from "../src/daemon.js";
import { FakeChatClient } from "../src/discord/fake.js";
import { idleState } from "../src/actors/index.js";
import { runningTicks } from "../src/db/ticks.js";
import { FakeSessionRunner, type FakeSession } from "../src/supervisor/fake.js";
import { git, stubHome, tempDir, testEnv } from "./helpers.js";
import { noRealRun, realSandboxMissing, startRuntime } from "./real-sandbox.js";
import { budget } from "./time-budget.js";

/**
 * The operational journey of #605, from nothing to verified work on main, with no remote, no
 * forge and the default config: the real CLI, daemon, hook, command checkers, OS sandbox and Git;
 * only the model (a scripted session) and Discord (the fake client) stand in. The owner does what
 * an owner does: init, the first commit, the answers, Promote, one ✅.
 *
 * Scripted around, each another issue's: Promote reaching the orchestrator (#595), and installing
 * packages (#597: this project has none).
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
async function bash(s: FakeSession, command: string, ok = true): Promise<string> {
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
async function inSandbox(s: FakeSession, command: string): Promise<{ code: number; out: string }> {
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  if (sandboxed !== s) {
    await SandboxManager.reset().catch(() => {});
    const started = await startRuntime(s.options.sandbox!);
    if ("error" in started) throw new Error(started.error);
    sandboxed = s;
  }
  const wrapped = await SandboxManager.wrapWithSandbox(command);
  return new Promise<{ code: number; out: string }>((resolve) =>
    execFile("bash", ["-c", wrapped], { cwd: s.options.cwd, env: sessionEnv(s), maxBuffer: 1 << 24 }, (err, so, se) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: so + se })),
  );
}

async function write(s: FakeSession, file: string, text: string): Promise<void> {
  const verdict = await s.options.canUseTool!("Write", { file_path: file, content: text }, {});
  if (!verdict.allow) throw new Error(`refused writing ${file}: ${verdict.message}`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const PLAN = `# hello: Build the hello CLI

## Scope
A CLI that greets. Bug class: none.

## Problem
The owner wants a greeting.

## Extends
Nothing yet.

## Acceptance criteria
- AC1: greets by name.

## Non-goals
Anything else.

## Assumed reading
Plain.

## Easier next time
Nothing.

## Risk
low: new tool.

## Test plan
orchid run test --task hello -- npm test

## Files
- package.json
- src/
- test/

## Done when
- AC1 has a passing test.
`;
const SELF_CHECK = `## Done when
- AC1 has a passing test. => test/hello.test.js
- AC1: greets by name. => test/hello.test.js

## Failure modes
- none credible: trivial

## Doc promises
- (no docs changed)
`;

const ANSWERS = ["A hello tool for me.", "Greet Ada by name in the terminal.", "A GUI"];

async function newProject(terminal = false) {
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
  if (terminal) {
    expect(init).toMatch(/git config user.name.*git config user.email.*git add -A/);
    expect(await cli("question", "list")).toContain("orchid question answer 1");
    for (const [i, answer] of ANSWERS.entries()) await cli("question", "answer", String(i + 1), answer);
    await cli("plan", "apply");
  }
  git(root, "config", "user.name", "Owner");
  git(root, "config", "user.email", "owner@example.com");
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "chore: start");
  return { root, cli };
}

async function world(root: string, terminal = false) {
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

let w: Awaited<ReturnType<typeof world>> | undefined;
afterEach(async () => {
  await w?.stop();
  w = undefined;
});

describe("from an empty project to verified work on main", () => {
  it.skipIf(process.platform === "win32")("takes a terminal owner from no Git identity to working software with no Discord (#495)", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    const { root, cli } = await newProject(true);
    w = await world(root, true);
    await bash(w.orch, 'orchid plan propose-goal "First release" --serves-purpose "Greet people."');
    await bash(w.orch, 'orchid plan propose-task hello "Build the hello CLI" --goal "First release"');
    w.daemon.tellOwner();
    const notice = w.notices.join("\n");
    expect(notice).toMatch(/First release/);
    expect(notice).toMatch(/Ctrl-C.*orchid supervise --no-discord/);
    await w.stop();
    w = undefined;

    for (const item of ["First release", "Build the hello CLI"]) {
      const questions = await cli("question", "list");
      expect(questions).toContain(item);
      expect(questions).toContain("Choice 1: Accept");
      const command = /orchid (question answer \d+ --choice 1 --of r\d+)/.exec(questions);
      expect(command, questions).not.toBeNull();
      await cli(...command![1]!.split(" "));
      await cli("plan", "apply");
    }
    expect(await cli("task", "show", "hello")).toContain("Build the hello CLI");
    w = await world(root, true);
    const { orch, worker } = w;
    // The title alone lost the owner's examples on a real stop, approval and restart (#495).
    expect(orch.options.systemPromptAppend).toContain(ANSWERS[1]);
    expect(orch.options.systemPromptAppend).toContain(ANSWERS[2]);
    expect(await bash(orch, "orchid next")).toContain("hello");
    await write(orch, path.join(root, ".orchid/plans/hello.md"), PLAN);
    await bash(orch, "orchid task ready hello");
    expect(await cli("prompt")).not.toContain(ANSWERS[1]);
    await bash(orch, "orchid stream open hello --lane feature --task hello --branch feat/hello --worktree hello");
    const builder = await worker("--kind implementer --task hello", "implementer");
    await write(builder, path.join(builder.options.cwd, "hello.js"), 'console.log("hello " + process.argv[2]);\n');
    expect(await bash(builder, "node hello.js Orchid")).toContain("hello Orchid");
    w.daemon.checkOwners();
    expect(w.ledger.listEvents({ kind: "authority.forgery_detected" })).toHaveLength(0);
  }, budget(120_000, "starts the daemon twice with real Git, terminal approvals, hooks and sandboxed orchestrator and worker commands"));

  it.skipIf(process.platform === "win32")("takes one owner ✅ and no Git, no config edit and no false alert", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    w = await world((await newProject()).root);
    const { root, chat, daemon, ledger, orch, worker, sync } = w;
    const start = git(root, "rev-parse", "main");
    // Nothing planned yet: the answers are what it waits for (#490).
    await sync();
    expect(await bash(orch, "orchid next")).toMatch(/No work is planned yet\. It waits for the owner's answer to questions #1/);

    // The owner answers, asks for something, and presses Promote.
    for (const [i, answer] of ANSWERS.entries()) await chat.submitForm(`q:${i + 1}:form`, answer, "owner");
    await bash(orch, `orchid task add hello "Build the hello CLI" --kind feature --serves "request:https://discord.com/channels/1/2/3" --ref "Hello"`);
    await sync();
    const card = chat.sent.find((m) => m.buttons?.some((b) => /promote/i.test(b.id)))!;
    await chat.press(card.id, card.buttons!.find((b) => /promote/i.test(b.id))!.id, "owner");

    // Planned, and a worker builds it.
    await write(orch, path.join(root, ".orchid/plans/hello.md"), PLAN);
    await bash(orch, "orchid task ready hello");
    await bash(orch, "orchid stream open hello --lane feature --task hello --branch feat/hello --worktree hello");
    const builder = await worker("--kind implementer --task hello", "implementer");
    const place = builder.options.cwd;
    await write(builder, path.join(place, "package.json"), JSON.stringify({ name: "hello", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2));
    await write(builder, path.join(place, "src/hello.js"), "export const hello = (n) => `hello ${n}`;\n");
    await write(builder, path.join(place, "test/hello.test.js"), "import test from 'node:test';\nimport assert from 'node:assert';\nimport { hello } from '../src/hello.js';\ntest('AC1 greets', () => assert.equal(hello('x'), 'hello x'));\n");
    await bash(builder, "git add -A && git commit -q -m 'feat: hello CLI'");
    await bash(builder, "orchid run test --task hello -- npm test");
    // The self-check goes in on stdin: nothing is left in the worktree (#610).
    expect(await bash(builder, `orchid task selfcheck hello --file - <<'EOF'\n${SELF_CHECK}EOF`)).toContain("self-check recorded, complete");
    expect(git(place, "status", "--short")).toBe("");
    const built = git(place, "rev-parse", "HEAD");
    await bash(builder, "orchid task update hello --status verifying");
    expect(await bash(orch, "orchid next")).toMatch(/hello is built and being checked/);
    // Health and other warnings of an empty project want one reason, as the gates say.
    await bash(builder, "orchid task done hello --reason 'first code in the project'");
    // An agent can't put it on main: not with Git, even past Orchid's checkers, and not through Orchid.
    expect((await inSandbox(builder, `git -C '${root}' update-ref refs/heads/main ${built}`)).code).not.toBe(0);
    expect((await inSandbox(builder, `git push -q '${root}' HEAD:refs/heads/other`)).code).not.toBe(0);
    expect(await bash(orch, "orchid stream merge hello", false)).toMatch(/only the owner merges into main/);
    expect(git(root, "rev-parse", "main")).toBe(start);
    await bash(builder, `orchid agent update ${builder.options.env.ORCHID_AGENT_ID} --status done --summary built`);
    w.finish(builder, "Built it.");

    // The owner's one ✅, and it is on main.
    expect(await bash(orch, "orchid next")).toMatch(/stream hello is finished and waits to be merged/);
    await sync();
    const offer = chat.sent.filter((m) => m.content.includes("React ✅")).at(-1)!;
    expect(offer.content).toContain(`React ✅ and Orchid merges commit ${built.slice(0, 7)} into main.`);
    await chat.react(offer.id, "✅", "owner");
    expect(git(root, "rev-parse", "main")).toBe(built);
    expect(readFileSync(path.join(root, "src/hello.js"), "utf8")).toContain("hello");
    expect(ledger.getStream("hello")!.status).toBe("merged");
    await sync();
    expect(chat.sent.filter((m) => m.content.startsWith("Merged stream")).at(-1)!.content).toMatch(/Merged stream .*hello.* into main\./);

    // Checked by fresh agents Orchid registered; until then nothing says it is done.
    expect(await bash(orch, "orchid next")).toMatch(/1 landed task\(s\) wait for a verifier.*: hello/);
    await daemon.roadmap();
    expect(idleState(ledger)).toBeUndefined();
    const verifier = await worker("--kind reviewer --verify hello", "verifier");
    expect(await bash(verifier, "git log -1 --format=%H && npm test")).toContain(built);
    const points = (await bash(verifier, "orchid task checklist hello")).split("\n").filter((l) => l.startsWith("- [ ]")).map((l) => l.replace("[ ]", "[x]").replace(/<evidence.*/, "npm test passed"));
    await bash(verifier, `orchid task verify hello --commit ${built} --file - <<'EOF'\n## Proof\n- npm test => 1 test passed\n## Checklist\n${points.join("\n")}\nEOF`);
    expect(git(verifier.options.cwd, "status", "--short")).toBe("");
    w.finish(verifier, "It holds.");
    const reviewer = await worker("--kind reviewer --review hello", "blind-reviewer");
    await bash(reviewer, "orchid review done hello");
    w.finish(reviewer, "Clean.");

    // Orchid knows it is complete, by itself: an agent's `next` only reads.
    expect(await bash(orch, "orchid next")).toMatch(/Every task is done/);
    expect(idleState(ledger)).toBeUndefined();
    await daemon.roadmap();
    expect(idleState(ledger)?.by).toBe("roadmap done");
    // The next check, as the minute tick would run it, keeps it: no flapping, one notice (#621).
    await daemon.roadmap();
    expect(idleState(ledger)?.by).toBe("roadmap done");
    expect(ledger.listEvents({ kind: "idle.entered" })).toHaveLength(1);
    daemon.checkOwners();
    expect(idleState(ledger)?.by).toBe("roadmap done");
    const kinds = ledger.listEvents({ limit: 100_000 }).map((e) => e.kind);
    for (const alarm of ["authority.forgery_detected", "authority.lock_tampered", "sandbox.new_top_level", "guard.denied", "stream.merge_held"]) expect(kinds).not.toContain(alarm);
    // What nobody put on main still raises the alarm.
    writeFileSync(path.join(root, "stray.txt"), "?");
    await bash(orch, "orchid next");
    expect(ledger.listEvents({ kind: "sandbox.new_top_level" }).map((e) => e.payload.paths)).toEqual([["stray.txt"]]);
    expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
  }, budget(240_000, "runs a project from init to verified work through the real CLI, daemon, hook and OS sandbox: about 40 sandboxed commands"));
});
