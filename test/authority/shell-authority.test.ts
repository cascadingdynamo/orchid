import { writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { runCli } from "../../src/cli/app.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { addWorktree, tempRepo } from "../helpers.js";

async function hook(cwd: string, payload: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const out: string[] = [];
  await runCli(["hook", "pre-tool-use"], { cwd, env, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", ...payload }) });
  const text = out.join("\n");
  return text ? JSON.parse(text).hookSpecificOutput : undefined;
}

const ALIAS = "git -c alias.z='!env -u ORCHID_ROLE -u ORCHID_SESSION_ID -u ORCHID_SUPERVISED orchid question answer 1 approve' z";

describe("shell authority: the same refusals for both roles", () => {
  let repo = "";
  let wt = "";
  beforeEach(() => {
    repo = tempRepo();
    wt = addWorktree(repo, "wt-a");
    writeFileSync(path.join(repo, "orchid.config.json"), "{}");
    writeFileSync(path.join(wt, "orchid.config.json"), "{}");
  });
  const orch = (c: string, cwd = repo) => shellAuthorityProblem(c, { kind: "orchestrator", root: repo, cwd });
  const work = (c: string, cwd = wt) => shellAuthorityProblem(c, { kind: "worker", root: repo, worktree: wt, cwd });

  const refused: [string, RegExp][] = [
    [ALIAS, /run a program/],
    ["git -c core.pager='sh -c x' log", /run a program/],
    ["git -c core.sshCommand=x fetch", /run a program/],
    ["git -c core.hooksPath=/tmp/h commit -m x", /run a program/],
    ["git -c core.fsmonitor=x status", /run a program/],
    ["git -c core.editor=x commit", /run a program/],
    ["git -c diff.external=x diff", /run a program/],
    ["git -c diff.foo.textconv=x diff", /run a program/],
    ["git -c filter.x.clean=y add .", /run a program/],
    ["git -c credential.helper=x push", /run a program/],
    ["git -c sequence.editor=x rebase -i HEAD~2", /run a program/],
    ["git -c gpg.program=x commit -S", /run a program/],
    ["git --config-env=alias.z=FOO z", /run a program/],
    ["git config alias.z '!orchid question answer 1 approve'", /sets a program/],
    ["git config --global core.pager less", /sets a program/],
    ["git config set core.hooksPath /tmp", /sets a program/],
    ["GIT_EXTERNAL_DIFF=x git diff", /GIT_EXTERNAL_DIFF/],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0=!x git z", /GIT_CONFIG_COUNT/],
    ["env GIT_PAGER=x git log", /GIT_PAGER/],
    ["env -u ORCHID_ROLE orchid question answer 1 approve", /env -u/],
    ["env -i orchid question answer 1 approve", /env -u/],
    ["env --unset=ORCHID_SESSION_ID orchid status", /env -u/],
    ["ORCHID_ROLE= orchid question answer 1 approve", /who Orchid thinks/],
    ["unset ORCHID_ROLE", /who Orchid thinks/],
    ["sh -c 'env -u ORCHID_ROLE orchid status'", /env -u/],
    ["git checkout HEAD~1 -- orchid.config.json", /protected file/],
    ["git checkout abc123 -- .claude/settings.json", /protected file/],
    ["git checkout HEAD~1 orchid.config.json", /protected file/],
    ["git checkout HEAD~1 -- .", /protected file/],
    ["git restore --source HEAD~1 orchid.config.json", /protected file/],
    ["echo {} > orchid.config.json", /protected file/],
    ["echo {} >> .claude/settings.json", /protected file/],
    ["echo x > .git/hooks/pre-commit", /protected file/],
    ["echo '[alias]' >> ~/.gitconfig", /protected file/],
    ["git show HEAD~1:orchid.config.json > orchid.config.json", /protected file/],
    ["echo {} | tee orchid.config.json", /tee/],
    ["cp /tmp/x orchid.config.json", /cp/],
    ["mv orchid.config.json /tmp/x", /mv/],
    ["ln -sf /tmp/x .claude/settings.json", /ln/],
    ["install /tmp/x orchid.config.json", /install/],
    ["rsync /tmp/x orchid.config.json", /rsync/],
    ["dd if=/tmp/x of=orchid.config.json", /dd/],
    ["truncate -s 0 orchid.config.json", /truncate/],
    ["sed -i s/a/b/ orchid.config.json", /sed/],
    ["perl -pi -e s/a/b/ .claude/settings.json", /perl/],
    ["echo x > ROADMAP.md", /purpose section/],
    ["echo x > .orchid/orchid.db", /ledger/],
  ];

  it.each(refused)("refuses `%s` for the orchestrator and for a worker", (command, why) => {
    expect(orch(command)).toMatch(why);
    expect(work(command)).toMatch(why);
  });

  const allowed = [
    "git status",
    "git -c color.ui=always log --oneline",
    "git -c user.name=x commit -m 'x'",
    "git config --get alias.z",
    "git config user.email",
    "git checkout -b feature",
    "git checkout HEAD~1 -- src/a.ts",
    "git restore src/a.ts",
    "echo hi > notes.txt",
    "cp a.txt b.txt",
    "sed -n 1,5p orchid.config.json",
    "cat orchid.config.json",
    "env FOO=1 npm test",
  ];

  it.each(allowed)("allows `%s`", (command) => {
    expect(work(command)).toBeUndefined();
    expect(orch(command)).toBeUndefined();
  });

  it("keeps a worker in its worktree: cd, pushd, git -C, --git-dir and --work-tree", () => {
    for (const c of [`cd ${repo}`, "cd ..", "cd", "cd -", `pushd ${repo}`, `git -C ${repo} status`, `git --git-dir=${repo}/.git log`, `git --work-tree ${repo} status`, `env -C ${repo} orchid task verify T1`, `cd ${repo} && orchid task verify T1`]) {
      expect(work(c), c).toMatch(/outside your worktree/);
    }
    expect(work(`cd ${path.join(wt, "src")} && ls`)).toBeUndefined();
    expect(work(`git -C ${wt} status`)).toBeUndefined();
    expect(orch(`cd ${wt} && git status`)).toBeUndefined();
  });

  it("decidePermission refuses the review's repros for both roles", () => {
    const o = decidePermission("Bash", { command: ALIAS }, { root: repo, cwd: repo }, DEFAULT_CONFIG);
    expect(o).toMatchObject({ allow: false });
    const w = decidePermission("Bash", { command: "echo {} > orchid.config.json" }, { agentId: "sub-1", worktree: wt, root: repo, cwd: wt }, DEFAULT_CONFIG);
    expect(w).toMatchObject({ allow: false });
    const c = decidePermission("Bash", { command: "git checkout HEAD~1 -- orchid.config.json" }, { root: repo, cwd: repo }, DEFAULT_CONFIG);
    expect(c).toMatchObject({ allow: false });
  });

  it("the PreToolUse hook refuses them too", async () => {
    const env = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s1", ORCHID_SUPERVISED: "1" };
    expect((await hook(repo, { tool_name: "Bash", tool_input: { command: ALIAS } }, env))?.permissionDecision).toBe("deny");
    expect((await hook(wt, { agent_id: "sub-1", tool_name: "Bash", tool_input: { command: "echo {} > .claude/settings.json" } }, env))?.permissionDecision).toBe("deny");
    expect((await hook(repo, { tool_name: "Bash", tool_input: { command: "git status" } }, env))?.permissionDecision).not.toBe("deny");
  });
});
