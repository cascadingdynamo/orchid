import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { CliRunner } from "../../src/forge/cli.js";
import { detectForge, forgeProblem, kindOfHost, makeForge, projectForge } from "../../src/forge/forge.js";
import { GlabCiSource, GlabIssueSource, GlabPullRequests, GlabReleasePublisher } from "../../src/forge/gitlab.js";
import { TeaCiSource, TeaIssueSource, TeaPullRequests, TeaReleasePublisher } from "../../src/forge/gitea.js";
import { GhPullRequests, OPEN_THREADS } from "../../src/forge/pulls.js";
import { latestRuns } from "../../src/github/ci.js";
import { releaseNotes } from "../../src/release/release.js";
import { git, tempRepo } from "../helpers.js";
import { writeFileSync } from "node:fs";
import path from "node:path";

/** Answers each call from a list of [match, reply] rules and records the calls. */
function fakeCli(rules: [RegExp, unknown][]): { run: CliRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: CliRunner = async (bin, args) => {
    calls.push([bin, ...args]);
    const line = args.join(" ");
    for (const [re, reply] of rules) if (re.test(line)) {
      if (reply instanceof Error) throw reply;
      return typeof reply === "string" ? reply : JSON.stringify(reply);
    }
    return "";
  };
  return { run, calls };
}

const has = (call: string[], ...parts: string[]) => parts.every((p) => call.includes(p));

describe("which forge", () => {
  it("tells the kind from the host, or from the setting for self-hosted servers", () => {
    expect(kindOfHost("github.com")).toBe("github");
    expect(kindOfHost("acme.ghe.com")).toBe("github");
    expect(kindOfHost("gitlab.com")).toBe("gitlab");
    expect(kindOfHost("gitlab.acme.dev")).toBe("gitlab");
    expect(kindOfHost("codeberg.org")).toBe("gitea");
    expect(kindOfHost("forgejo.home.lan")).toBe("gitea");
    expect(kindOfHost("git.acme.dev")).toBeUndefined();

    expect(detectForge("git@gitlab.com:group/sub/app.git")).toEqual({ kind: "gitlab", host: "gitlab.com", repo: "group/sub/app" });
    expect(detectForge("https://codeberg.org/me/app.git")).toEqual({ kind: "gitea", host: "codeberg.org", repo: "me/app" });
    expect(detectForge("https://git.acme.dev/me/app.git")).toMatchObject({ error: expect.stringMatching(/can't tell what git.acme.dev runs/) });
    expect(detectForge("https://git.acme.dev/me/app.git", { kind: "gitea" })).toEqual({ kind: "gitea", host: "git.acme.dev", repo: "me/app" });
    // No remote, but a repository in config: GitHub, as before forges existed.
    expect(detectForge(undefined, {}, "acme/app")).toEqual({ kind: "github", host: "github.com", repo: "acme/app" });
    expect(detectForge(undefined)).toMatchObject({ error: expect.stringMatching(/no origin remote/) });
  });

  it("reads the project's remote and config, and accepts GitLab subgroups", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", "https://gitlab.acme.dev/team/sub/app.git");
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ github: { repo: "team/sub/app" } }));
    const config = loadConfig(repo);
    const forge = projectForge(repo, config);
    expect(forge).toMatchObject({ kind: "gitlab", host: "gitlab.acme.dev", repo: "team/sub/app", features: { board: false, subIssues: "links" } });
    expect(forge!.cli.login).toBe("glab auth login --hostname gitlab.acme.dev");
    expect(forge!.compareUrl("v1.0.0", "v1.1.0")).toBe("https://gitlab.acme.dev/team/sub/app/-/compare/v1.0.0...v1.1.0");
    expect(projectForge(repo, {})).toBeUndefined();
    expect(forgeProblem(repo, {})).toMatch(/set github.repo/);
    writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ forge: { kind: "bitbucket" } }));
    expect(() => loadConfig(repo)).toThrow(/forge.kind must be/);
  });

  it("turns off what a host lacks, with notes", () => {
    expect(makeForge("github", "a/b").features).toMatchObject({ board: true, subIssues: "native", prereleases: true });
    expect(makeForge("gitlab", "a/b").features).toMatchObject({ board: false, prereleases: false });
    expect(makeForge("gitea", "a/b").features).toMatchObject({ board: false, subIssues: "comments" });
    expect(makeForge("gitea", "a/b").notes.join(" ")).toMatch(/board is off/);
  });

  it("puts the forge's compare link in release notes", () => {
    const notes = releaseNotes({ body: "x", issues: [], previous: "v1", tag: "v2", skipped: 0, compare: makeForge("gitea", "me/app").compareUrl });
    expect(notes).toContain("https://codeberg.org/me/app/compare/v1...v2");
  });
});

describe("GitLab through glab", () => {
  const issue = { iid: 7, id: 700, title: "Fix it", description: "body", state: "opened", labels: ["orchid"], milestone: { title: "M1" }, web_url: "https://gitlab.com/g/app/-/issues/7" };

  it("maps issues, labels, milestones and merge requests", async () => {
    const { run, calls } = fakeCli([
      [/GET projects\/g%2Fapp\/issues /, [issue]],
      [/POST projects\/g%2Fapp\/issues /, issue],
      [/milestones/, [{ id: 31, title: "M1", state: "active" }, { id: 32, title: "M0", state: "closed" }]],
      [/merge_requests/, [{ iid: 4, web_url: "u", description: null, state: "merged" }]],
    ]);
    const src = new GlabIssueSource("g/app", "gitlab.com", run);
    expect(await src.list("orchid")).toEqual([{ number: 7, id: 700, title: "Fix it", body: "body", state: "open", labels: ["orchid"], milestone: "M1", url: issue.web_url }]);
    expect(has(calls[0]!, "glab", "api", "-X", "GET", "-f", "labels=orchid")).toBe(true);
    expect(calls[0]).not.toContain("--hostname");

    await src.create("Fix it", "body", ["orchid", "lane:a"], 31);
    expect(has(calls.at(-1)!, "-f", "labels=orchid,lane:a", "-F", "milestone_id=31", "description=body")).toBe(true);
    await src.addLabels(7, ["orchid:running"]);
    expect(has(calls.at(-1)!, "PUT", "projects/g%2Fapp/issues/7", "add_labels=orchid:running")).toBe(true);
    await src.update(7, { state: "closed", stateReason: "completed", milestone: null });
    expect(has(calls.at(-1)!, "state_event=close", "milestone_id=0")).toBe(true);
    expect(await src.listMilestones()).toEqual([
      { number: 31, title: "M1", state: "open", description: undefined },
      { number: 32, title: "M0", state: "closed", description: undefined },
    ]);
    await src.addSubIssue(1, 7);
    expect(has(calls.at(-1)!, "POST", "projects/g%2Fapp/issues/1/links", "target_issue_iid=7")).toBe(true);
    expect(await src.findPullRequest("feat/x")).toEqual({ number: 4, url: "u", body: "", state: "closed", merged: true });
  });

  it("talks to a self-hosted server, and reports access with the board off", async () => {
    const { run, calls } = fakeCli([
      [/GET user/, { username: "marc" }],
      [/GET projects\/g%2Fapp( |$)/, { issues_enabled: true, permissions: { project_access: null, group_access: { access_level: 30 } } }],
    ]);
    const a = await new GlabIssueSource("g/app", "gitlab.acme.dev", run).access();
    expect(a).toMatchObject({ login: "marc", canWrite: true, hasIssues: true, projects: false });
    expect(a.problems.join(" ")).toMatch(/board is off/);
    expect(has(calls[0]!, "--hostname", "gitlab.acme.dev")).toBe(true);

    const none = fakeCli([[/user/, new Error("glab: command not found")]]);
    expect((await new GlabIssueSource("g/app", undefined, none.run).access()).problems[0]).toMatch(/glab is not logged in or not installed .* glab auth login/);
  });

  it("reads pipeline statuses as CI, keeping the newest retry", async () => {
    const { run } = fakeCli([
      [/statuses/, [
        { id: 1, name: "test", status: "failed" },
        { id: 2, name: "test", status: "success" },
        { id: 3, name: "lint", status: "failed", allow_failure: true },
        { id: 4, name: "build", status: "running" },
      ]],
    ]);
    // The adapter gives every status with its id; the one reader keeps the latest of each (#446).
    const runs = await latestRuns(new GlabCiSource("g/app", undefined, run), "abc");
    expect(runs).toEqual([
      { id: 2, name: "test", status: "completed", conclusion: "success", url: undefined },
      { id: 3, name: "lint", status: "completed", conclusion: "neutral", url: undefined },
      { id: 4, name: "build", status: "in_progress", conclusion: null, url: undefined },
    ]);
  });

  it("publishes releases, marking a prerelease in its name", async () => {
    const { run, calls } = fakeCli([[/releases/, { _links: { self: "https://gitlab.com/g/app/-/releases/v1.0.0-next.1" } }]]);
    const r = await new GlabReleasePublisher("g/app", undefined, run).create({ tag: "v1.0.0-next.1", name: "v1.0.0-next.1", notes: "n", prerelease: true, target: "abc" });
    expect(r.url).toBe("https://gitlab.com/g/app/-/releases/v1.0.0-next.1");
    expect(has(calls[0]!, "tag_name=v1.0.0-next.1", "ref=abc", "name=v1.0.0-next.1 (prerelease)", "description=n")).toBe(true);
  });
});

describe("pull requests on each forge", () => {
  it("GitHub: finds, opens, updates and merges at a commit, and reads required checks", async () => {
    const raw = { number: 5, html_url: "u", title: "T", body: null, state: "open", merged_at: null, head: { ref: "feat/x", sha: "abc" }, base: { ref: "main" } };
    const { run, calls } = fakeCli([
      [/GET repos\/me\/app\/pulls /, [raw]],
      [/POST repos\/me\/app\/pulls /, raw],
      [/required_status_checks/, { contexts: ["ci"], checks: [{ context: "ci" }, { context: "lint" }] }],
    ]);
    const prs = new GhPullRequests("me/app", run);
    expect(await prs.find("feat/x")).toEqual({ number: 5, url: "u", title: "T", body: "", state: "open", merged: false, head: "feat/x", base: "main", headSha: "abc" });
    expect(has(calls[0]!, "gh", "head=me:feat/x", "state=all")).toBe(true);
    await prs.create({ head: "feat/x", base: "main", title: "T", body: "Closes #1" });
    expect(has(calls.at(-1)!, "POST", "head=feat/x", "base=main", "body=Closes #1")).toBe(true);
    await prs.update(5, { body: "b" });
    expect(has(calls.at(-1)!, "PATCH", "repos/me/app/pulls/5", "body=b")).toBe(true);
    await prs.merge(5, "abc");
    expect(has(calls.at(-1)!, "PUT", "repos/me/app/pulls/5/merge", "sha=abc")).toBe(true);
    expect(await prs.requiredChecks("main")).toEqual(["ci", "lint"]);
    const unprotected = fakeCli([[/protection/, new Error("HTTP 404: Branch not protected")]]);
    expect(await new GhPullRequests("me/app", unprotected.run).requiredChecks("main")).toBeUndefined();
  });

  it("GitLab: merge requests by source branch, merged at a sha; required checks come from config", async () => {
    const mr = { iid: 4, web_url: "u", title: "T", description: "d", state: "merged", source_branch: "feat/x", target_branch: "main", sha: "abc" };
    const { run, calls } = fakeCli([[/merge_requests/, [mr]]]);
    const prs = new GlabPullRequests("g/app", undefined, run);
    expect(await prs.find("feat/x")).toMatchObject({ number: 4, merged: true, state: "closed", head: "feat/x", headSha: "abc" });
    await prs.merge(4, "abc");
    expect(has(calls.at(-1)!, "PUT", "projects/g%2Fapp/merge_requests/4/merge", "sha=abc")).toBe(true);
    expect(await prs.requiredChecks()).toBeUndefined();
  });

  describe("GitLab: a review that is not clean blocks the merge", () => {
    const open = { iid: 4, state: "opened", source_branch: "feat/x", target_branch: "main", sha: "abc" };
    const reviewer = (username: string, state: string) => ({ user: { username }, state, created_at: "2026-12-07T10:00:00Z" });
    const changes = (mr: object, reviewers: object[]) => {
      const { run } = fakeCli([
        [/merge_requests\/4\/reviewers/, reviewers],
        [/merge_requests\/4$/, mr],
      ]);
      return new GlabPullRequests("g/app", undefined, run).changesRequested(4);
    };

    it("names a reviewer who asked for changes while the merge status reports another check first", async () => {
      // detailed_merge_status shows one failing check at a time: CI or approvals can hide requested_changes.
      expect(await changes({ ...open, detailed_merge_status: "ci_still_running" }, [reviewer("ana", "requested_changes"), reviewer("bo", "approved")])).toEqual(["ana"]);
    });

    it("counts open threads the project requires resolved", async () => {
      expect(await changes({ ...open, detailed_merge_status: "not_approved", blocking_discussions_resolved: false }, [])).toEqual([OPEN_THREADS]);
    });

    it("still reads requested_changes from the merge status, and is clean when nothing blocks", async () => {
      expect(await changes({ ...open, detailed_merge_status: "requested_changes" }, [])).toEqual(["a reviewer"]);
      expect(await changes({ ...open, detailed_merge_status: "mergeable", blocking_discussions_resolved: true }, [reviewer("ana", "approved"), reviewer("bo", "unreviewed")])).toEqual([]);
    });
  });

  it("Gitea: pulls by head branch, merged at a commit, and status checks from branch protection", async () => {
    const pr = { number: 8, html_url: "q", title: "T", body: "x", state: "open", merged: false, head: { ref: "feat/x", sha: "abc" }, base: { ref: "main" } };
    const { run, calls } = fakeCli([
      [/pulls\?/, [pr]],
      [/branch_protections/, { enable_status_check: true, status_check_contexts: ["ci/test"] }],
    ]);
    const prs = new TeaPullRequests("me/app", { run });
    expect(await prs.find("feat/x")).toMatchObject({ number: 8, head: "feat/x", headSha: "abc" });
    await prs.merge(8, "abc");
    expect(has(calls.at(-1)!, "POST", "repos/me/app/pulls/8/merge", "Do=merge", "head_commit_id=abc")).toBe(true);
    expect(await prs.requiredChecks("main")).toEqual(["ci/test"]);
    expect(makeForge("gitea", "me/app").pulls()).toBeInstanceOf(TeaPullRequests);
  });

  it("finds a Gitea PR past the first page of recently updated ones", async () => {
    const pull = (n: number, ref: string) => ({ number: n, html_url: `u${n}`, title: "t", body: "", state: "open", merged: false, head: { ref, sha: "s" }, base: { ref: "main" } });
    const { run, calls } = fakeCli([
      [/page=1$/, Array.from({ length: 50 }, (_, i) => pull(100 + i, `other-${i}`))],
      [/page=2$/, [pull(7, "feat/old")]],
    ]);
    const prs = new TeaPullRequests("me/app", { run });
    expect(await prs.find("feat/old")).toMatchObject({ number: 7 });
    expect(await prs.find("feat/none")).toBeUndefined();
    expect(calls).toHaveLength(4);
  });
});

describe("Gitea and Forgejo through tea", () => {
  const issue = { number: 3, id: 30, title: "Fix", body: "b", state: "open", labels: [{ name: "orchid" }], milestone: null, html_url: "https://codeberg.org/me/app/issues/3" };

  it("maps issues, sets labels by id and makes missing ones", async () => {
    const { run, calls } = fakeCli([
      [/GET .*repos\/me\/app\/issues\?/, [issue, { ...issue, number: 4, pull_request: {} }]],
      [/GET .*labels\?/, [{ id: 11, name: "orchid" }]],
      [/POST .*repos\/me\/app\/labels$/, { id: 12 }],
      [/POST .*repos\/me\/app\/issues$/, issue],
      [/pulls/, [{ number: 9, html_url: "p", body: "", state: "open", merged: false, head: { ref: "other" } }, { number: 8, html_url: "q", body: "x", state: "closed", merged: true, head: { ref: "feat/x" } }]],
    ]);
    const src = new TeaIssueSource("me/app", { login: "codeberg", run });
    expect(await src.list("orchid")).toEqual([{ number: 3, id: 30, title: "Fix", body: "b", state: "open", labels: ["orchid"], milestone: null, url: issue.html_url }]);
    expect(calls[0]).toEqual(["tea", "api", "-X", "GET", "--login", "codeberg", "repos/me/app/issues?type=issues&state=all&labels=orchid&limit=50&page=1"]);

    await src.create("Fix", "b", ["orchid", "lane:a"], 5);
    expect(calls.some((c) => has(c, "POST", "-f", "name=lane:a", "repos/me/app/labels"))).toBe(true);
    expect(has(calls.at(-1)!, "-F", "labels=[11,12]", "milestone=5", "title=Fix")).toBe(true);
    await src.removeLabel(3, "orchid");
    expect(has(calls.at(-1)!, "DELETE", "repos/me/app/issues/3/labels/11")).toBe(true);
    await src.addSubIssue(1, 3);
    expect(has(calls.at(-1)!, "POST", "repos/me/app/issues/1/comments", "body=Task: #3")).toBe(true);
    expect(await src.findPullRequest("feat/x")).toEqual({ number: 8, url: "q", body: "x", state: "closed", merged: true });
  });

  it("reads the combined commit status as CI, and publishes prereleases", async () => {
    const { run, calls } = fakeCli([
      [/status/, { statuses: [{ context: "ci/test", status: "success" }, { context: "ci/lint", status: "warning" }, { context: "ci/e2e", status: "pending", target_url: "t" }] }],
      [/releases/, { html_url: "https://codeberg.org/me/app/releases/tag/v2" }],
    ]);
    expect(await new TeaCiSource("me/app", { run }).checkRuns("abc")).toEqual([
      { name: "ci/test", status: "completed", conclusion: "success", url: undefined },
      { name: "ci/lint", status: "completed", conclusion: "neutral", url: undefined },
      { name: "ci/e2e", status: "in_progress", conclusion: null, url: "t" },
    ]);
    const r = await new TeaReleasePublisher("me/app", { run }).create({ tag: "v2", name: "v2", notes: "n", prerelease: true, target: "abc" });
    expect(r.url).toBe("https://codeberg.org/me/app/releases/tag/v2");
    expect(has(calls.at(-1)!, "-F", "prerelease=true", "target_commitish=abc")).toBe(true);
  });
});
