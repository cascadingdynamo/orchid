import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import type { CliRunner } from "../../src/forge/cli.js";
import { GlabPullRequests } from "../../src/forge/gitlab.js";
import { TeaIssueSource } from "../../src/forge/gitea.js";
import { FakePullRequests, GhPullRequests } from "../../src/forge/pulls.js";
import { showIssue, showPull } from "../../src/forge/show.js";
import { FakeIssueSource } from "../../src/github/issues.js";
import { tempRepo } from "../helpers.js";

function fakeCli(reply: (line: string) => unknown): { run: CliRunner; calls: string[] } {
  const calls: string[] = [];
  return { calls, run: async (bin, args) => (calls.push(`${bin} ${args.join(" ")}`), JSON.stringify(reply(args.join(" ")))) };
}

describe("orchid issues show and pr show", () => {
  it("prints an issue's title, state, labels, body and last comments", async () => {
    const gh = new FakeIssueSource();
    gh.add({ number: 17, title: "Workers cannot read issues", body: "Steps: run gh issue view.", labels: ["bug", "orchid"], url: "https://forge.test/17" });
    for (const body of ["first", "second", "third"]) gh.posted.push({ number: 17, body, author: "marc", at: "2026-12-05T10:00:00Z" });
    const text = await showIssue(gh, 17, 2);
    expect(text).toContain("#17 Workers cannot read issues");
    expect(text).toContain("State: open · Labels: bug, orchid");
    expect(text).toContain("Steps: run gh issue view.");
    expect(text).toContain("Last 2 comments:");
    expect(text).toContain("marc, 2026-12-05 10:00:\nthird");
    expect(text).not.toContain("first");
    await expect(showIssue(gh, 99)).rejects.toThrow("No issue #99");
  });

  it("prints a pull request with its branches", async () => {
    const pulls = new FakePullRequests();
    const pr = await pulls.create({ head: "fix/x", base: "main", title: "Fix x", body: "Closes #17" });
    pulls.conversation.set(pr.number, [{ author: "ci-bot", at: "", body: "green" }]);
    const text = await showPull(pulls, pr.number);
    expect(text).toContain(`PR #${pr.number} Fix x`);
    expect(text).toContain("fix/x → main");
    expect(text).toContain("Closes #17");
    expect(text).toContain("ci-bot:\ngreen");
  });

  it("reads comments through each forge's CLI", async () => {
    const gh = fakeCli((l) => (l.includes("/comments") ? [{ user: { login: "a" }, created_at: "t", body: "hi" }] : {}));
    expect(await new GhPullRequests("o/r", gh.run).comments(5, 3)).toEqual([{ author: "a", at: "t", body: "hi" }]);
    expect(gh.calls[0]).toContain("repos/o/r/issues/5/comments");

    const gl = fakeCli(() => [
      { author: { username: "b" }, created_at: "2", body: "new" },
      { author: { username: "gitlab" }, created_at: "1", body: "added label", system: true },
      { author: { username: "c" }, created_at: "0", body: "old" },
    ]);
    expect(await new GlabPullRequests("g/app", undefined, gl.run).comments(5, 5)).toEqual([
      { author: "c", at: "0", body: "old" },
      { author: "b", at: "2", body: "new" },
    ]);
    expect(gl.calls[0]).toContain("merge_requests/5/notes");

    const tea = fakeCli(() => [{ user: { login: "d" }, created_at: "t", body: "x" }]);
    expect(await new TeaIssueSource("o/r", { run: tea.run }).comments(3, 1)).toEqual([{ author: "d", at: "t", body: "x" }]);
    expect(tea.calls[0]).toContain("repos/o/r/issues/3/comments");
  });

  it("is a CLI command anyone may run", async () => {
    const issues = new FakeIssueSource();
    issues.add({ number: 4, title: "Docs", body: "b" });
    const out: string[] = [];
    const code = await runCli(["issues", "show", "#4", "--comments", "0"], { cwd: tempRepo(), env: { ORCHID_ROLE: "worker" }, out: (t) => out.push(t), err: () => {}, issues });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("#4 Docs");
    const pulls = new FakePullRequests();
    await pulls.create({ head: "a", base: "main", title: "T", body: "" });
    const prOut: string[] = [];
    expect(await runCli(["pr", "show", "100"], { cwd: tempRepo(), env: {}, out: (t) => prOut.push(t), err: () => {}, pulls })).toBe(0);
    expect(prOut.join("\n")).toContain("PR #100 T");
  });
});
