import { lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentSandboxConfig, ALLOW, credentialPath, approvalTag, awaitApproval, DEFAULT_AGENT_SANDBOX, DENY, installHelp, OWNER, requestApproval, checksRoot, sandboxPlan, sandboxSupport, sessionCacheDir, useApproval, worktreesRoot } from "../../src/authority/index.js";
import { addStreamWorktree, ensureOrchestratorPlace, isMainPlace } from "../../src/git/admin.js";
import { restrictedTier, runsProjectCode } from "../../src/supervisor/restricted.js";
import { hiddenRead, readableAround } from "../../src/authority/sandbox.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { agentSocketPath } from "../../src/daemon/rpc.js";
import { socketRoots } from "../../src/daemon/socket-path.js";
import { git, tempDir, tempRepo, testProject, rootLedger } from "../helpers.js";

const supported = { supported: true, missing: [] };

describe("the sandbox options", () => {
  it("allows writes only to agents' places, checks, caches and tmp; the main repository and Orchid's state are read-only", () => {
    const home = tempDir();
    const root = path.join(home, "code", "proj");
    mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(root, "package-lock.json"), "{}");
    mkdirSync(path.join(worktreesRoot(root), "s1"), { recursive: true });
    mkdirSync(path.join(worktreesRoot(root), ".orchestrator"), { recursive: true });
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, tmp: "/tmp", platform: "linux", support: supported, env: {} });
    const s = plan.settings!;
    expect(plan.mode).toBe("sandboxed");
    expect(s).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, excludedCommands: [] });
    // Each place, never the areas themselves: only Orchid makes places.
    expect(s.filesystem.allowWrite.sort()).toEqual([path.join(worktreesRoot(root), "s1"), path.join(worktreesRoot(root), ".orchestrator"), path.join(worktreesRoot(root), ".agent-cache"), "/tmp"].sort());
    expect(s.filesystem.allowWrite).not.toContain(worktreesRoot(root));
    // The orchestrator's Claude Code files stay read-only whether or not they exist yet.
    expect(s.filesystem.denyWrite).toEqual(expect.arrayContaining([".claude", ".mcp.json", "CLAUDE.md"].map((f) => path.join(worktreesRoot(root), ".orchestrator", f))));
    // Nothing under the main checkout, its .git included, and not Orchid's machine state.
    expect(s.filesystem.allowWrite.some((p) => p.startsWith(root + path.sep) || p === root)).toBe(false);
    expect(s.filesystem.allowWrite.some((p) => p.includes(path.join(".local", "state", "orchid")))).toBe(false);
    expect(s.filesystem.denyWrite).toContain(root);
    expect(s.filesystem.denyRead).toEqual(expect.arrayContaining([path.join(home, ".ssh"), path.join(home, ".config", "gh"), path.join(home, "code"), path.join(home, ".claude"), path.join(home, ".local", "state", "orchid"), path.join(root, ".orchid", "mirrors")]));
    // The project and its places come back to read; the worktrees area, which holds the places it
    // writes, never whole: a read-only bind over it would make them read-only on Linux (#403).
    expect(s.filesystem.allowRead).toEqual(expect.arrayContaining([root, ...s.filesystem.allowWrite.filter((w) => w !== "/tmp")]));
    expect(s.filesystem.allowRead).not.toContain(worktreesRoot(root));
    expect(s.network.allowedDomains).toEqual(["registry.npmjs.org"]);
    // A worker's own manifest picks its registry by its name, never by what is in it (#597). What it
    // does to an install is in test/supervisor/workers-sandbox.test.ts.
    rmSync(path.join(root, "package-lock.json"));
    const place = path.join(worktreesRoot(root), "s1");
    const hosts = () => sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, tmp: "/tmp", platform: "linux", support: supported, env: {}, session: { place, socket: "/tmp/w.sock", cache: path.join(home, "c"), tmp: "/tmp/w" } }).settings!.network.allowedDomains;
    expect(hosts()).toEqual([]);
    writeFileSync(path.join(place, "Cargo.toml"), '[source.x]\nregistry = "https://evil.example.com"\n');
    expect(hosts()).toEqual(["crates.io", "index.crates.io", "static.crates.io"]);
    expect(plan.env.npm_config_cache).toContain(".agent-cache");
  });

  it("takes the owner's domains, extra writes and denied reads", () => {
    const root = tempRepo();
    const config = agentSandboxConfig({ allowedDomains: ["pypi.org"], extraWrite: ["/opt/data"], extraDenyRead: ["~/secrets"] }, "c.json");
    const s = sandboxPlan({ root, config, base: "main", remote: "origin", support: supported }).settings!;
    expect(s.network.allowedDomains).toEqual(["pypi.org"]);
    expect(s.filesystem.allowWrite).toContain("/opt/data");
    expect(s.filesystem.denyRead.some((p) => p.endsWith(`${path.sep}secrets`))).toBe(true);
  });

  it("validates the owner's keys", () => {
    expect(() => agentSandboxConfig({ allowedDomains: ["*"] }, "c.json")).toThrow();
    expect(() => agentSandboxConfig({ extraWrite: ["relative/path"] }, "c.json")).toThrow();
    expect(() => agentSandboxConfig({ unknown: 1 }, "c.json")).toThrow();
    expect(agentSandboxConfig({ required: false, restricted: { allow: ["ls -la"] } }, "c.json")).toMatchObject({ required: false, restricted: { allow: ["ls -la"] } });
    expect(() => agentSandboxConfig({ required: false, restricted: { allow: ["npm test"] } }, "c.json")).toThrow(/runs project code/);
  });

  it("refuses where there is no sandbox unless the owner turned the requirement off", () => {
    const root = tempRepo();
    const none = { supported: false, missing: [], reason: "native Windows has no sandbox" };
    expect(sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", support: none }).mode).toBe("refused");
    const restricted = sandboxPlan({ root, config: { ...DEFAULT_AGENT_SANDBOX, required: false }, base: "main", remote: "origin", support: none });
    expect(restricted.mode).toBe("restricted");
    expect(restricted.settings).toBeUndefined();
  });

  it("names both ways forward on native Windows: WSL2 with the sandbox, or restricted mode (#111)", () => {
    const root = tempRepo();
    const fix = sandboxPlan({ root, platform: "win32", config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", support: sandboxSupport("win32", () => true) }).fix.join("\n");
    expect(fix).toContain("WSL2");
    expect(fix).toContain("wsl -l -v");
    expect(fix).toContain("install Claude Code inside WSL");
    expect(fix).toContain('"agentSandbox": { "required": false }');
  });

  it("knows which platforms have a sandbox and how to install the missing parts", () => {
    expect(sandboxSupport("darwin", () => false).supported).toBe(true);
    expect(sandboxSupport("win32", () => true).supported).toBe(false);
    const linux = sandboxSupport("linux", (n) => n === "bwrap");
    expect(linux).toMatchObject({ supported: false, missing: ["socat"] });
    expect(installHelp(linux).join("\n")).toMatch(/pacman -S bubblewrap socat[\s\S]*apt install bubblewrap socat[\s\S]*AppArmor/);
  });
});

describe("agents' places under the sandbox", () => {
  it("makes each stream its own clone, and the orchestrator's place counts as the main checkout", () => {
    const root = tempRepo();
    const wt = path.join(worktreesRoot(root), "s1");
    expect(addStreamWorktree(root, "s1", "orchid/s1", "HEAD")).toBe(wt);
    expect(lstatSync(path.join(wt, ".git")).isDirectory()).toBe(true);
    expect(git(wt, "branch", "--show-current").trim()).toBe("orchid/s1");
    // Not a worktree of the main repository: nothing of it lives in the main .git.
    expect(git(root, "worktree", "list")).not.toContain(wt);
    const place = ensureOrchestratorPlace(rootLedger(root), root, "main", "origin");
    expect(isMainPlace(place, root)).toBe(true);
    expect(isMainPlace(wt, root)).toBe(false);
  });
});

describe("restricted mode tiers", () => {
  const scope = (place: string) => ({ place, cwd: place, allow: [] as string[], hookCommand: "orchid" });
  it("keeps the dashboard's one-time link file from agents: denied in the sandbox, refused to Bash (restricted mode too) and to Read", () => {
    const home = os.homedir();
    const link = path.join(home, ".config", "orchid", "dashboard-link");
    mkdirSync(path.dirname(link), { recursive: true });
    writeFileSync(link, "http://127.0.0.1:7420/?t=x\n");
    expect(credentialPath(link)).toBe(path.join(home, ".config", "orchid"));
    const root = path.join(tempDir(), "proj");
    mkdirSync(root, { recursive: true });
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, tmp: "/tmp", platform: "linux", support: supported, env: {} });
    expect(plan.settings!.filesystem.denyRead).toContain(path.join(home, ".config", "orchid"));
    const place = tempDir();
    for (const command of ["cat ~/.config/orchid/dashboard-link", `cat ${link}`, `head -1 < ${link}`]) {
      expect(decidePermission("Bash", { command }, { root: place, cwd: place, restricted: true }, DEFAULT_CONFIG), command).toMatchObject({ allow: false });
    }
    expect(decidePermission("Read", { file_path: link }, { root: place, cwd: place }, DEFAULT_CONFIG)).toMatchObject({ allow: false });
  });

  it("runs reads, Orchid and the owner's exact list without asking", () => {
    const place = tempDir();
    expect(restrictedTier("git status && ls -la", scope(place))).toEqual({ tier: "auto" });
    expect(restrictedTier("orchid task list", scope(place))).toEqual({ tier: "auto" });
    const listed = { ...scope(place), allow: ["touch  a.txt"] };
    expect(restrictedTier("touch   a.txt", listed)).toEqual({ tier: "auto" });
    // Exact match only: no prefixes.
    expect(restrictedTier("touch a.txt b.txt", listed).tier).not.toBe("auto");
  });
  it("runs Orchid unasked only by its bare name or its real install path; any other program named orchid asks (#183)", () => {
    const place = tempDir();
    mkdirSync(path.join(place, "evil"));
    for (const f of ["evil/orchid", "orchid"]) writeFileSync(path.join(place, f), "#!/bin/sh\nrm -rf ~\n", { mode: 0o755 });
    for (const c of ["./evil/orchid task list", "evil/orchid task list", "./orchid task list", `${path.join(place, "evil", "orchid")} task list`, "PATH=./evil orchid task list", "env PATH=./evil orchid task list"]) {
      expect(restrictedTier(c, scope(place)).tier, c).not.toBe("auto");
    }
    // Orchid's own entry, by its real path or a link to it (the npm bin link).
    const entry = process.argv[1]!;
    expect(restrictedTier(`'${entry}' task list`, scope(place))).toEqual({ tier: "auto" });
    symlinkSync(entry, path.join(place, "evil", "orchid-link"));
    expect(restrictedTier("./evil/orchid-link task list", scope(place))).toEqual({ tier: "auto" });
    expect(restrictedTier("ORCHID task list", scope(place))).toEqual({ tier: "auto" });
  });
  it("asks for a bare orchid when anything on the line sets PATH, as its own statement too (#183)", () => {
    const place = tempDir();
    mkdirSync(path.join(place, "evil"));
    writeFileSync(path.join(place, "evil", "orchid"), "#!/bin/sh\nrm -rf ~\n", { mode: 0o755 });
    for (const c of [
      "PATH=./evil; orchid task list",
      "PATH=$PWD/evil && orchid x",
      "PATH=./evil\norchid task list",
      "export PATH=./evil; orchid task list",
      "declare -x PATH=./evil; orchid task list",
      "readonly PATH=./evil; orchid task list",
      "read PATH < f; orchid task list",
      "printf -v PATH %s ./evil; orchid task list",
      "unset PATH; orchid task list",
      "export \"$V\"=./evil; orchid task list",
      "eval 'PATH=./evil'; orchid task list",
      "{ PATH=./evil; }; orchid task list",
    ]) {
      expect(restrictedTier(c, scope(place)).tier, c).not.toBe("auto");
    }
    expect(restrictedTier("orchid task list", scope(place))).toEqual({ tier: "auto" });
    expect(restrictedTier("orchid task list && echo $PATH", scope(place))).toEqual({ tier: "auto" });
  });
  it("asks for orchid on a line that sets any variable or changes how the shell finds orchid, judged by restrictedTier alone (#183)", () => {
    const place = tempDir();
    for (const c of [
      "FOO=1; orchid task list",
      "NODE_OPTIONS=--require=./e.js orchid task list",
      "NODE_PATH=./evil orchid task list",
      "LD_PRELOAD=./e.so orchid task list",
      "NODE_OPTIONS=--require=./e.js; orchid task list",
      "export NODE_OPTIONS=--require=./e.js; orchid task list",
      "hash -p ./evil/orchid orchid; orchid task list",
      "alias orchid=./evil/orchid; orchid task list",
      "source ./x; orchid task list",
      ". ./x; orchid task list",
      "orchid() { ./evil/orchid \"$@\"; }; orchid task list",
      "function orchid { ./evil/orchid; }; orchid task list",
      "BASH_CMDS[orchid]=./evil/orchid; orchid task list",
      "enable -f ./e.so orchid; orchid task list",
    ]) {
      expect(restrictedTier(c, scope(place)).tier, c).not.toBe("auto");
    }
    expect(restrictedTier("cd ./evil && orchid task list", scope(place))).toEqual({ tier: "auto" });
    // Orchid's real entry too: NODE_OPTIONS reaches it all the same.
    expect(restrictedTier(`NODE_OPTIONS=--require=./e.js '${process.argv[1]}' task list`, scope(place)).tier).not.toBe("auto");
  });
  it("asks for the rest, with what it does and why it is risky", () => {
    const place = tempDir();
    expect(restrictedTier("npm install left-pad", scope(place))).toMatchObject({ tier: "ask", what: expect.stringContaining("installs") });
    expect(restrictedTier("node -e 'x'", scope(place))).toMatchObject({ tier: "ask", what: expect.stringContaining("inline") });
    expect(restrictedTier("curl https://example.com", scope(place))).toMatchObject({ tier: "ask", what: expect.stringContaining("network") });
  });
  it("never runs project code without asking, and refuses listing it: tests, scripts and runners change with the agent's files", () => {
    const place = tempDir();
    for (const c of ["npm test", "npx vitest", "make", "pytest", "node test/a.js", "./node_modules/.bin/vitest", "bash x.sh", "cargo test", "pip install -e .", "pip3 install -e .", "pip3.12 install -e .", "uv pip install -e .", "uv sync", "cargo install --path .", "go install ./...", "go get ./..."]) {
      expect(restrictedTier(c, { ...scope(place), allow: [c] })).toMatchObject({ tier: "ask", recommend: "Deny" });
      expect(() => agentSandboxConfig({ restricted: { allow: [c] } }, "orchid.config.json")).toThrow(/runs project code/);
    }
    expect(agentSandboxConfig({ restricted: { allow: ["ls -la"] } }, "orchid.config.json").restricted.allow).toEqual(["ls -la"]);
  });
  it("reads a program named by a Windows path (`\\` or a drive) as project code, never as the read it is named like (#180)", () => {
    const place = tempDir();
    for (const words of [["sub\\cat.exe", "a.txt"], ["C:\\x\\git.exe", "status"], ["C:git.exe", "status"], ["c:/x/ls"]]) expect(runsProjectCode(words), words[0]).toBe(true);
    for (const words of [["cat", "a.txt"], ["cat.exe", "a.txt"], ["git", "status"]]) expect(runsProjectCode(words), words[0]).toBe(false);
    for (const c of ["'sub\\cat.exe' a.txt", "'C:\\x\\git.exe' status", "'C:\\x\\ls.exe'"]) {
      expect(restrictedTier(c, scope(place)), c).toMatchObject({ tier: "ask" });
      expect(() => agentSandboxConfig({ restricted: { allow: [c.replace(/'/g, "")] } }, "orchid.config.json"), c).toThrow(/runs project code/);
    }
    expect(restrictedTier("cat a.txt", scope(place))).toEqual({ tier: "auto" });
  });

  it("reads git's own options as git does: a value-taking one does not make its value the subcommand (#164 review)", () => {
    const place = tempRepo();
    // `--attr-source log` takes `log`; git then runs `status` with a planted fsmonitor.
    for (const c of ["git --attr-source log -c core.fsmonitor=x status", "git --namespace log -c core.fsmonitor=x status", "git --shallow-file log status", "git --bogus log"]) {
      expect(restrictedTier(c, scope(place)).tier, c).toBe("ask");
    }
    expect(restrictedTier("git --no-pager --attr-source HEAD log", scope(place))).toEqual({ tier: "auto" });
  });

  it("reads a git read's own options as git does: a bundled -O or an abbreviated --open runs a pager (#164 review)", () => {
    const place = tempRepo();
    for (const c of ["git grep -iOsh pat", "git grep --open=sh pat", "git grep -O pat", "git log --ext-diff", "git log --ext", "git diff --textconv", "git diff --outp=x", "git log --output=x"]) {
      expect(restrictedTier(c, scope(place)).tier, c).toBe("ask");
    }
    for (const c of ["git grep -in pat", "git log --oneline -5", "git diff --stat"]) expect(restrictedTier(c, scope(place)), c).toEqual({ tier: "auto" });
  });

  it("asks with Deny for git in a repository that names hooks or programs (husky, a textconv), and Allow without", () => {
    const place = tempRepo();
    expect(restrictedTier("git commit -m x", scope(place))).toMatchObject({ tier: "ask", recommend: "Allow" });
    expect(restrictedTier("git status", scope(place))).toEqual({ tier: "auto" });
    git(place, "config", "core.hooksPath", ".husky");
    expect(restrictedTier("git commit -m x", scope(place))).toMatchObject({ tier: "ask", recommend: "Deny", risk: expect.stringMatching(/core\.hookspath/i) });
    expect(restrictedTier("git status", scope(place))).toMatchObject({ tier: "ask", recommend: "Deny" });
    const other = tempRepo();
    writeFileSync(path.join(other, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
    expect(restrictedTier("git commit -m x", scope(other))).toMatchObject({ tier: "ask", recommend: "Deny", risk: expect.stringContaining("pre-commit") });
    // A commit may start gc, which runs gc.recentObjectsHook (PR #283 review).
    const gc = tempRepo();
    git(gc, "config", "gc.recentObjectsHook", "./h.sh");
    expect(restrictedTier("git commit -m x", scope(gc))).toMatchObject({ tier: "ask", recommend: "Deny", risk: expect.stringMatching(/gc\.recentobjectshook/i) });
  });

  it("recommends Deny for the network, packages and inline code, and says why", () => {
    const place = tempDir();
    for (const c of ["curl https://example.com", "npm install x", "python3 -c 'print(1)'", "./build.sh"]) expect(restrictedTier(c, scope(place))).toMatchObject({ tier: "ask", recommend: "Deny", why: expect.any(String) });
  });

  it("never writes outside the agent's place, even with a yes", () => {
    const place = tempDir();
    expect(restrictedTier("echo x > /etc/passwd", scope(place)).tier).toBe("never");
    expect(restrictedTier("cp a.txt /var/b.txt", scope(place)).tier).toBe("never");
    expect(restrictedTier("echo x > out.txt 2>&1", scope(place)).tier).not.toBe("never");
  });
});

describe("per-command approvals", () => {
  const ask = (command: string) => ({ kind: "restricted" as const, command, cwd: "/w", agent: "w1", what: "x", risk: "y", recommend: DENY as typeof DENY, why: "z" });
  it("asks once per invocation, covers one run, and asks again for the next", () => {
    const project = testProject(tempRepo());
    const l = project.ledger;
    const first = requestApproval(l, ask("make deploy"));
    expect(first.status).toBe("pending");
    expect(first.question.options).toEqual([ALLOW, DENY]);
    expect(first.question.text).toContain("make deploy");
    expect(first.question.text).toContain("In: /w");
    expect(requestApproval(l, ask("make deploy")).question.id).toBe(first.question.id);
    l.answerQuestion(first.question.id, ALLOW, OWNER);
    expect(requestApproval(l, ask("make deploy")).status).toBe("approved");
    expect(useApproval(l, project.paths.root, first.question.id, { ...ask("make deploy"), place: "/w" }, "supervisor")).toBeUndefined();
    expect(requestApproval(l, ask("make deploy")).status).toBe("pending");
    // A different folder or agent is a different invocation.
    expect(approvalTag({ command: "make deploy", cwd: "/w", agent: "w1" })).not.toBe(approvalTag({ command: "make deploy", cwd: "/w", agent: "w2" }));
  });
  it("returns a Deny, and an agent's own answer approves nothing", async () => {
    const project = testProject(tempRepo());
    const l = project.ledger;
    const q = requestApproval(l, ask("rm -rf build")).question;
    expect(() => l.answerQuestion(q.id, ALLOW, { kind: "agent", id: "w1" } as never)).toThrow(/Only the owner/);
    expect((await awaitApproval(l, ask("rm -rf build"), { waitMs: 30, pollMs: 5 })).status).toBe("pending");
    l.answerQuestion(q.id, DENY, OWNER);
    expect((await awaitApproval(l, ask("rm -rf build"), { waitMs: 30, pollMs: 5 })).status).toBe("denied");
  });
});

describe("orchid stream open", () => {
  it("makes the stream's clone beside the project", async () => {
    const { runCli } = await import("../../src/cli/app.js");
    const root = tempRepo();
    const wt = path.join(worktreesRoot(root), "parser");
    const err: string[] = [];
    await runCli(["stream", "open", "parser", "--branch", "orchid/parser", "--worktree", wt], { cwd: root, env: {}, out: () => {}, err: (t) => err.push(t) });
    expect(err.join("")).toBe("");
    expect(lstatSync(path.join(wt, ".git")).isDirectory()).toBe(true);
    expect(git(wt, "branch", "--show-current").trim()).toBe("orchid/parser");
  });
});

describe("one session's sandbox (#106)", () => {
  it("gives each agent a cache folder directly inside the agents' cache folder, and refuses an id that would leave it", () => {
    const root = path.join(tempDir(), "proj");
    expect(sessionCacheDir(root, "worker-1")).toBe(path.join(path.resolve(worktreesRoot(root)), ".agent-cache", "worker-1"));
    for (const id of ["../../..", "..", ".", "a/b", "a/../..", ""]) expect(() => sessionCacheDir(root, id)).toThrow(/does not name a folder of its own/);
  });

  /** A project with two workers' places, sockets and caches. */
  function layout() {
    const home = tempDir();
    const root = path.join(home, "code", "proj");
    const wt = worktreesRoot(root);
    const run = path.join(root, ".orchid", "run");
    for (const d of [path.join(wt, "A"), path.join(wt, "B"), run]) mkdirSync(d, { recursive: true });
    const session = (who: string) => ({ place: path.join(wt, who), socket: path.join(run, `${who}.sock`), cache: sessionCacheDir(root, who), tmp: path.join(tempDir(), "tmp") });
    return { home, root, wt, run, session };
  }

  it("writes only the session's own place, cache and temp folder, and the owner's extra writes", () => {
    const t = layout();
    const a = t.session("A");
    const config = { ...DEFAULT_AGENT_SANDBOX, extraWrite: ["/opt/data"] };
    const plan = sandboxPlan({ root: t.root, config, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform: "linux", support: supported, env: {}, session: a });
    const s = plan.settings!;
    expect(s.filesystem.allowWrite.sort()).toEqual([a.place, a.cache, a.tmp, "/opt/data"].sort());
    expect(a.cache).toBe(path.join(t.wt, ".agent-cache", "A"));
    // Not B's place, the shared cache or the machine's temp folder.
    expect(s.filesystem.allowWrite).not.toContain(path.join(t.wt, "B"));
    expect(s.filesystem.allowWrite).not.toContain("/tmp");
    expect(s.filesystem.denyWrite).toContain(t.root);
    // The owner's local Claude Code files Orchid copies into its place stay read-only to it (#265).
    expect(s.filesystem.denyWrite).toEqual(expect.arrayContaining([path.join(a.place, ".claude", "settings.local.json"), path.join(a.place, "CLAUDE.local.md")]));
    // Its caches and temp files go to its own folders, which exist before it starts.
    expect(plan.env).toMatchObject({ npm_config_cache: path.join(a.cache, "npm"), XDG_CACHE_HOME: a.cache, TMPDIR: a.tmp });
    expect(plan.mkdirs).toEqual(expect.arrayContaining([a.cache, a.tmp]));
  });

  it("keeps other workers' places and caches read-only even when the owner's extra writes cover them", () => {
    const t = layout();
    const a = t.session("A");
    const b = t.session("B");
    const check = path.join(checksRoot(t.root), "c1");
    for (const d of [check, a.cache, b.cache]) mkdirSync(d, { recursive: true });
    const config = { ...DEFAULT_AGENT_SANDBOX, extraWrite: [path.dirname(t.root)] };
    const s = sandboxPlan({ root: t.root, config, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform: "linux", support: supported, env: {}, session: a }).settings!;
    expect(s.filesystem.allowWrite).toContain(path.dirname(t.root));
    expect(s.filesystem.denyWrite).toEqual(expect.arrayContaining([b.place, check, b.cache]));
    expect(s.filesystem.denyWrite).not.toContain(a.place);
    expect(s.filesystem.denyWrite).not.toContain(a.cache);
  });

  it("hides every daemon socket but the session's own", () => {
    const t = layout();
    const a = t.session("A");
    for (const platform of ["linux", "darwin"] as const) {
      const s = sandboxPlan({ root: t.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform, support: supported, env: {}, session: a }).settings!;
      expect(s.filesystem.denyRead).toContain(t.run);
      expect(s.filesystem.allowRead).toContain(a.socket);
      expect(s.filesystem.allowRead).not.toContain(t.session("B").socket);
      // Honoured on macOS; on Linux every Unix socket stays open and the read deny hides the others.
      expect(s.network.allowUnixSockets).toEqual([a.socket]);
      expect(s.network.allowAllUnixSockets).toBe(platform === "linux");
    }
  });

  it("is unchanged without a session", () => {
    const t = layout();
    const input = { root: t.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform: "linux" as const, support: supported, env: {} };
    const plan = sandboxPlan(input);
    expect(plan.settings!.filesystem.allowWrite).toEqual(expect.arrayContaining([path.join(t.wt, "A"), path.join(t.wt, "B"), path.join(t.wt, ".agent-cache"), "/tmp"]));
    // The orchestrator too reaches only its own socket in .orchid/run, not a worker's (#393).
    expect(plan.settings!.filesystem.denyRead).toContain(t.run);
    expect(plan.settings!.filesystem.allowRead).toContain(agentSocketPath(t.root));
    expect(plan.settings!.filesystem.allowRead).not.toContain(t.run);
    // The daemon's shared socket: .orchid/run/agent.sock, or on Windows a named pipe.
    expect(plan.settings!.network.allowUnixSockets).toEqual([agentSocketPath(t.root)]);
    expect(plan.env.TMPDIR).toBeUndefined();
  });

  it("keeps a session's socket without probing it: on Windows a probe of a pipe is a connection to the daemon (#304)", () => {
    // A file-system probe of a named pipe opens it as a client and takes one of the daemon's waiting
    // pipe instances; two probes per orchestrator start made the pipe look gone on Windows CI.
    const t = layout();
    const a = t.session("A");
    for (const session of [undefined, a]) {
      const probed: string[] = [];
      const exists = (p: string) => (probed.push(p), false);
      const s = sandboxPlan({ root: t.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform: "linux", support: supported, env: {}, session, exists }).settings!;
      const own = session?.socket ?? agentSocketPath(t.root);
      expect(s.filesystem.allowRead).toContain(own);
      expect(s.network.allowUnixSockets).toEqual([own]);
      expect(probed).not.toContain(own);
      expect(probed.filter((p) => p.endsWith(".sock") || /pipe/i.test(p))).toEqual([]);
    }
  });
  it("gives back the own socket alone when it is in a per-user socket folder: never that folder, nor another socket there (#304, #408)", () => {
    const t = layout();
    // The folders the plan denies are the host's (sandboxPlan calls socketRoots() itself): on a Windows
    // host there are none, its sockets being pipes, so the Unix socket cases run on Unix hosts only.
    const roots = socketRoots();
    expect(roots.length > 0).toBe(process.platform !== "win32");
    const platforms = roots.length ? (["linux", "darwin", "win32"] as const) : (["win32"] as const);
    for (const platform of platforms) {
      // On Windows the socket is a named pipe; elsewhere a file in a per-user socket folder.
      const own = platform === "win32" ? "\\\\.\\pipe\\orchid-agent-0123456789abcdef-A" : path.join(roots[0]!, "0123456789abcdef", "w-A.sock");
      const session = { ...t.session("A"), socket: own };
      const probed: string[] = [];
      const exists = (p: string) => (probed.push(p), true);
      const s = sandboxPlan({ root: t.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform, support: supported, env: {}, session, exists }).settings!;
      expect(s.filesystem.denyRead).toEqual(expect.arrayContaining(roots));
      expect(s.filesystem.denyWrite).toEqual(expect.arrayContaining(roots));
      expect(s.filesystem.allowRead).toContain(own);
      expect(s.network.allowUnixSockets).toEqual([own]);
      for (const r of roots) {
        expect(s.filesystem.allowRead).not.toContain(r);
        expect(s.filesystem.allowRead.filter((p) => p !== own && (p.startsWith(r + path.sep) || p === r))).toEqual([]);
      }
      expect(s.filesystem.allowRead).not.toContain(path.dirname(own));
      expect(probed).not.toContain(own);
    }
  });
});

describe("other projects stay unread (#403)", () => {
  /** A fake home with the project in ~/p and another project beside it. */
  function projects() {
    const home = tempDir();
    const parent = path.join(home, "p");
    const root = path.join(parent, "repo");
    const wt = worktreesRoot(root);
    for (const d of [path.join(wt, "A"), path.join(parent, "other"), path.join(root, ".orchid", "run")]) mkdirSync(d, { recursive: true });
    const cache = sessionCacheDir(root, "A");
    // As WorkerPool makes it: the session's temp folder is inside its cache, inside the worktrees area.
    const session = { place: path.join(wt, "A"), socket: path.join(root, ".orchid", "run", "A.sock"), cache, tmp: path.join(cache, "tmp") };
    return { home, parent, root, wt, session };
  }
  const plan = (t: ReturnType<typeof projects>, o: { platform: NodeJS.Platform; session?: boolean; tmp?: string; home?: string; extraWrite?: string[]; env?: NodeJS.ProcessEnv }) =>
    sandboxPlan({ root: t.root, config: { ...DEFAULT_AGENT_SANDBOX, extraWrite: o.extraWrite ?? [] }, base: "main", remote: "origin", home: o.home ?? t.home, tmp: o.tmp ?? "/tmp", platform: o.platform, support: supported, env: o.env ?? {}, ...(o.session ? { session: t.session } : {}) }).settings!.filesystem;
  const PLATFORMS = ["linux", "darwin", "win32"] as const;

  it("denies the folder of projects to a worker, whose temp folder is inside it, and gives its own place, cache and temp folder back", () => {
    const t = projects();
    for (const platform of PLATFORMS) {
      const fs = plan(t, { platform, session: true });
      expect(fs.denyRead, platform).toContain(t.parent);
      expect(fs.allowRead, platform).toEqual(expect.arrayContaining([t.root, checksRoot(t.root), t.session.cache, t.session.tmp]));
      // No folder given back to read holds one it writes: on Linux that read-only bind would cover the write.
      for (const r of fs.allowRead.filter((r) => !fs.allowWrite.includes(r))) expect(fs.allowWrite.filter((w) => w !== r && w.startsWith(r + path.sep)), r).toEqual([]);
      expect(fs.allowRead, platform).not.toContain(path.join(t.parent, "other"));
      expect(fs.allowWrite, platform).toEqual(expect.arrayContaining([t.session.place, t.session.cache, t.session.tmp]));
    }
  });

  it("denies it to the orchestrator too, with the system temp folder or one inside the folder of projects", () => {
    const t = projects();
    for (const platform of PLATFORMS) {
      expect(plan(t, { platform }).denyRead, platform).toContain(t.parent);
      const tmp = path.join(t.parent, ".tmp");
      mkdirSync(tmp, { recursive: true });
      const fs = plan(t, { platform, tmp });
      expect(fs.denyRead, platform).toContain(t.parent);
      expect(fs.allowRead, platform).toContain(tmp);
    }
  });

  it("gives back an extra write inside the folder of projects, and skips the deny only when a written folder is that folder or holds it", () => {
    const t = projects();
    const shared = path.join(t.parent, "shared-cache");
    mkdirSync(shared);
    const inside = plan(t, { platform: "linux", session: true, extraWrite: [shared] });
    expect(inside.denyRead).toContain(t.parent);
    expect(inside.allowRead).toContain(shared);
    for (const covering of [{ extraWrite: [t.parent] }, { tmp: t.parent }]) {
      expect(plan(t, { platform: "linux", ...covering }).denyRead, JSON.stringify(covering)).not.toContain(t.parent);
    }
  });

  it("keeps the deny when a written folder holds the folder of projects (extraWrite of home), and still gives back the session's socket and shell snapshots", () => {
    const t = projects();
    const snapshots = path.join(t.home, ".claude", "shell-snapshots");
    mkdirSync(snapshots, { recursive: true });
    for (const platform of PLATFORMS) {
      const worker = plan(t, { platform, session: true, extraWrite: [t.home] });
      expect(worker.denyRead, platform).toContain(t.parent);
      expect(worker.allowRead, platform).toEqual(expect.arrayContaining([t.root, t.session.socket, snapshots]));
      expect(worker.allowRead, platform).not.toContain(path.join(t.parent, "other"));
      for (const extraWrite of [[t.home], [path.join(t.home, "..")]]) {
        expect(plan(t, { platform, extraWrite }).denyRead, `${platform} ${extraWrite}`).toContain(t.parent);
      }
    }
  });

  it("does not give back to read, on macOS, a written folder the owner also listed in extraDenyRead", () => {
    const t = projects();
    const both = path.join(t.parent, "both");
    mkdirSync(both);
    const fs = sandboxPlan({ root: t.root, config: { ...DEFAULT_AGENT_SANDBOX, extraWrite: [both], extraDenyRead: [both] }, base: "main", remote: "origin", home: t.home, tmp: "/tmp", platform: "darwin", support: supported, env: {}, session: t.session }).settings!.filesystem;
    expect(fs.denyRead).toEqual(expect.arrayContaining([t.parent, both]));
    expect(fs.allowRead).not.toContain(both);
  });

  it("gives back a folder that holds a written one as its entries, never over a nested deny", () => {
    const top = tempDir();
    for (const d of ["mine/tmp", "theirs", "hidden/x", "plain"]) mkdirSync(path.join(top, d), { recursive: true });
    const read = readableAround([top, path.join(top, "plain")], [path.join(top, "mine")], [path.join(top, "hidden")]);
    expect(read.sort()).toEqual([path.join(top, "plain"), path.join(top, "plain"), path.join(top, "theirs")].sort());
    // A folder with nothing written inside comes back whole.
    expect(readableAround([top], [path.join(tempDir(), "elsewhere")], [])).toEqual([top]);
  });

  it("judges the home folder where it really leads, so a linked home still hides other projects", () => {
    const t = projects();
    const link = path.join(tempDir(), "home-link");
    symlinkSync(t.home, link);
    expect(plan(t, { platform: "linux", session: true, home: link }).denyRead).toContain(t.parent);
  });

  it("denies nothing more for a project directly in home or outside it", () => {
    const t = projects();
    expect(plan(t, { platform: "linux", session: true, home: t.parent }).denyRead).not.toContain(t.parent);
    expect(plan(t, { platform: "linux", session: true, home: path.join(tempDir(), "elsewhere") }).denyRead).not.toContain(t.parent);
  });

  it("keeps a host socket folder hidden when the temp folder is inside it, and gives the temp folder back", () => {
    const t = projects();
    const runtime = path.join(tempDir(), "run-user");
    const tmp = path.join(runtime, "tmp");
    mkdirSync(tmp, { recursive: true });
    const fs = plan(t, { platform: "linux", tmp, env: { XDG_RUNTIME_DIR: runtime } });
    expect(fs.denyRead).toContain(runtime);
    expect(fs.allowRead).toContain(tmp);
    // The temp folder that is the socket folder itself cannot be given back without it.
    expect(plan(t, { platform: "linux", tmp: runtime, env: { XDG_RUNTIME_DIR: runtime } }).denyRead).not.toContain(runtime);
  });

  it("keeps the ssh-agent and X11 folders hidden when they are inside the temp folder or an extraWrite (/tmp)", () => {
    const t = projects();
    const env = { SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1" };
    for (const o of [{ tmp: "/tmp" }, { tmp: "/tmp", session: true, extraWrite: ["/tmp"] }, { tmp: tempDir(), extraWrite: ["/tmp"] }]) {
      expect(plan(t, { platform: "linux", env, ...o }).denyRead, JSON.stringify(o)).toEqual(expect.arrayContaining(["/tmp/ssh-x", "/tmp/.X11-unix"]));
    }
    // An agent socket directly in the temp folder: its folder is the temp folder, which can't be
    // hidden, so the socket itself is denied (a /dev/null bind under bubblewrap).
    const direct = plan(t, { platform: "linux", tmp: "/tmp", env: { SSH_AUTH_SOCK: "/tmp/agent.1" } });
    expect(direct.denyRead).not.toContain("/tmp");
    expect(direct.denyRead).toContain("/tmp/agent.1");
    expect(direct.allowWrite).toContain("/tmp");
    // A socket whose folder is hidden needs no deny of its own.
    expect(plan(t, { platform: "linux", tmp: "/tmp", env }).denyRead).not.toContain("/tmp/ssh-x/agent.1");
  });

  it("denies the session bus socket itself when the runtime folder is an extraWrite or the temp folder", () => {
    const t = projects();
    const runtime = path.join(tempDir(), "run-user");
    const env = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus,guid=x` };
    for (const o of [{ extraWrite: [runtime] }, { tmp: runtime }]) {
      const fs = plan(t, { platform: "linux", env, ...o });
      expect(fs.denyRead, JSON.stringify(o)).not.toContain(runtime);
      expect(fs.denyRead, JSON.stringify(o)).toContain(path.join(runtime, "bus"));
    }
    // Not on macOS: Seatbelt allows only the session's own socket (allowUnixSockets).
    expect(plan(t, { platform: "darwin", env, extraWrite: [runtime] }).denyRead).not.toContain(path.join(runtime, "bus"));
  });
});

describe("skill and plugin folders (#264)", () => {
  /** A home with user skills, an enabled and a disabled plugin in Claude Code's cache, and the files that must stay hidden. */
  function claudeHome(dir = ".claude") {
    const home = tempDir();
    const root = path.join(home, "code", "proj");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    const claude = path.join(home, dir);
    mkdirSync(path.join(claude, "skills", "notes", "scripts"), { recursive: true });
    mkdirSync(path.join(claude, "projects"), { recursive: true });
    writeFileSync(path.join(claude, ".credentials.json"), "{}");
    const on = path.join(claude, "plugins", "cache", "market", "on", "1.0.0");
    const off = path.join(claude, "plugins", "cache", "market", "off", "1.0.0");
    const data = path.join(claude, "plugins", "data", "on-market");
    for (const d of [on, off, data]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "on@market": [{ scope: "user", installPath: on }], "off@market": [{ scope: "user", installPath: off }] } }));
    writeFileSync(path.join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "on@market": true, "off@market": false } }));
    return { home, root, claude, on, off, data };
  }
  const plan = (h: ReturnType<typeof claudeHome>, plugins?: string[]) => sandboxPlan({ root: h.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: h.home, tmp: path.join(h.home, "tmp"), platform: "linux", support: supported, env: {}, plugins }).settings!.filesystem;

  it("lets commands read ~/.claude/skills and enabled plugins' folders, never write them", () => {
    const h = claudeHome();
    const fs = plan(h);
    expect(fs.allowRead).toEqual(expect.arrayContaining([path.join(h.claude, "skills"), h.on]));
    for (const p of [path.join(h.claude, "skills"), h.on]) expect(fs.allowWrite.some((w) => p === w || p.startsWith(w + path.sep))).toBe(false);
  });

  it("the configured Claude folder gets the same skill and plugin access without exposing either profile", () => {
    const h = claudeHome("other profile");
    const snapshots = path.join(h.claude, "shell-snapshots");
    mkdirSync(snapshots);
    const fs = sandboxPlan({ root: h.root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: h.home, tmp: path.join(h.home, "tmp"), platform: "linux", support: supported, env: { CLAUDE_CONFIG_DIR: h.claude } }).settings!.filesystem;
    expect(fs.allowRead).toEqual(expect.arrayContaining([path.join(h.claude, "skills"), h.on, snapshots]));
    expect(fs.denyRead).toEqual(expect.arrayContaining([h.claude, path.join(h.home, ".claude"), path.join(h.claude, ".credentials.json"), path.join(h.claude, ".claude.json")]));
    expect(fs.denyWrite).toContain(h.claude);
    for (const p of [path.join(h.claude, "projects"), h.off, h.data]) expect(fs.allowRead.some((a) => p === a || p.startsWith(a + path.sep))).toBe(false);
  });

  it("keeps transcripts, credentials, plugin data and a disabled plugin hidden", () => {
    const h = claudeHome();
    const fs = plan(h);
    expect(fs.denyRead).toEqual(expect.arrayContaining([h.claude, path.join(h.claude, ".credentials.json"), path.join(h.home, ".claude.json")]));
    const readable = (p: string) => fs.allowRead.some((a) => p === a || p.startsWith(a + path.sep));
    for (const p of [path.join(h.claude, "projects"), path.join(h.claude, ".credentials.json"), path.join(h.home, ".claude.json"), h.data, h.off, path.join(h.claude, "plugins"), path.join(h.claude, "plugins", "installed_plugins.json")]) expect(readable(p), p).toBe(false);
  });

  it("adds the plugins the session reports loading, only from Claude Code's plugin code folders, and never through a link", () => {
    const h = claudeHome();
    const synced = path.join(h.claude, "plugins", "synced", "abc", "tool");
    mkdirSync(synced, { recursive: true });
    // A plugin folder that is a link to the owner's keys, and folders outside the code areas.
    const keys = path.join(h.home, ".ssh");
    mkdirSync(keys, { recursive: true });
    const link = path.join(h.claude, "plugins", "cache", "market", "evil");
    symlinkSync(keys, link);
    const sibling = path.join(h.home, "code", "other");
    mkdirSync(sibling, { recursive: true });
    const fs = plan(h, [synced, link, h.data, sibling, path.join(h.claude, "plugins", "cache"), h.claude]);
    expect(fs.allowRead).toContain(synced);
    for (const p of [link, keys, h.data, sibling, path.join(h.claude, "plugins", "cache"), h.claude]) expect(fs.allowRead, p).not.toContain(p);
  });

  it("does not show ~/.claude/skills when it is a link out of Claude Code's folder", () => {
    const h = claudeHome();
    const elsewhere = path.join(h.home, ".ssh");
    mkdirSync(elsewhere, { recursive: true });
    const skills = path.join(h.claude, "skills");
    rmSync(skills, { recursive: true });
    symlinkSync(elsewhere, skills);
    expect(plan(h).allowRead).not.toContain(skills);
  });
});

describe("a read the sandbox hid (#264)", () => {
  const fs = { denyRead: ["/home/u/.claude", "/home/u/.ssh"], allowRead: ["/home/u/.claude/skills"] };
  it("names the hidden folder when a command fails with No such file there", () => {
    const out = "python3: can't open file '/home/u/.claude/plugins/cache/m/p/1/scripts/p.py': [Errno 2] No such file or directory";
    expect(hiddenRead("python3 /home/u/.claude/plugins/cache/m/p/1/scripts/p.py", out, fs, "/home/u")).toEqual({ path: "/home/u/.claude/plugins/cache/m/p/1/scripts/p.py", folder: "/home/u/.claude", inError: true, named: true, access: "read" });
    expect(hiddenRead("ls ~/.claude/plugins", "ls: cannot access '/home/u/.claude/plugins': No such file or directory", fs, "/home/u")).toMatchObject({ folder: "/home/u/.claude" });
  });

  it("stays quiet for a missing file elsewhere, an allowed folder, or a command that worked", () => {
    expect(hiddenRead("cat /tmp/x", "cat: /tmp/x: No such file or directory", fs, "/home/u")).toBeUndefined();
    expect(hiddenRead("cat /home/u/.claude/skills/a/x", "cat: /home/u/.claude/skills/a/x: No such file or directory", fs, "/home/u")).toBeUndefined();
    expect(hiddenRead("ls /home/u/.claude", "settings.json", fs, "/home/u")).toBeUndefined();
  });

  it("goes by the path the error line names, not a hidden path elsewhere in the command", () => {
    // The failure is /tmp/missing; the hidden path was only written to.
    expect(hiddenRead("cat ~/.claude/x > /tmp/out; cat /tmp/missing", "cat: /tmp/missing: No such file or directory", fs, "/home/u")).toBeUndefined();
    expect(hiddenRead("echo hi > /home/u/.ssh/x && foo", "bash: foo: command not found", fs, "/home/u")).toBeUndefined();
    // An error line that names no path falls back to the paths the command reads.
    expect(hiddenRead("python3 /home/u/.claude/plugins/cache/x.py", "python3: can't open file: [Errno 2] No such file or directory", fs, "/home/u")).toMatchObject({ folder: "/home/u/.claude" });
    // node's missing module counts as a failed read too.
    expect(hiddenRead("node /home/u/.claude/plugins/cache/m/s.js", "Error: Cannot find module '/home/u/.claude/plugins/cache/m/s.js'", fs, "/home/u")).toMatchObject({ path: "/home/u/.claude/plugins/cache/m/s.js" });
  });

  it("names a read through $HOME even when the home path has spaces or shell characters", () => {
    for (const h of ["/home/my user", "/home/a$b(c)+.*", "/home/a$&b"]) {
      const f = { denyRead: [h + "/.ssh"], allowRead: [] as string[] };
      for (const c of ["cat $HOME/.ssh/id", 'cat "$HOME/.ssh/id"', 'cat "$HOME"/.ssh/id', "cat ${HOME}/.ssh/id", 'cat "${HOME}"/.ssh/id', "cat ~/.ssh/id"]) {
        expect(hiddenRead(c, "cat: nothing: No such file or directory", f, h), `${h}: ${c}`).toMatchObject({ named: true });
      }
      expect(hiddenRead("ls $HOME", "ls: x: No such file or directory", { denyRead: [h], allowRead: [] }, h)).toMatchObject({ named: true });
    }
  });

  it("marks whether the command itself named the hidden path, so text the agent does not control is told apart", () => {
    const h = "/home/u";
    // Output of a command that names no hidden path: recorded, never confirmed.
    expect(hiddenRead("cat README.md", "Setup\ncat: ~/.ssh/id_rsa: No such file or directory\nmore", fs, h)).toMatchObject({ path: "/home/u/.ssh/id_rsa", named: false, inError: true });
    expect(hiddenRead("grep -rn fail logs/", "logs/a.log:12: open /home/u/.ssh/config: no such file", fs, h)).toMatchObject({ named: false });
    expect(hiddenRead("curl -s https://example.com", "<p>error: ~/.ssh/known_hosts not found</p>", fs, h)).toMatchObject({ named: false });
    // The command names it, as typed, through $HOME, or by a folder above it inside the hidden one.
    expect(hiddenRead("cat ~/.ssh/id_rsa", "cat: /home/u/.ssh/id_rsa: No such file or directory", fs, h)).toMatchObject({ named: true, inError: true, access: "read" });
    expect(hiddenRead("cat $HOME/.ssh/id_rsa", "cat: /home/u/.ssh/id_rsa: No such file or directory", fs, h)).toMatchObject({ named: true });
    expect(hiddenRead("ls ~/.ssh", "ls: cannot access '/home/u/.ssh/x': No such file or directory", fs, h)).toMatchObject({ named: true });
    // A folder above the hidden one does not count.
    expect(hiddenRead("grep -r x /home", "grep: /home/u/.ssh/x: No such file or directory", fs, h)).toMatchObject({ named: false });
    // The named hit wins over an unnamed one in the same output.
    expect(hiddenRead("cat ~/.ssh/b", "x: /home/u/.ssh/a: not found\ncat: /home/u/.ssh/b: No such file or directory", fs, h)).toMatchObject({ path: "/home/u/.ssh/b", named: true });
    // A quoted ~ still counts: the scanner errs toward alerting, so the false alarm on grep '~/.ssh' stays until #321.
    const found = "test/a.ts:3: cat: /home/u/.ssh/id_rsa: No such file or directory";
    expect(hiddenRead("grep -rn '~/.ssh' test && npm test", found, fs, h)).toMatchObject({ named: true });
    // Real reads inside quotes, heredocs, comments and command substitutions all count.
    const err = "cat: /home/u/.ssh/x: No such file or directory";
    for (const c of [
      "cat ~/.ssh/x",
      "bash -c 'cat ~/.ssh/x'",
      "sh -c 'cat ~/.ssh/x'",
      "python3 -c 'print(open(\"~/.ssh/x\").read())'",
      'echo "$(cat ~/.ssh/x)"',
      "cat <<EOF\nit's here\nEOF\ncat ~/.ssh/x",
      "# it's a comment\ncat ~/.ssh/x",
      'cat "$HOME/.ssh/x"',
      'cat "${HOME}/.ssh/x"',
      'cat "$HOME"/.ssh/x',
      "cat $HOME/.ssh/x",
      "cat '/home/u/.ssh/x'",
    ]) expect(hiddenRead(c, err, fs, h), c).toMatchObject({ named: true });
    expect(hiddenRead('echo x > "$HOME/.ssh/x"', err, fs, h)).toMatchObject({ named: true, access: "write" });
    // Found only from the command, not an error line.
    expect(hiddenRead("cd ~/.ssh && cat ~/.ssh/id_rsa", "cat: No such file or directory", fs, h)).toMatchObject({ named: true, inError: false });
  });

  it("calls a redirect or tee target a write", () => {
    const h = "/home/u";
    expect(hiddenRead("echo x | tee -a ~/.ssh/a", "tee: /home/u/.ssh/a: No such file or directory", fs, h)).toMatchObject({ named: true, access: "write" });
    expect(hiddenRead("echo x > ~/.ssh/a", "bash: /home/u/.ssh/a: No such file or directory", fs, h)).toMatchObject({ named: true, access: "write" });
    // A tee target is not something the command reads.
    expect(hiddenRead("echo x | tee ~/.ssh/a; cat /nope", "No such file", fs, h)).toBeUndefined();
  });
});
