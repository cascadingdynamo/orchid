import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #495: Orchid's user-level folder (~/.config/orchid, $XDG_CONFIG_HOME/orchid, %APPDATA%\orchid) is
 * named by one resolver, orchidUserDir in src/setup/user-paths.ts, and the deny side's list of every
 * candidate (orchidPrivateDirs) beside it. A path built from the home folder elsewhere ignores
 * XDG_CONFIG_HOME: supervise once wrote ~/.config/orchid/running-dir that way, so two Orchids on one
 * machine overwrote each other's record. This fails when a file in src names `.config` itself.
 */

const RESOLVER = path.join("src", "setup", "user-paths.ts");

/**
 * Allowed outside the resolver, each with why. The deny side's literal list of credential folders
 * keeps the default folder whatever the environment says (test/authority/orchid-user-dir.test.ts,
 * "the deny side keeps the literal too"); it only denies, never names where Orchid writes. git's
 * own global config is found as git finds it, XDG_CONFIG_HOME first. `.config` is one of the names
 * an agent may not create in a project (PROTECTED_NAMES), not a path.
 */
const ALLOWED: { file: string; expr: string }[] = [
  { file: path.join("src", "authority", "sandbox.ts"), expr: '  "~/.config/orchid",\n' },
  { file: path.join("src", "git", "daemon-git.ts"), expr: 'path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config")' },
  { file: path.join("src", "authority", "paths.ts"), expr: 'export const PROTECTED_NAMES: readonly string[] = [".git", ".gitconfig", ".config", "git",' },
];

/** Where each allowed expression is in `src` (the file's code), as spans. */
function allowedSpans(rel: string, src: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const a of ALLOWED.filter((x) => x.file === rel)) {
    for (let at = src.indexOf(a.expr); at >= 0; at = src.indexOf(a.expr, at + 1)) spans.push([at, at + a.expr.length]);
  }
  return spans;
}

/** The text without comments, so a doc comment that names the default folder is not a hit. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** A `.config` segment on its own, quoted: path.join(home, ".config"), split over calls or not. */
const SEGMENT = /(["'`])\.config\1/g;
/** A literal or template holding `.config/orchid` (or with backslashes), wherever it starts. */
const JOINED = /(["'`])[^"'`\n]*\.config(?:[/\\])+orchid[^"'`\n]*\1/g;

/**
 * Where `text` names `.config` itself: each offending literal. Catches path.join(home, ".config",
 * "orchid"), path.join(home, ".config") then path.join(cfg, "orchid"), path.join(home,
 * ".config/orchid"), homedir() + "/.config/orchid", `${home}/.config/orchid` and "~/.config/orchid".
 */
export function builtUserDirs(text: string): string[] {
  return hitsIn(code(text)).map((h) => h.text);
}

/** builtUserDirs on code already stripped of comments, with where each is. */
function hitsIn(src: string): { text: string; at: number }[] {
  return [...src.matchAll(SEGMENT), ...src.matchAll(JOINED)].map((m) => ({ text: m[0], at: m.index }));
}

/** A function's body, as offsets: from the first `{` after `function name(...)` to its matching `}`. */
function bodySpan(src: string, name: string): [number, number] | undefined {
  const at = src.search(new RegExp(`\\bfunction\\s+${name}\\s*\\(`));
  if (at < 0) return undefined;
  const open = src.indexOf("{", src.indexOf(")", at));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return [open, i];
  }
  return [open, src.length];
}

/** In the resolver's file: the offset of each `.config` outside the bodies of orchidUserDir and orchidPrivateDirs. */
function configOutside(text: string): number[] {
  const src = code(text);
  const spans = ["orchidUserDir", "orchidPrivateDirs"].map((n) => bodySpan(src, n)).filter((x): x is [number, number] => x !== undefined);
  return [...src.matchAll(/\.config/g)].map((m) => m.index).filter((i) => !spans.some(([a, b]) => i > a && i < b));
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

describe("Orchid's user folder comes from the one resolver (#495)", () => {
  it("finds what it is meant to", () => {
    expect(builtUserDirs(`const f = path.join(os.homedir(), ".config", "orchid", "running-dir");`)).toHaveLength(1);
    expect(builtUserDirs("const f = `${home}/.config/orchid/running-dir`;")).toHaveLength(1);
    expect(builtUserDirs(`const f = expandHome("~/.config/orchid");`)).toHaveLength(1);
    expect(builtUserDirs(`const f = path.join(home, ".config/orchid");`)).toHaveLength(1);
    expect(builtUserDirs(`const f = homedir() + "/.config/orchid";`)).toHaveLength(1);
    expect(builtUserDirs(String.raw`const f = path.join(home, ".config\\orchid");`)).toHaveLength(1);
    expect(builtUserDirs(`const cfg = path.join(home, ".config");\nconst f = path.join(cfg, "orchid");`)).toHaveLength(1);
    expect(builtUserDirs(`const d = path.join(orchidUserDir(env), "running-dir");`)).toEqual([]);
    expect(builtUserDirs(`/** Kept in ~/.config/orchid (XDG_CONFIG_HOME). */\nconst x = 1;`)).toEqual([]);
  });

  it("only claudeConfigDir builds the user's Claude Code directory from home (#542)", () => {
    const root = path.resolve(__dirname, "../..");
    const fromHome = /\b(?:join|resolve)\s*\(\s*(?:[\w.]*home|(?:os\.)?homedir\(\)|env\.USERPROFILE)\s*,\s*["']\.claude(?:["']|[/\\])/i;
    expect(fromHome.test('path.join(os.homedir(), ".claude", "plugins")')).toBe(true);
    expect(fromHome.test('path.join(root, ".claude", "settings.json")')).toBe(false);
    const hits = ["src", "scripts"].flatMap((dir) => sources(path.join(root, dir)))
      .filter((file) => fromHome.test(code(readFileSync(file, "utf8")))).map((file) => path.relative(root, file));
    expect(hits).toEqual([RESOLVER]);
  });

  it("no file in src names .config outside the resolver", () => {
    const root = path.resolve(__dirname, "..", "..");
    const found: string[] = [];
    for (const file of sources(path.join(root, "src"))) {
      const rel = path.relative(root, file);
      if (rel === RESOLVER) continue;
      const src = code(readFileSync(file, "utf8"));
      const spans = allowedSpans(rel, src);
      for (const hit of hitsIn(src)) {
        if (spans.some(([a, b]) => hit.at >= a && hit.at + hit.text.length <= b)) continue;
        found.push(`${rel}: ${hit.text}`);
      }
    }
    expect(found, "Use orchidUserDir (src/setup/user-paths.ts), which honours XDG_CONFIG_HOME and %APPDATA%").toEqual([]);
  });

  // An entry allows one exact expression, not its file: one no longer there is stale and must go.
  it("every allowed expression is still in its file", () => {
    const root = path.resolve(__dirname, "..", "..");
    const missing = ALLOWED.filter((a) => !code(readFileSync(path.join(root, a.file), "utf8")).includes(a.expr)).map((a) => `${a.file}: ${a.expr}`);
    expect(missing, "Remove the entry from ALLOWED, or update its expression").toEqual([]);
  });

  // The record supervise writes was built from the home folder inside this very file: there, only
  // the resolver and the deny side's list of candidates name `.config`.
  it("inside the resolver's file, only orchidUserDir and orchidPrivateDirs name .config", () => {
    expect(configOutside(readFileSync(path.resolve(__dirname, "..", "..", RESOLVER), "utf8"))).toEqual([]);
    const ok = `export function orchidUserDir(env = {}): string {\n  if (x) { y(); }\n  return path.join(home, ".config");\n}\n`;
    expect(configOutside(ok)).toEqual([]);
    // After the allowed body, however it is declared: a function, or an arrow function.
    expect(configOutside(`${ok}export function runningUserDirRecord(home) {\n  return path.join(home, ".config", "orchid", "running-dir");\n}`)).toHaveLength(1);
    expect(configOutside(`${ok}export const record = (home: string) => path.join(home, ".config/orchid", "running-dir");`)).toHaveLength(1);
  });
});
