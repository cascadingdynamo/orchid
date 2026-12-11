import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#544 slice 2, design §2.5): nothing in src writes to the console except through the
 * output sink (src/output). A direct console.* or process.stdout/stderr write bypasses the routing
 * that keeps the owner's terminal to owner lines, and would corrupt a full-screen window. A new
 * writer fails here; the few that own their own output are listed, each with its reason. The CLI's
 * process writer (src/cli/main.ts) writes through the streams it is handed, never these calls.
 */
const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const code = (file: string) =>
  readFileSync(path.join(SRC, file), "utf8")
    .split("\n")
    .map((l, i) => ({ n: i + 1, l }))
    .filter(({ l }) => !/^\s*(\/\/|\*|\/\*)/.test(l));

export const CONSOLE_WRITE = /\bconsole\s*\.\s*(log|error|warn|info|debug|trace|dir|table)\s*\(|\bprocess\s*\.\s*(stdout|stderr)\s*\.\s*write\s*\(/;

/** Who may write to the console directly, and why. */
const ALLOWED: Record<string, string> = {
  "output/": "the sinks themselves, and report's stderr fallback before a sink is installed",
  "cli/setup.ts": "the setup wizard: a one-shot command that owns its terminal while it asks",
  "discord/run.ts": "the hello-bot script (`npm run bot`): its own process, no daemon or sink",
  "tui/adapters/": "the window's renderer, the only module that draws the screen (a later slice)",
};
const allowed = (file: string) => Object.keys(ALLOWED).some((a) => (a.endsWith("/") ? file.startsWith(a) : file === a));

describe("nothing writes to the console except through the sink (#544 slice 2)", () => {
  it("knows a console write when it sees one", () => {
    for (const w of ["console.log(x)", "console.error(`a`, err)", "console.warn('x')", "process.stdout.write(d)", "process.stderr.write(`${t}\\n`)", "console . info (x)"]) expect(CONSOLE_WRITE.test(w), w).toBe(true);
    for (const w of ["report(\"diagnostic\", x)", "say.activity(x)", "deps.out(x)", "stream.write(x)", "consoleOutput(x)"]) expect(CONSOLE_WRITE.test(w), w).toBe(false);
  });

  it("finds no direct console write in src outside the listed writers", () => {
    const found = files(SRC)
      .map(rel)
      .filter((f) => !allowed(f))
      .flatMap((f) => code(f).filter(({ l }) => CONSOLE_WRITE.test(l)).map(({ n, l }) => `${f}:${n}: ${l.trim()}`));
    expect(found, "write through report() (src/output/report.ts) or the daemon's say instead").toEqual([]);
  });

  it("lists only writers that still write", () => {
    const stale = Object.keys(ALLOWED).filter((a) => !a.startsWith("tui/") && !files(SRC).map(rel).some((f) => (a.endsWith("/") ? f.startsWith(a) : f === a) && code(f).some(({ l }) => CONSOLE_WRITE.test(l))));
    expect(stale).toEqual([]);
  });

  it("leaves no untyped line in the daemon: every line it says is an event of a kind", () => {
    const untyped = code("daemon.ts").filter(({ l }) => /(^|[^.\w])(log|tell|out|ownerLine)\(/.test(l));
    expect(untyped.map(({ n, l }) => `daemon.ts:${n}: ${l.trim()}`)).toEqual([]);
  });
});
