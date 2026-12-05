import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { buildOrchestratorPrompt } from "../../src/orchestrator/prompt.js";
import { FakeSessionProbe, git, tempRepo } from "../helpers.js";

function prompt(repo: string): string {
  return buildOrchestratorPrompt(new Project(projectPaths(repo, {}), new FakeSessionProbe()), loadConfig(repo));
}

describe("the orchestrator prompt teaches how streams land", () => {
  it("AC1: where PRs are required, streams land through stream pr and stream merge", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", "https://github.com/me/app.git");
    mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "name: CI\n");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
    const text = prompt(repo);
    expect(text).toContain("stream pr <s>` pushes the branch and opens its PR");
    expect(text).toContain("Orchid merges a finished stream's PR itself once CI is green and the review is clean");
    expect(text).toContain("Don't ask the owner to merge");
    expect(text).toContain("only records a PR already merged");
    expect(text).toContain("Never merge or push to main yourself");
  });

  it("says issues close once the work is on main, not when tasks are done", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
    const text = prompt(repo);
    expect(text).toContain("closes each issue once its task's work is on main (its PR merged), not when the task is done");
    expect(text).not.toContain("closes issues when their tasks are done");
  });

  it("AC1: without a remote and CI, a stream is marked merged directly", () => {
    const text = prompt(tempRepo());
    expect(text).toContain("stream update <s> --status merged`.");
    expect(text).not.toContain("stream merge <s>");
  });
});

describe("the orchestrator prompt keeps one record per decision", () => {
  it("says to amend an open ADR rather than file another, with GitHub and without", () => {
    const plain = prompt(tempRepo());
    expect(plain).toContain("One decision record per decision.");
    expect(plain).toContain('adr amend <n> --text "..."');
    expect(plain).toContain("--supersedes <n>");
    const repo = tempRepo();
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "me/app" } }));
    expect(prompt(repo)).toContain("later changes are `orchid adr amend <n> --text \"...\"` on that issue, not new ADRs.");
  });
});
