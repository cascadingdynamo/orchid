import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { FakeReleasePublisher } from "../../src/release/publisher.js";
import { releaseConfig } from "../../src/release/config.js";
import { omitter, userOmitList, userReleaseFile } from "../../src/release/omit.js";
import { planRelease, runRelease } from "../../src/release/release.js";
import { realShell } from "../../src/update/update.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/**
 * The changelog and release notes never name another project (owner, 2026-12-07). The names
 * live in a user-level list outside every repository; "Zorblax" is made up for these tests.
 */

const NOW = new Date("2026-12-05T12:00:00Z");

function userDir(content: unknown): NodeJS.ProcessEnv {
  const env = { XDG_CONFIG_HOME: tempDir() };
  mkdirSync(path.dirname(userReleaseFile(env)), { recursive: true });
  writeFileSync(userReleaseFile(env), typeof content === "string" ? content : JSON.stringify(content));
  return env;
}

describe("omitting names from release text", () => {
  const omit = omitter(["zorbl[a]x"]);

  it("replaces a listed name with \"another project\" and keeps the entry", () => {
    expect(omit("Doc checks after Zorblax")).toBe("Doc checks after another project");
    expect(omit("port the Zorblax timeline")).toBe("port another project timeline");
    expect(omit("Zorblax-style undo, like ZORBLAX's")).toBe("another project-style undo, like another project's");
  });

  it("leaves text without a match unchanged, including words that only contain the name", () => {
    expect(omit("Doc checks after the  release")).toBe("Doc checks after the  release");
    expect(omit("zorblaxes and prezorblax")).toBe("zorblaxes and prezorblax");
    expect(omitter([])("Zorblax")).toBe("Zorblax");
  });

  it("matches case-insensitively", () => {
    expect(omit("zOrBlAx support")).toBe("another project support");
  });
});

describe("the user-level list", () => {
  it("lives in release.json in Orchid's user folder, outside the repository", () => {
    const env = userDir({ changelog: { omit: ["zorblax"] } });
    expect(userReleaseFile(env)).toBe(path.join(env.XDG_CONFIG_HOME!, "orchid", "release.json"));
    expect(userOmitList(env)).toEqual(["zorblax"]);
    expect(userOmitList({ XDG_CONFIG_HOME: tempDir() })).toEqual([]);
  });

  it("refuses a bad regular expression, a non-list and broken JSON with a clear message", () => {
    expect(() => userOmitList(userDir({ changelog: { omit: ["zorb(lax"] } }))).toThrow(/release\.json: changelog\.omit: "zorb\(lax" is not a valid regular expression/);
    expect(() => userOmitList(userDir({ changelog: { omit: "zorblax" } }))).toThrow(/changelog\.omit must be a list/);
    expect(() => userOmitList(userDir({ changelog: { omit: ["x*"] } }))).toThrow(/matches empty text/);
    expect(() => userOmitList(userDir("{"))).toThrow(/release\.json is not valid JSON/);
  });
});

describe("every path that renders commit titles", () => {
  function repo() {
    const r = tempRepo();
    writeFileSync(path.join(r, "package.json"), JSON.stringify({ name: "x", version: "0.1.0" }, null, 2) + "\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "chore: add package.json");
    git(r, "commit", "-q", "--allow-empty", "-m", "feat(zorblax): doc checks after Zorblax");
    return r;
  }

  it("changelog and notes", () => {
    const plan = planRelease({ root: repo(), config: releaseConfig({ push: false }), shell: realShell, now: NOW, omit: ["zorblax"], issues: [{ number: 3, title: "Zorblax export" }] });
    expect(plan.changelogSection).toContain("- **another project:** Doc checks after another project (");
    expect(plan.notes).toContain("- **another project:** Doc checks after another project (");
    expect(plan.notes).toContain("- #3 another project export");
    expect(`${plan.changelogSection}${plan.notes}`.toLowerCase()).not.toContain("zorblax");
  });

  it("the published release notes and CHANGELOG.md", async () => {
    const r = repo();
    const publisher = new FakeReleasePublisher();
    const remote = path.join(tempDir(), "remote.git");
    git(tempDir(), "init", "-q", "--bare", "-b", "main", remote);
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "main");
    await runRelease({ root: r, config: releaseConfig({}), shell: realShell, now: NOW, repo: "o/n", publisher, omit: ["zorblax"] });
    expect(publisher.created[0]!.notes).toContain("Doc checks after another project");
    expect(git(r, "show", "HEAD:CHANGELOG.md").toLowerCase()).not.toContain("zorblax");
  });

  it("the `release next` preview, its uncounted commits and its --json", async () => {
    const r = repo();
    git(r, "commit", "-q", "--allow-empty", "-m", "Tidy after Zorblax");
    const env = userDir({ changelog: { omit: ["zorbl[a]x"] } });
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      expect(await runCli(argv, { cwd: r, env, out: (t) => out.push(t), err: (t) => out.push(t), now: () => NOW })).toBe(0);
      return out.join("\n");
    };
    const text = await run("release", "next");
    expect(text).toContain("Tidy after another project");
    expect(text).toContain("Doc checks after another project");
    const json = await run("release", "next", "--json");
    const plan = JSON.parse(json) as { commits: { subject: string; scope?: string }[]; skipped: string[] };
    expect(plan.commits.map((c) => c.subject)).toContain("doc checks after another project");
    expect(plan.commits.map((c) => c.scope)).toContain("another project");
    expect(plan.skipped.join()).toContain("Tidy after another project");
    expect(`${text}${json}`.toLowerCase()).not.toContain("zorblax");
  });
});
