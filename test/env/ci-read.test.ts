import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onCI } from "../../src/env/ci.js";
import { onCI as suiteOnCI } from "../time-budget.js";

/**
 * One rule in one path (#317 class 5, #402): whether a run is on CI is decided only by src/env/ci.ts.
 * `orchid run` once read any set `CI` as CI, so a leftover `CI=false` skipped the job queue, the
 * mistake #363 had fixed in the test suite's own copy of the rule.
 */

const root = path.join(import.meta.dirname, "..", "..");
const HELPER = "src/env/ci.ts";
const SELF = "test/env/ci-read.test.ts";

/** Reads of `CI` from an environment object, in any spelling. */
const READS: RegExp[] = [
  /(?:\.|\?\.)CI\b/, // env.CI, process.env.CI, env?.CI
  /\[\s*(["'`])CI\1\s*\]/, // env["CI"], env?.['CI']
  /(["'`])CI\1\s+in\b/, // "CI" in env
  /\{[^{}]*\bCI\b(?!\s*:\s*["'`])[^{}]*\}\s*(?:=(?![=>])|:)/, // const { CI } = env, ({ CI }: Env) =>
];

/** The code lines of `text` that read `CI` from an environment, as `line: text`; comment lines are passed over. */
export function ciReads(text: string): string[] {
  return text.split("\n").flatMap((l, i) => (!/^\s*(\/\/|\*|\/\*)/.test(l) && READS.some((re) => re.test(l)) ? [`${i + 1}: ${l.trim()}`] : []));
}

const sources = [
  "vitest.config.ts",
  ...["src", "test"].flatMap((top) =>
    readdirSync(path.join(root, top), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.posix.join(top, f.split(path.sep).join("/"))),
  ),
];

describe("whether a run is on CI (#402, #317 class 5)", () => {
  it("is read only through src/env/ci.ts onCI", () => {
    const found = sources.filter((f) => f !== HELPER && f !== SELF).flatMap((f) => ciReads(readFileSync(path.join(root, f), "utf8")).map((h) => `${f}:${h}`));
    expect(found).toEqual([]);
  });

  it("catches every spelling of a direct read, and passes over the helper's callers and env literals", () => {
    for (const read of [
      "const skip = Boolean(env.CI);",
      "if (process.env.CI) warn();",
      "const ci = env?.CI;",
      'const ci = env["CI"];',
      "const ci = process.env['CI'];",
      "const ci = env?.[`CI`];",
      'if ("CI" in env) warn();',
      "const { CI } = process.env;",
      "const { HOME, CI: ci } = env;",
      "const f = ({ CI }: NodeJS.ProcessEnv) => CI;",
    ])
      expect(ciReads(read), read).toHaveLength(1);
    for (const fine of [
      "const skip = onCI(env);",
      'await run({ CI: "false", GITHUB_ACTIONS: "true" });',
      'for (const env of [{ CI: "0" }, { CI: "1" }]) check(env);',
      'expect(unwrappedKind("git add -A; CI=1 npm test 2>&1", config)).toBe("test");',
      'writeFileSync(file, "name: CI\\n");',
      "// env.CI is read only by src/env/ci.ts",
    ])
      expect(ciReads(fine), fine).toEqual([]);
  });

  it("would catch the read #402 removed from src/jobs/run.ts", () => {
    const text = readFileSync(path.join(root, "src/jobs/run.ts"), "utf8");
    expect(ciReads(text)).toEqual([]);
    const reverted = text.replace("onCI(env)", "Boolean(env.CI)");
    expect(reverted).not.toBe(text);
    expect(ciReads(reverted)).toHaveLength(1);
  });

  it("is CI when CI is true or 1 in any case, or GitHub Actions runs it; a leftover CI=false or CI=0 is not", () => {
    for (const env of [{ CI: "true" }, { CI: "TRUE" }, { CI: "1" }, { GITHUB_ACTIONS: "true" }, { CI: "false", GITHUB_ACTIONS: "true" }]) expect(onCI(env), JSON.stringify(env)).toBe(true);
    for (const env of [{}, { CI: "false" }, { CI: "0" }, { CI: "" }, { CI: "no" }]) expect(onCI(env), JSON.stringify(env)).toBe(false);
    expect(suiteOnCI).toBe(onCI); // the suite uses the same rule, not a copy
  });
});
