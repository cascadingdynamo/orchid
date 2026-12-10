import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #495: Orchid's user-level folder (~/.config/orchid, $XDG_CONFIG_HOME/orchid, %APPDATA%\orchid) is
 * named by one resolver, orchidUserDir in src/setup/user-paths.ts, and the deny side's list of every
 * candidate (orchidPrivateDirs) beside it. A path built from the home folder elsewhere ignores
 * XDG_CONFIG_HOME: supervise once wrote ~/.config/orchid/running-dir that way, so two Orchids on one
 * machine overwrote each other's record. This fails when a file in src builds `.config/orchid`
 * itself.
 */

const RESOLVER = path.join("src", "setup", "user-paths.ts");

/**
 * Allowed outside the resolver, each with why. The deny side's literal list of credential folders
 * keeps the default folder whatever the environment says (test/authority/orchid-user-dir.test.ts,
 * "the deny side keeps the literal too"); it only denies, never names where Orchid writes.
 */
const ALLOWED: { file: string; text: string }[] = [{ file: path.join("src", "authority", "sandbox.ts"), text: '"~/.config/orchid"' }];

/** The text without comments, so a doc comment that names the default folder is not a hit. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** The text of the call's arguments, from the open parenthesis at `at`. */
function argsAt(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(at + 1, i);
  }
  return text.slice(at + 1);
}

/** Where `text` builds Orchid's folder under `.config` itself: each offending piece. */
export function builtUserDirs(text: string): string[] {
  const src = code(text);
  const hits: string[] = [];
  // path.join(home, ".config", "orchid", ...) and the like: ".config" then "orchid" in one call.
  for (const m of src.matchAll(/\b(?:join|resolve)\s*\(/g)) {
    const args = argsAt(src, m.index + m[0].length - 1);
    if (/["'`]\.config["'`]/.test(args) && /["'`]orchid["'`]/.test(args)) hits.push(`${m[0]}${args})`);
  }
  // A literal or template that starts at home or a variable: "~/.config/orchid", `${home}/.config/orchid`.
  for (const m of src.matchAll(/["'`](?:~|\$\{[^}]*\})[/\\]\.config[/\\]+orchid[^"'`]*["'`]/g)) hits.push(m[0]);
  return hits;
}

/** In the resolver's file: the functions other than the two allowed that name ".config". */
function configOutside(text: string): string[] {
  const src = code(text);
  const out: string[] = [];
  for (const m of src.matchAll(/["'`]\.config["'`]/g)) {
    const fns = [...src.slice(0, m.index).matchAll(/\bfunction\s+(\w+)/g)];
    const name = fns.at(-1)?.[1] ?? "(top level)";
    if (name !== "orchidUserDir" && name !== "orchidPrivateDirs") out.push(name);
  }
  return [...new Set(out)];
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
    expect(builtUserDirs(`const d = path.join(orchidUserDir(env), "running-dir");`)).toEqual([]);
    expect(builtUserDirs(`/** Kept in ~/.config/orchid (XDG_CONFIG_HOME). */\nconst x = 1;`)).toEqual([]);
    expect(builtUserDirs(`const g = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "config");`)).toEqual([]);
  });

  it("no file in src builds .config/orchid from the home folder outside the resolver", () => {
    const root = path.resolve(__dirname, "..", "..");
    const found: string[] = [];
    for (const file of sources(path.join(root, "src"))) {
      const rel = path.relative(root, file);
      if (rel === RESOLVER) continue;
      for (const hit of builtUserDirs(readFileSync(file, "utf8"))) {
        if (ALLOWED.some((a) => a.file === rel && a.text === hit)) continue;
        found.push(`${rel}: ${hit}`);
      }
    }
    expect(found, "Use orchidUserDir (src/setup/user-paths.ts), which honours XDG_CONFIG_HOME and %APPDATA%").toEqual([]);
  });

  // The record supervise writes was built from the home folder inside this very file: there, only
  // the resolver and the deny side's list of candidates name `.config`.
  it("inside the resolver's file, only orchidUserDir and orchidPrivateDirs name .config", () => {
    expect(configOutside(readFileSync(path.resolve(__dirname, "..", "..", RESOLVER), "utf8"))).toEqual([]);
    expect(configOutside(`export function orchidUserDir() {\n  return path.join(home, ".config");\n}\nexport function runningUserDirRecord(home) {\n  return path.join(home, ".config", "orchid", "running-dir");\n}`)).toEqual(["runningUserDirRecord"]);
  });
});
