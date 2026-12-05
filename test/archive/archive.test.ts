import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { OWNER } from "../../src/authority/index.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyApproved, deletedByCommand, requestArchive } from "../../src/archive/archive.js";
import { DEFAULT_CONFIG, gateMode, type OrchidConfig } from "../../src/config.js";
import { preToolUse } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { streamSandbox, wrapCommand } from "../../src/sandbox/sandbox.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

function repoWith(files: Record<string, string>) {
  const repo = tempRepo();
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    writeFileSync(path.join(repo, f), t);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: files");
  return repo;
}

describe("archive, never delete", () => {
  it("moves files only once the owner says yes, with a note of why", () => {
    const repo = repoWith({ "docs/old.md": "old\n", "src/a.ts": "export const a = 1;\n" });
    const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const r = requestArchive(p.ledger, repo, { paths: ["docs/old.md"], reason: "the plan it describes is finished", by: "worker" });
    expect(p.ledger.getQuestion(r.question!)!.text).toMatch(/Archive docs\/old.md\? Reason: the plan it describes is finished/);
    expect(applyApproved(p.ledger, repo)).toEqual([]);
    expect(existsSync(path.join(repo, "docs/old.md"))).toBe(true);

    p.ledger.answerQuestion(r.question!, "yes", OWNER);
    const [done] = applyApproved(p.ledger, repo, {}, new Date("2026-12-05T10:00:00Z"));
    expect(done!.archived_to).toBe(".archive/2026-12-05");
    expect(existsSync(path.join(repo, "docs/old.md"))).toBe(false);
    expect(readFileSync(path.join(repo, ".archive/2026-12-05/docs/old.md"), "utf8")).toBe("old\n");
    expect(readFileSync(path.join(repo, ".archive/2026-12-05/ARCHIVED.md"), "utf8")).toMatch(/`docs\/old.md`: the plan it describes is finished \(by worker\)/);

    const no = requestArchive(p.ledger, repo, { paths: ["src/a.ts"], reason: "nothing imports it anymore", by: "worker" });
    p.ledger.answerQuestion(no.question!, "no", OWNER);
    applyApproved(p.ledger, repo);
    expect(existsSync(path.join(repo, "src/a.ts"))).toBe(true);
    p.close();
  });

  it("turns an agent's rm of a tracked file into an archive request, and leaves scratch files alone", () => {
    const repo = repoWith({ "src/a.ts": "export const a = 1;\n" });
    writeFileSync(path.join(repo, "scratch.log"), "x");
    expect(deletedByCommand("rm -f src/a.ts scratch.log && git rm src/a.ts", repo, repo)).toEqual(["src/a.ts"]);
    expect(deletedByCommand("git rm --cached src/a.ts", repo, repo)).toEqual([]);
    // Read as bash reads it: quotes, cd, subshells and sh -c.
    expect(deletedByCommand("cd src && rm 'a.ts'", repo, repo)).toEqual(["src/a.ts"]);
    expect(deletedByCommand("(cd src) && rm a.ts", repo, repo)).toEqual([]);
    expect(deletedByCommand(`sh -c "git -C ${repo} rm src/a.ts"`, "/", repo)).toEqual(["src/a.ts"]);
    expect(gateMode({ ...DEFAULT_CONFIG, enforcement: "warn" }, "delete")).toBe("block");

    const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    const out = preToolUse({ tool_name: "Bash", cwd: repo, tool_input: { command: "rm src/a.ts" } } as never, { project: p, config: DEFAULT_CONFIG, env: { ORCHID_ROLE: "worker" } }).stdout ?? "";
    const spec = JSON.parse(out).hookSpecificOutput;
    expect(spec.permissionDecision).toBe("deny");
    expect(spec.permissionDecisionReason).toMatch(/orchid archive src\/a.ts --reason/);
    p.close();
  });
});

describe("sandboxed streams", () => {
  const sandboxes: OrchidConfig["sandboxes"] = { box: { kind: "docker", image: "node:22", network: "none" }, far: { kind: "ssh", host: "build@lab", path: "/srv/orchid" } };

  it("wraps a command for docker with the worktree mounted at the same path, and for ssh with rsync both ways", () => {
    const where = { cwd: "/w/s1/web", worktree: "/w/s1", repo: "/r" };
    expect(wrapCommand(sandboxes.box!, "npm test", where)).toBe("docker run --rm -i --network 'none' -v '/w/s1:/w/s1' -v '/r:/r' -w '/w/s1/web' 'node:22' sh -c 'npm test'");
    const ssh = wrapCommand(sandboxes.far!, "npm test", where);
    expect(ssh).toMatch(/^rsync -az --exclude '.orchid' '\/w\/s1\/' 'build@lab:\/srv\/orchid\/' && \{ ssh 'build@lab' .*cd .*\/srv\/orchid\/web.*npm test.*; code=\$\?; rsync -az --update .*'build@lab:\/srv\/orchid\/' '\/w\/s1\/'; exit \$code; \}$/);
    expect(ssh).not.toContain("--delete");
  });

  it("runs a sandboxed stream's worker commands in the sandbox through the hook, and orchid's own here", () => {
    const repo = repoWith({ "a.txt": "a\n" });
    const config: OrchidConfig = { ...DEFAULT_CONFIG, sandboxes, sandbox: "box" };
    const p = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    p.ledger.addTask({ id: "T1", title: "x" });
    p.ledger.addStream({ id: "s1", worktree: repo });
    p.ledger.registerAgent({ role: "worker", id: "w1", task_id: "T1", stream_id: "s1", session_id: "ag1", worktree_path: repo });
    expect(streamSandbox(p.ledger, config, "s1")?.name).toBe("box");
    const run = (command: string) => preToolUse({ tool_name: "Bash", agent_id: "ag1", cwd: repo, tool_input: { command, description: "d" } } as never, { project: p, config, env: { ORCHID_ROLE: "worker" } }).stdout ?? "";
    const spec = JSON.parse(run("ls -la")).hookSpecificOutput;
    expect(spec.updatedInput).toEqual({ command: expect.stringMatching(/^docker run --rm -i --network 'none' .* sh -c 'ls -la'$/), description: "d" });
    expect(run("orchid run test -- npm test")).not.toContain("updatedInput");
    p.close();
  });
});
