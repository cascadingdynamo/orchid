import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { addedLines, boundaryFindings, editedLines, patternFindings, PATTERN_PRESETS, runChecks } from "../../src/checks/checks.js";
import { loadConfig } from "../../src/config.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { git, tempDir, tempRepo, testEnv, runPassed } from "../helpers.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, {
    cwd,
    env: testEnv(env),
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    jobs,
    jobPollMs: 10,
    echoRuns: false,
    stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)),
  });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function write(root: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

const SHARED = [
  "export function total(items: { price: number; qty: number }[]) {",
  "  let sum = 0;",
  "  for (const item of items) {",
  "    const line = item.price * item.qty;",
  "    sum += line;",
  "  }",
  "  const rounded = Math.round(sum * 100) / 100;",
  "  const safe = Number.isFinite(rounded) ? rounded : 0;",
  "  if (safe < 0) throw new Error(\"negative total\");",
  "  console.debug(\"total\", safe);",
  "  return safe;",
  "}",
].join("\n");

/** A repo on main with a tokens file, icons and a cart module, plus a feature branch checked out. */
function repo(checks: Record<string, unknown>, gates: Record<string, string> = {}) {
  const r = tempRepo();
  write(r, "src/look/tokens.css", ":root {\n  --accent: #36f;\n}\n");
  write(r, "src/look/icons.tsx", "export const CloseIcon = () => <svg />;\n");
  write(r, "src/cart/internal/math.ts", SHARED + "\n");
  write(r, "src/cart/index.ts", 'export { total } from "./internal/math";\n');
  write(r, "orchid.config.json", JSON.stringify({ checks, gates }));
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "base");
  git(r, "checkout", "-q", "-b", "feat/x");
  return r;
}

describe("pattern rules", () => {
  it("flag raw colours and inline SVGs in added lines, but not in the tokens or icons files, and honour opt-outs", () => {
    const rules = [PATTERN_PRESETS["raw-colour"]!, { ...PATTERN_PRESETS["inline-svg"]!, optOuts: { "src/app/Logo.tsx: <svg viewBox='0 0 1 1' />": "brand mark, not an icon" } }];
    const lines = (...t: string[]) => t.map((text, i) => ({ line: i + 1, text }));
    expect(patternFindings(rules, "src/app/Card.tsx", lines("<div className='x' />", "<p style={{ color: '#fff' }} />")).map((f) => [f.rule, f.line])).toEqual([["raw-colour", 2]]);
    expect(patternFindings(rules, "src/look/tokens.css", lines("  --bg: #000;"))).toEqual([]);
    expect(patternFindings(rules, "src/app/Card.tsx", lines("<svg width={4}>")).map((f) => f.rule)).toEqual(["inline-svg"]);
    const used = new Set<string>();
    expect(patternFindings(rules, "src/app/Logo.tsx", lines("  <svg viewBox='0 0 1 1' />"), used)).toEqual([]);
    expect(used.size).toBe(1);
    expect(editedLines("MultiEdit", { edits: [{ new_string: "a\nb" }] })).toEqual([{ line: 0, text: "a" }, { line: 0, text: "b" }]);
  });

  it("see every added line after a line holding a lone CR, split there as the edit hook splits it (`\\r+++ x` is no file header; #341)", () => {
    const r = repo({});
    write(r, "a.ts", 'const ok = 1;\r+++ x\nconsole.log("forbidden");\n');
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "add");
    const added = addedLines(r, "main").added.get("a.ts") ?? [];
    expect(added.map((l) => [l.line, l.text])).toEqual([
      [1, "const ok = 1;"],
      [1, "+++ x"],
      [2, 'console.log("forbidden");'],
    ]);
    const rule = { id: "no-console", pattern: "console\\.log", message: "No console.log." };
    expect(patternFindings([rule], "a.ts", added).map((f) => [f.rule, f.line])).toEqual([["no-console", 2]]);
  });

  it("read an added line of a CRLF file without its CR, as the edit hook reads it (#165)", () => {
    const r = repo({});
    write(r, "a.ts", "const ok = 1;\r\ndebugger;\r\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "add");
    const added = addedLines(r, "main").added.get("a.ts") ?? [];
    expect(added.map((l) => [l.line, l.text])).toEqual([
      [1, "const ok = 1;"],
      [2, "debugger;"],
    ]);
    const rule = { id: "no-debugger", pattern: "^debugger;$", message: "No debugger." };
    expect(patternFindings([rule], "a.ts", added).map((f) => [f.rule, f.line])).toEqual([["no-debugger", 2]]);
    expect(patternFindings([rule], "a.ts", editedLines("Write", { content: "const ok = 1;\r\ndebugger;\r\n" })).map((f) => f.rule)).toEqual(["no-debugger"]);
  });

  it("are configured by preset name, and an unknown preset is an error", () => {
    const r = tempRepo();
    write(r, "orchid.config.json", JSON.stringify({ checks: { patterns: ["raw-colour", { id: "no-any", pattern: ": any\\b", message: "No any." }] } }));
    expect(loadConfig(r).checks.patterns.map((p) => p.id)).toEqual(["raw-colour", "no-any"]);
    write(r, "orchid.config.json", JSON.stringify({ checks: { patterns: ["rainbow"] } }));
    expect(() => loadConfig(r)).toThrow(/no preset "rainbow"/);
  });
});

describe("module boundaries", () => {
  it("refuse deep imports into another module, allow its public entry, and flag imports across stream areas", () => {
    const rules = [{ id: "no-deep", from: ["src/**"], to: ["src/cart/internal/**"], message: "Import the cart's public entry." }];
    const streams = [
      { id: "shop", owned: ["src/shop/"] },
      { id: "cart", owned: ["src/cart/"] },
    ];
    const f = boundaryFindings(rules, streams, "src/shop/page.ts", [
      { line: 1, text: 'import { total } from "../cart/internal/math";' },
      { line: 2, text: 'import { total as t } from "../cart";' },
      { line: 3, text: 'import React from "react";' },
    ]);
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["no-deep", 1],
      ["cross-stream", 1],
      ["cross-stream", 2],
    ]);
    expect(f[1]!.message).toMatch(/stream cart's area from stream shop/);
  });
});

describe("orchid check", () => {
  it("finds copied code, a raw colour and a deep import on the branch, warns, and records a check run", async () => {
    const r = repo({ patterns: ["raw-colour"], boundaries: [{ id: "no-deep", from: ["src/**"], to: ["src/cart/internal/**"], allow: [], message: "Use src/cart." }] });
    write(r, "src/shop/page.tsx", `import { total } from "../cart/internal/math";\nexport const Badge = () => <b style={{ color: "#ff0000" }} />;\n`);
    write(r, "src/shop/sum.ts", SHARED.replace("total", "sumUp") + "\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "shop");

    const res = await orchid(r, ["check"]);
    expect(res.code).toBe(0); // warn mode
    expect(res.out).toMatch(/src\/shop\/page.tsx:1 \[boundaries\/no-deep\]/);
    expect(res.out).toMatch(/src\/shop\/page.tsx:2 \[patterns\/raw-colour\]/);
    expect(res.out).toMatch(/src\/shop\/sum.ts:\d+ \[duplicates\/duplicate\] These lines repeat src\/cart\/internal\/math.ts/);
    const l = new Ledger(path.join(r, ".orchid", "orchid.db"));
    expect(l.listEvents({ kind: "gate.would_block" }).length).toBe(3);
    expect(l.listRuns()[0]).toMatchObject({ kind: "check", exit_code: 0 });
    l.close();

    const direct = runChecks(r, loadConfig(r), []);
    expect(direct.files.sort()).toEqual(["src/shop/page.tsx", "src/shop/sum.ts"]);
  });

  it("ignores committed build output (dist/) that mirrors the source", () => {
    const r = repo({ patterns: ["raw-colour"], boundaries: [{ id: "no-deep", from: ["**"], to: ["src/cart/internal/**"], allow: [], message: "Use src/cart." }] });
    write(r, "dist/cart/internal/math.js", SHARED + "\n");
    write(r, "dist/shop/page.js", `import { total } from "../../src/cart/internal/math";\nexport const Badge = () => ({ color: "#ff0000" });\n`);
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "dist");
    expect(runChecks(r, loadConfig(r), []).findings).toEqual([]);
  });

  it("leaves generated files out of the code a copy is compared against, by whole folder name", () => {
    const r = repo({});
    const block = [
      "export function grand(rows: { w: number; h: number }[]) {",
      "  let area = 0;",
      "  for (const row of rows) {",
      "    const cell = row.w * row.h;",
      "    area += cell;",
      "  }",
      "  const whole = Math.ceil(area);",
      "  const kept = Number.isNaN(whole) ? 1 : whole;",
      "  if (kept > 9e9) throw new Error(\"too large\");",
      "  console.info(\"grand\", kept);",
      "  return kept;",
      "}",
    ].join("\n");
    git(r, "checkout", "-q", "main");
    write(r, "src/generated/grand.ts", block + "\n");
    write(r, "src/web/dist/grand.js", block + "\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "generated");
    git(r, "checkout", "-q", "-B", "feat/x");
    write(r, "src/shop/grand.ts", block + "\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "copy");
    expect(runChecks(r, loadConfig(r), []).findings).toEqual([]);

    git(r, "checkout", "-q", "main");
    write(r, "src/regenerated/grand.ts", block + "\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "real source");
    git(r, "checkout", "-q", "-B", "feat/x");
    write(r, "src/shop/grand.ts", block + "\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "copy");
    expect(runChecks(r, loadConfig(r), []).findings).toEqual([expect.objectContaining({ rule: "duplicate", file: "src/shop/grand.ts", message: expect.stringContaining("src/regenerated/grand.ts") })]);
  });

  it("blocks per gate, and reports opt-outs that no longer match", async () => {
    const r = repo(
      {
        patterns: [{ ...PATTERN_PRESETS["raw-colour"], optOuts: { "src/a.tsx: const old = '#000';": "legacy" } }],
        duplicateMinLines: 0,
      },
      { patterns: "block" },
    );
    write(r, "src/a.tsx", "export const c = '#123456';\n");
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "a");
    const res = await orchid(r, ["check"]);
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/Blocked/);
    expect(res.out).toMatch(/Opt-outs that match nothing any more[\s\S]*raw-colour: src\/a.tsx: const old = '#000';/);
  });

  it("is required for done when listed in checks.requiredKinds, and a check run alone is not test evidence", async () => {
    const r = repo({ requiredKinds: ["check"], duplicateMinLines: 0 });
    write(r, "orchid.config.json", JSON.stringify({ enforcement: "block", gates: { selfcheck: "off" }, checks: { requiredKinds: ["check"] } }));
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "block");
    await orchid(r, ["task", "add", "T1", "x", "--status", "verifying"]);
    await orchid(r, ["check", "--task", "T1"]);
    expect((await orchid(r, ["task", "done", "T1"])).err).toMatch(/no passing run/);
    await runPassed(orchid(r, ["run", "test", "--task", "T1", "--", "true"]));
    await orchid(r, ["task", "add", "T2", "y", "--status", "verifying"]);
    await runPassed(orchid(r, ["run", "test", "--task", "T2", "--", "true"]));
    expect((await orchid(r, ["task", "done", "T2"])).err).toMatch(/also needs a passing check run.*orchid check --task T2/);
    expect((await orchid(r, ["task", "done", "T1"])).out).toBe("T1: built");
  });

  it("records a check under the stream it checked, never the caller's task, and a check against another base under no task (#317)", async () => {
    const r = repo({ requiredKinds: ["check"], duplicateMinLines: 0 });
    write(r, "orchid.config.json", JSON.stringify({ checks: { requiredKinds: ["check"] } }));
    git(r, "add", ".");
    git(r, "commit", "-q", "-m", "config");
    await orchid(r, ["stream", "open", "s1", "--branch", "feat/x"]);
    await orchid(r, ["stream", "open", "s2"]);
    await orchid(r, ["task", "add", "T1", "x", "--status", "running", "--stream", "s1"]);
    await orchid(r, ["task", "add", "T2", "y", "--status", "running", "--stream", "s2"]);
    const agent = { ORCHID_ROLE: "worker", ORCHID_TASK_ID: "T1" };
    // --stream names another stream: the run is that stream's, for its task at hand, not T1.
    await orchid(r, ["check", "--stream", "s2"], agent);
    // --base HEAD compares with nothing, so it passes; it must not count for T1.
    await orchid(r, ["check", "--base", "HEAD"], agent);
    // Naming another task is refused; naming a task outside the stream checked is too.
    expect((await orchid(r, ["check", "--task", "T2"], agent)).err).toMatch(/you work on T1/);
    expect((await orchid(r, ["check", "--task", "T1", "--stream", "s2"], agent)).err).toMatch(/T1 is not in stream s2/);
    const l = new Ledger(path.join(r, ".orchid", "orchid.db"));
    const runs = l.listRuns({ limit: 10 }).filter((x) => x.kind === "check");
    expect(runs.map((x) => ({ task: x.task_id, stream: x.stream_id, command: x.command }))).toEqual([
      { task: "T2", stream: "s2", command: "orchid check" },
      { task: null, stream: "s1", command: "orchid check --base HEAD" },
    ]);
    l.close();
  });

  it("warns an agent about a raw colour as it writes it, through the hook", async () => {
    const r = repo({ patterns: ["raw-colour"] });
    const res = await orchid(r, ["hook", "pre-tool-use"], {}, {
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: path.join(r, "src/app/Card.tsx"), old_string: "x", new_string: "color: '#abcdef'" },
    });
    expect(JSON.parse(res.out).hookSpecificOutput.additionalContext).toMatch(/raw-colour: Colours come from the design tokens/);
  });
});
