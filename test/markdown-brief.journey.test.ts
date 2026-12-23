import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { idleState } from "../src/actors/index.js";
import { measureLedger } from "../src/measure/ledger.js";
import type { FakeSession } from "../src/supervisor/fake.js";
import { git } from "./helpers.js";
import { bash, newProject, world, write } from "./local-journey.js";
import { noRealRun, realSandboxMissing } from "./real-sandbox.js";
import { budget } from "./time-budget.js";

/**
 * v0.7.1's evidence: the owner's original Markdown brief (test/direction/owner-request.test.ts) in a
 * project with no Discord and no remote, by an owner who answers only in the terminal, with Orchid
 * stopped. Three decisions meet a worker that is gone by the time it is answered: a delete the work
 * needs, a cleanup they refuse, and a cleanup they never answer. Everything but the model is real.
 */

/** The brief, verbatim, from the test that first recorded it. */
const BRIEF = /^const BRIEF = `([^`]*)`;/m.exec(readFileSync(path.join(import.meta.dirname, "direction", "owner-request.test.ts"), "utf8"))![1]!;
const EXCLUDED = "A GUI, external URL checking, automatic link repair, background services, a plugin system.";

const PLAN = `# link-checker: Markdown link checker CLI

## Scope
A CLI that checks relative links and heading anchors in a folder of Markdown files. Bug class: none.

## Problem
The owner's brief: broken internal links are found by hand.

## Extends
Nothing yet.

## Acceptance criteria
- AC1: broken files and anchors are reported with file, line, destination and reason.
- AC2: links in code blocks and external URLs are ignored.
- AC3: --json prints JSON, and the exit code is 0, 1 or 2.

## Non-goals
${EXCLUDED}

## Assumed reading
Internal links only.

## Easier next time
Nothing.

## Risk
low: new tool.

## Test plan
orchid run test --task link-checker -- npm test

## Files
- package.json
- README.md
- src/
- test/

## Done when
- AC1 has a passing test.
- AC2 has a passing test.
- AC3 has a passing test.
`;

const CHECKER = `#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".md") ? [path.join(dir, e.name)] : []);
/** The lines of a file, those in fenced blocks and the code spans of the others left empty. */
const prose = (file) => { let code = false; return readFileSync(file, "utf8").split(/\\r?\\n/).map((l) => /^\\s*(\`\`\`|~~~)/.test(l) ? ((code = !code), "") : code ? "" : l.replace(/\`[^\`]*\`/g, "")); };
const anchors = (file) => prose(file).flatMap((l) => /^#{1,6}\\s+(.*?)\\s*#*$/.exec(l)?.[1] ?? []).map((h) => h.toLowerCase().replace(/[^\\p{L}\\p{N}\\s_-]/gu, "").replace(/\\s/g, "-"));

export function check(dir) {
  return files(dir).sort().flatMap((file) => prose(file).flatMap((text, i) => [...text.matchAll(/\\[[^\\]]*\\]\\(([^)\\s]+)[^)]*\\)/g)].flatMap(([, link]) => {
    if (/^[a-z][a-z0-9+.-]*:|^\\/\\//i.test(link)) return [];
    const [to, anchor] = link.split("#").map(decodeURIComponent);
    const target = to ? path.resolve(path.dirname(file), to) : file;
    const reason = !existsSync(target) ? "file not found" : anchor && !anchors(target).includes(anchor.toLowerCase()) ? "heading not found" : undefined;
    return reason ? [{ file: path.relative(dir, file), line: i + 1, link, reason }] : [];
  })));
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--")) ?? ".";
  if (!existsSync(dir) || !statSync(dir).isDirectory()) { console.error(\`Not a folder: \${dir}\`); process.exit(2); }
  const broken = check(dir);
  console.log(args.includes("--json") ? JSON.stringify(broken) : broken.map((b) => \`\${b.file}:\${b.line}: \${b.link} (\${b.reason})\`).join("\\n") || "No broken links.");
  process.exit(broken.length ? 1 : 0);
}
`;

const TESTS = `import test from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { check } from "../src/mdlinks.js";

const dir = mkdtempSync(path.join(os.tmpdir(), "md-"));
mkdirSync(path.join(dir, "a b"));
writeFileSync(path.join(dir, "a b", "two.md"), "# Second Page\\n");
writeFileSync(path.join(dir, "one.md"), "# One\\n[ok](a%20b/two.md#second-page) [self](#one)\\n[gone](no.md) [bad](a%20b/two.md#third)\\n\`\`\`\\n[code](no.md)\\n\`\`\`\\n[web](https://example.com/x)\\n");
const cli = (...args) => spawnSync(process.execPath, [path.resolve("src/mdlinks.js"), ...args], { encoding: "utf8" });

test("AC1 broken files and anchors, with where and why", () => assert.deepEqual(check(dir), [
  { file: "one.md", line: 3, link: "no.md", reason: "file not found" },
  { file: "one.md", line: 3, link: "a%20b/two.md#third", reason: "heading not found" },
]));
test("AC2 code blocks and external URLs are ignored", () => assert.ok(!check(dir).some((b) => b.line === 5 || /https/.test(b.link))));
test("AC3 JSON and exit codes", () => {
  assert.equal(JSON.parse(cli(dir, "--json").stdout).length, 2);
  assert.deepEqual([cli(path.join(dir, "a b")).status, cli(dir).status, cli("nowhere").status], [0, 1, 2]);
});
`;

const SELF_CHECK = `## Done when
- AC1 has a passing test. => test/mdlinks.test.js
- AC2 has a passing test. => test/mdlinks.test.js
- AC3 has a passing test. => test/mdlinks.test.js
- AC1: broken files and anchors are reported with file, line, destination and reason. => test/mdlinks.test.js
- AC2: links in code blocks and external URLs are ignored. => test/mdlinks.test.js
- AC3: --json prints JSON, and the exit code is 0, 1 or 2. => test/mdlinks.test.js

## Failure modes
- none credible: reads local files only

## Doc promises
- README.md: runs on a folder, with optional JSON => test/mdlinks.test.js
`;

let w: Awaited<ReturnType<typeof world>> | undefined;
afterEach(async () => {
  await w?.stop();
  w = undefined;
});

describe("the owner's original brief, answered only in a stopped terminal (v0.7.1)", () => {
  it.skipIf(process.platform === "win32")("each decision reaches the work it was for, nothing obsolete waits, and the owner's view and the counts are true", async (ctx) => {
    const missing = realSandboxMissing();
    if (missing) return noRealRun(ctx, missing);
    const { root, cli } = await newProject([BRIEF.split("\n")[0]!, BRIEF, EXCLUDED]);
    w = await world(root, true);

    /** The owner stops Orchid, does what `inTerminal` does there, and starts it again. */
    const restart = async (inTerminal: () => Promise<unknown>) => {
      await w!.stop();
      w = undefined;
      await inTerminal();
      w = await world(root, true);
      return w;
    };
    /** Answer the one open question by the choice the owner reads, as `question list` prints the command. */
    const choose = async (choice: string) => {
      const list = await cli("question", "list");
      const n = new RegExp(`Choice (\\d+): ${choice}`).exec(list)?.[1];
      const command = new RegExp(`orchid (question answer (\\d+) --choice ${n} --of r\\d+)`).exec(list);
      expect(command, list).not.toBeNull();
      await cli(...command![1]!.split(" "));
      return command![2]!;
    };
    /** The questions the owner's list still shows. */
    const waiting = async () => [...(await cli("question", "list")).matchAll(/^#(\d+), /gm)].length;

    // The plan's goal and task, accepted one at a time.
    await bash(w.orch, 'orchid plan propose-goal "First release" --serves-purpose "Find broken links."');
    await bash(w.orch, 'orchid plan propose-task link-checker "Build the Markdown link checker" --goal "First release"');
    await restart(async () => {
      for (let i = 0; i < 2; i++) {
        await choose("Accept");
        await cli("plan", "apply");
      }
    });
    expect(w.orch.options.systemPromptAppend).toContain("Correctly distinguish actual Markdown links");
    await write(w.orch, path.join(root, ".orchid/plans/link-checker.md"), PLAN);
    await bash(w.orch, "orchid task ready link-checker");
    await bash(w.orch, "orchid stream open link-checker --lane feature --task link-checker --branch feat/link-checker --worktree link-checker");

    // 1. A delete the work needs. Its worker is gone by the time the owner answers.
    const first = await w.worker("--kind implementer --task link-checker", "implementer");
    const place = first.options.cwd;
    await write(first, path.join(place, "package.json"), JSON.stringify({ name: "mdlinks", version: "1.0.0", type: "module", bin: { mdlinks: "src/mdlinks.js" }, scripts: { test: "node --test" } }, null, 2));
    await write(first, path.join(place, "src/mdlinks.js"), CHECKER);
    await write(first, path.join(place, "test/mdlinks.test.js"), TESTS);
    await write(first, path.join(place, "README.md"), "# mdlinks\n\nInstall with `npm link`, then run `mdlinks <folder> [--json]`.\n");
    await write(first, path.join(place, "health"), "a report from an earlier try\n");
    const RM = `${Array.from({ length: 60 }, (_, i) => `echo "checked output line ${i} of the earlier report"`).join("\n")}\nrm -rf health`;
    const asked = first.options.canUseTool!("Bash", { command: RM }, {}).catch(() => undefined);
    await expect.poll(() => cli("question", "list"), { timeout: 20_000 }).toContain("rm -rf health");
    let allowed = "";
    await restart(async () => {
      await asked;
      // All of it is there to read before the answer.
      for (const line of RM.split("\n")) expect(await cli("question", "list")).toContain(line);
      allowed = await choose("Allow");
      expect(existsSync(path.join(place, "health"))).toBe(true);
    });
    const builder = await w.worker("--kind implementer --task link-checker", "implementer");
    expect(builder.options.systemPromptAppend).toContain(RM);
    await bash(builder, RM);
    expect(existsSync(path.join(place, "health"))).toBe(false);
    expect(await cli("question", "show", allowed)).toContain("Allowed, and it ran once.");
    await bash(builder, "git add -A && git commit -q -m 'feat: Markdown link checker'");
    await bash(builder, "orchid run test --task link-checker -- npm test");
    await bash(builder, `orchid task selfcheck link-checker --file - <<'EOF'\n${SELF_CHECK}EOF`);
    await bash(builder, "orchid task update link-checker --status verifying");
    const built = git(place, "rev-parse", "HEAD");
    await bash(builder, "orchid task done link-checker --reason 'first code in the project'");
    await bash(builder, `orchid agent update ${builder.options.env.ORCHID_AGENT_ID} --status done --summary built`);
    w.finish(builder, "Built it.");

    // 2. The merge is offered for the reviewed commit only (#710), and the owner runs it.
    const taskReview = async (s: FakeSession) => bash(s, `orchid task review link-checker --verdict clean --summary "reads well"`);
    const reviewer = await w.worker("--kind reviewer --task link-checker", "reviewer");
    expect(await cli("next")).not.toMatch(/orchid stream merge link-checker/);
    await taskReview(reviewer);
    w.finish(reviewer, "Clean.");
    await expect.poll(() => cli("next"), { timeout: 20_000 }).toMatch(/link-checker is finished and waits to be merged/);
    const start = git(root, "rev-parse", "main");
    expect(start).not.toBe(built);
    await restart(() => cli("stream", "merge", "link-checker", "--commit", built));
    expect(git(root, "rev-parse", "main")).toBe(built);

    // 3. The blind review: a cleanup refused, one never answered, and a reviewer replaced.
    const scratch = async (s: FakeSession) => {
      await bash(s, "mkdir scratch && echo tried > scratch/notes.txt");
      const r = await s.options.canUseTool!("Bash", { command: "rm -rf scratch" }, {});
      expect(r.allow).toBe(false);
      return { message: r.allow ? "" : r.message, notes: path.join(s.options.cwd, "scratch/notes.txt") };
    };
    const one = await w.worker("--kind reviewer --review link-checker", "blind-reviewer");
    expect((await scratch(one)).message).toContain("Your review does not wait for this");
    let denied = "";
    await restart(async () => {
      denied = await choose("Deny");
      expect(existsSync(path.join(one.options.cwd, "scratch/notes.txt"))).toBe(true);
    });
    const two = await w.worker("--kind reviewer --review link-checker", "blind-reviewer");
    const refused = await scratch(two);
    expect(refused.message).toContain(`The owner denied this command (question #${denied})`);
    expect(existsSync(refused.notes)).toBe(true);
    // Another cleanup, which nobody answers.
    await bash(two, "mkdir more && echo tried > more/notes.txt");
    expect((await two.options.canUseTool!("Bash", { command: "rm -rf more" }, {})).allow).toBe(false);
    expect(await waiting()).toBe(1);
    // It is listed, and the owner reads that nobody is held by it.
    expect(await cli("status")).not.toContain("waiting for your answer");
    await bash(two, "orchid review done link-checker");
    w.finish(two, "Clean.");
    await expect.poll(waiting, { timeout: 20_000 }).toBe(0);
    expect(existsSync(path.join(two.options.cwd, "more/notes.txt"))).toBe(true);
    expect(await cli("question", "list")).not.toContain("rm -rf");

    // 4. Verified on main, by running what the owner asked for.
    expect(await bash(w.orch, "orchid next")).toMatch(/1 landed task\(s\) wait for a verifier.*: link-checker/);
    const verifier = await w.worker("--kind reviewer --verify link-checker", "verifier");
    expect(await bash(verifier, "git log -1 --format=%H && npm test")).toContain(built);
    const points = (await bash(verifier, "orchid task checklist link-checker")).split("\n").filter((l) => l.startsWith("- [ ]")).map((l) => l.replace("[ ]", "[x]").replace(/<evidence.*/, "npm test passed"));
    expect(points.length).toBeGreaterThan(3);
    await bash(verifier, `orchid task verify link-checker --commit ${built} --file - <<'EOF'\n## Proof\n- npm test => 3 tests passed\n## Checklist\n${points.join("\n")}\nEOF`);
    w.finish(verifier, "It holds.");
    await w.daemon.roadmap();
    expect(idleState(w.ledger)?.by).toBe("roadmap done");

    // The product works, from main.
    mkdirSync(path.join(root, "..", "docs"));
    writeFileSync(path.join(root, "..", "docs", "index.md"), "[gone](missing.md)\n");
    expect(() => execFileSync(process.execPath, [path.join(root, "src/mdlinks.js"), path.join(root, "..", "docs")], { encoding: "utf8" })).toThrow(expect.objectContaining({ status: 1, stdout: expect.stringContaining("index.md:1: missing.md (file not found)") }));

    // What the owner sees at the end, running and stopped.
    expect(await cli("next")).toMatch(/Maintenance|Every task is done/);
    await w.stop();
    w = undefined;
    expect(await waiting()).toBe(0);
    expect(await cli("question", "list")).toMatch(/no open questions|nothing/i);

    // Each decision once: three setup answers, goal, task, Allow, merge, Deny. One review. No crash.
    const m = measureLedger(path.join(root, ".orchid", "orchid.db"));
    expect(m).toMatchObject({ questionsAnswered: 7, interventions: 8, blindReviews: 1, crashes: 0, endings: { workersFailed: 0, unknown: 0 } });
  }, budget(240_000, "runs the owner's brief from init to verified work through the real CLI, daemon, hook and OS sandbox, with four restarts"));
});
