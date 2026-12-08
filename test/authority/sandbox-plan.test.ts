import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentSandboxConfig, ALLOW, credentialPath, approvalTag, awaitApproval, DEFAULT_AGENT_SANDBOX, DENY, installHelp, OWNER, requestApproval, sandboxPlan, sandboxSupport, worktreesRoot } from "../../src/authority/index.js";
import { addStreamWorktree, ensureOrchestratorPlace, isMainPlace } from "../../src/git/admin.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { restrictedTier, runsProjectCode } from "../../src/supervisor/restricted.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { FakeSessionProbe, git, tempDir, tempRepo } from "../helpers.js";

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
    expect(s.filesystem.allowRead).toEqual(expect.arrayContaining([root, worktreesRoot(root)]));
    expect(s.network.allowedDomains).toEqual(["registry.npmjs.org"]);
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
    const place = ensureOrchestratorPlace(root, "main", "origin");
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
    expect(restrictedTier("FOO=1; orchid task list", scope(place))).toEqual({ tier: "auto" });
    expect(restrictedTier("orchid task list && echo $PATH", scope(place))).toEqual({ tier: "auto" });
  });
  it("asks for the rest, with what it does and why it is risky", () => {
    const place = tempDir();
    expect(restrictedTier("npm install left-pad", scope(place))).toMatchObject({ tier: "ask", what: expect.stringContaining("installs") });
    expect(restrictedTier("node -e 'x'", scope(place))).toMatchObject({ tier: "ask", what: expect.stringContaining("inline") });
    expect(restrictedTier("curl https://example.com", scope(place))).toMatchObject({ tier: "ask", what: expect.stringContaining("network") });
  });
  it("never runs project code without asking, and refuses listing it: tests, scripts and runners change with the agent's files", () => {
    const place = tempDir();
    for (const c of ["npm test", "npx vitest", "make", "pytest", "node test/a.js", "./node_modules/.bin/vitest", "bash x.sh", "cargo test"]) {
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

  it("asks with Deny for git in a repository that names hooks or programs (husky, a textconv), and Allow without", () => {
    const place = tempRepo();
    expect(restrictedTier("git commit -m x", scope(place))).toMatchObject({ tier: "ask", recommend: "Allow" });
    expect(restrictedTier("git status", scope(place))).toEqual({ tier: "auto" });
    git(place, "config", "core.hooksPath", ".husky");
    expect(restrictedTier("git commit -m x", scope(place))).toMatchObject({ tier: "ask", recommend: "Deny", risk: expect.stringContaining("core.hooksPath") });
    expect(restrictedTier("git status", scope(place))).toMatchObject({ tier: "ask", recommend: "Deny" });
    const other = tempRepo();
    writeFileSync(path.join(other, ".git", "hooks", "pre-commit"), "#!/bin/sh\n", { mode: 0o755 });
    expect(restrictedTier("git commit -m x", scope(other))).toMatchObject({ tier: "ask", recommend: "Deny", risk: expect.stringContaining("pre-commit") });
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
    const project = new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
    const l = project.ledger;
    const first = requestApproval(l, ask("make deploy"));
    expect(first.status).toBe("pending");
    expect(first.question.options).toEqual([ALLOW, DENY]);
    expect(first.question.text).toContain("make deploy");
    expect(first.question.text).toContain("In: /w");
    expect(requestApproval(l, ask("make deploy")).question.id).toBe(first.question.id);
    l.answerQuestion(first.question.id, ALLOW, OWNER);
    expect(requestApproval(l, ask("make deploy")).status).toBe("approved");
    expect(requestApproval(l, ask("make deploy")).status).toBe("pending");
    // A different folder or agent is a different invocation.
    expect(approvalTag({ command: "make deploy", cwd: "/w", agent: "w1" })).not.toBe(approvalTag({ command: "make deploy", cwd: "/w", agent: "w2" }));
  });
  it("returns a Deny, and an agent's own answer approves nothing", async () => {
    const project = new Project(projectPaths(tempRepo(), {}), new FakeSessionProbe());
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
