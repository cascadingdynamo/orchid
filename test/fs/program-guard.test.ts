import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#237; part of #317, class 2): every program Orchid starts is named by an absolute path,
 * never a bare name that Node looks up (on Windows in the working folder first, often an agent's
 * place). The forms that give one:
 * - programPath(...) or tryProgramPath(...) (src/fs/program.ts), and gitProgram() (daemon-git's git);
 * - windowsProgram(...) for Windows' own tools, posixShell() for the shell;
 * - process.execPath (node itself), and a literal absolute path.
 * Any other first argument is a variable listed below with why it holds an absolute path. A string
 * literal that is not absolute fails: it is the mistake this guards against.
 */
const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

const ABSOLUTE = /^(programPath\(|tryProgramPath\(|gitProgram\(\)|windowsProgram\(|posixShell\(\)|process\.execPath\b|["'`](\/|[A-Za-z]:\\\\))/;

/** `<file>` -> first arguments that are variables, each holding an absolute path, with why. */
const VARIABLES: Record<string, Record<string, string>> = {
  "git/process.ts": { program: "started(): gitProgram(), or the place jail's program (tryProgramPath(\"bwrap\") or /usr/bin/sandbox-exec), git's absolute path after it" },
  "authority/place-jail.ts": { "words[0]!": "the jail's program: tryProgramPath(\"bwrap\") or /usr/bin/sandbox-exec (placeJail)" },
  "dashboard-link.ts": { program: "tryProgramPath of the OS's opener; nothing starts when it is not found" },
  "supervisor/auth.ts": { program: "programPath(claudePath), resolved just above" },
  "update/update.ts": { program: "programPath(cmd), resolved just above; git goes to spawnGit" },
  "setup/private-file.ts": { cmd: "runFile's callers pass windowsProgram(...) only" },
  "ledger/artifact-scan.ts": { file: "Orchid's own scan script, by its path beside this module, forked with node" },
  "measure/grade.ts": { 'cmd === "node" ? process.execPath : programPath(cmd!)': "node itself, else programPath" },
};

/** Names a file gives a child_process function it wraps (a promisified one). */
const WRAPPERS: Record<string, string[]> = { "forge/cli.ts": ["exec"] };

/** Every call of a child_process function in `text`, with its first argument as written. */
export function programCalls(text: string, wrappers: string[] = []): { fn: string; first: string }[] {
  const named = /import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["'];?|const\s*\{([^}]*)\}\s*=\s*await\s+import\(\s*["'](?:node:)?child_process["']\s*\);?/g;
  const fns = new Set(wrappers);
  for (const m of text.matchAll(named)) for (const b of (m[1] ?? m[2])!.split(",").map((x) => x.trim())) if (b && !b.startsWith("type ") && b !== "promisify") fns.add(b);
  const body = text
    .replace(named, "")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
  const out: { fn: string; first: string }[] = [];
  for (const fn of fns) {
    for (const m of body.matchAll(new RegExp(`(?<![\\w.])${fn}\\(\\s*`, "g"))) {
      // The first argument: up to its comma at depth 0.
      let depth = 0;
      let i = m.index + m[0].length;
      const start = i;
      for (; i < body.length; i++) {
        const c = body[i]!;
        if ("([{".includes(c)) depth++;
        else if (")]}".includes(c)) {
          if (depth === 0) break;
          depth--;
        } else if (c === "," && depth === 0) break;
      }
      out.push({ fn, first: body.slice(start, i).trim() });
    }
  }
  return out;
}

describe("every program Orchid starts is named by an absolute path (#237)", () => {
  it("knows a bare program name when it sees one", () => {
    const imp = `import { spawnSync, execFileSync } from "node:child_process";\n`;
    expect(programCalls(`${imp}spawnSync("taskkill", ["/pid"]);`)).toEqual([{ fn: "spawnSync", first: `"taskkill"` }]);
    expect(programCalls(`${imp}execFileSync(cmd, ["x"]);`)).toEqual([{ fn: "execFileSync", first: "cmd" }]);
    expect(programCalls(`${imp}execFileSync(programPath("gh"), ["x"]);`)[0]!.first).toMatch(ABSOLUTE);
    expect(programCalls(`${imp}spawnSync("/usr/bin/vm_stat", []);`)[0]!.first).toMatch(ABSOLUTE);
    expect(`"git"`).not.toMatch(ABSOLUTE);
    expect(`"./git"`).not.toMatch(ABSOLUTE);
  });

  it("starts no program by a bare name anywhere in src", () => {
    const problems: string[] = [];
    for (const f of files(SRC)) {
      const name = rel(f);
      const listed = VARIABLES[name] ?? {};
      for (const { fn, first } of programCalls(readFileSync(f, "utf8"), WRAPPERS[name])) {
        if (ABSOLUTE.test(first) || Object.hasOwn(listed, first)) continue;
        problems.push(`${name}: ${fn}(${first}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("lists no variable that is no longer there", () => {
    const stale: string[] = [];
    for (const [name, vars] of Object.entries(VARIABLES)) {
      const firsts = new Set(programCalls(readFileSync(path.join(SRC, name), "utf8"), WRAPPERS[name]).map((c) => c.first));
      for (const v of Object.keys(vars)) if (!firsts.has(v)) stale.push(`${name}: ${v}`);
    }
    expect(stale).toEqual([]);
  });

  it("hands the SDK the claude CLI by its absolute path", () => {
    const set = files(SRC).flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => /pathToClaudeCodeExecutable\s*=/.test(l)).map((l) => `${rel(f)}: ${l.trim()}`));
    expect(set.length).toBeGreaterThan(0);
    expect(set.filter((l) => !/pathToClaudeCodeExecutable\s*=\s*programPath\(/.test(l))).toEqual([]);
  });

  it("names git by its absolute path in the other side's command too", () => {
    const text = readFileSync(path.join(SRC, "git", "daemon-git.ts"), "utf8");
    const otherSide = text.slice(text.indexOf("const otherSide"), text.indexOf("\n", text.indexOf("const otherSide") + 80) + 120);
    expect(otherSide).toMatch(/\$\{shellGit\(\)\}/);
    expect(otherSide).not.toMatch(/\}\s+git\s+\$\{/);
  });
});
