import { execFile } from "node:child_process";
import { availableParallelism } from "node:os";
import { budget } from "./time-budget.js";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * Every module must load on its own (bug #109). A circular import where one module computes a
 * value from another at load time (config.ts calling docsConfig() while docs.ts was still
 * loading) crashes or not depending on which module a process imports first. The CLI worked
 * only because of its import order; importing orchestrator/prompt.js first crashed.
 *
 * Child processes import each src module with tsx's tsImport, which gives every call its own fresh
 * module graph, so each module is the first one loaded, as in a new process. The modules are split
 * across a few children that run at once: one child doing all of them took 47 s on an idle Deck and
 * over 90 s under the full suite, and the cost grows with every module added (#421).
 * Never one: on a 3-core Mac runner one child took 86-120 s of the 120 s; here two take a third of the time of one.
 * Entry points (files with no exports, such as cli/main.ts) are skipped: they run on import.
 */

const SRC = path.resolve("src");

function modules(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...modules(p));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") && /^export /m.test(readFileSync(p, "utf8"))) out.push(p);
  }
  return out.sort();
}

const LOADER = `
import { tsImport } from "tsx/esm/api";
import { pathToFileURL } from "node:url";
const failed = [];
for (const file of JSON.parse(process.env.LOAD_MODULES)) {
  try {
    await tsImport(pathToFileURL(file).href, pathToFileURL(process.cwd() + "/").href);
  } catch (e) {
    failed.push({ file, error: String(e?.stack ?? e).split("\\n").slice(0, 3).join(" | ") });
  }
}
console.log(JSON.stringify(failed));
process.exit(0);
`;

describe("module load order", () => {
  it("loads every src module on its own, first in a fresh module graph", async () => {
    const files = modules(SRC);
    expect(files.length).toBeGreaterThan(100);
    const children = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)));
    const parts = Array.from({ length: children }, (_, i) => files.filter((_, j) => j % children === i));
    const results = await Promise.all(
      parts.map((part) =>
        promisify(execFile)(process.execPath, ["--input-type=module", "-e", LOADER], {
          cwd: path.resolve("."),
          env: { ...process.env, LOAD_MODULES: JSON.stringify(part) },
          maxBuffer: 16 * 1024 * 1024,
        }),
      ),
    );
    const failed = results.flatMap(({ stdout }) => JSON.parse(stdout.trim().split("\n").at(-1)!) as { file: string; error: string }[]);
    // Every module was imported by exactly one child.
    expect(parts.flat().sort()).toEqual(files);
    expect(failed.map((f) => `${path.relative(SRC, f.file)}: ${f.error}`)).toEqual([]);
  }, budget(120_000, "imports every src module in a fresh module graph, one after another"));
});
