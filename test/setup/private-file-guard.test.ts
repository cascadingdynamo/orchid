import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as dashboardLink from "../../src/dashboard-link.js";
import * as dashboardSettings from "../../src/dashboard-settings.js";
import * as dashboardStatus from "../../src/dashboard-status.js";
import * as userPaths from "../../src/setup/user-paths.js";

/**
 * #303 review (B3), #317: every write of one of Orchid's private files goes through the one writer,
 * writePrivateFile in src/setup/private-file.ts, which rewrites in place so the sandbox's mask over
 * a single file survives, and every read through the one reader, readPrivateFile. This fails when
 * src/ writes, renames, copies, truncates or reads a path made by one of the helpers that name those
 * files or Orchid's private folder, any other way.
 */

/** The helpers that name Orchid's private files and folders. A new one belongs here. */
const SECRET_PATHS: Record<string, Record<string, unknown>> = {
  orchidEnvFile: userPaths,
  orchidUserDir: userPaths,
  preferenceFile: userPaths,
  orchidPrivateDirs: userPaths,
  runningUserDirRecord: userPaths,
  runningRecordFiles: userPaths,
  runningUserDir: userPaths,
  ownerUserDir: userPaths,
  envFileDenies: userPaths,
  dashboardLinkFile: dashboardLink,
  linkRequestFile: dashboardLink,
  dashboardSettingsFile: dashboardSettings,
  dashboardRecordFile: dashboardStatus,
};

/**
 * Node's calls that write, replace, truncate or read a file by path. Reads too (#303 review, round
 * 3): readPrivateFile never waits on a named pipe and reads until two reads agree.
 */
const WRITES = /\b(?:writeFileSync|appendFileSync|renameSync|copyFileSync|cpSync|truncateSync|createWriteStream|symlinkSync|linkSync|writeFile|appendFile|rename|copyFile|truncate|openSync|open|readFileSync|readFile|createReadStream)\s*\(/g;

const WRITER = path.join("src", "setup", "private-file.ts");

/** The text of the call's arguments, from the open parenthesis at `at`. */
function argsAt(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(at + 1, i);
  }
  return text.slice(at + 1);
}

/** Where the block holding `at` ends: the first close brace that leaves it (scopes, roughly). */
function scopeEnd(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth < 0) return i;
  }
  return text.length;
}

/** Where `text` writes a private file another way: each offending call, for the message. */
export function strayWrites(text: string): string[] {
  const helpers = Object.keys(SECRET_PATHS);
  const calls = (s: string) => helpers.some((h) => new RegExp(`\\b${h}\\s*\\(`).test(s));
  // Names bound to such a path, in the block they are bound in, followed through later bindings
  // (`const page = path.join(dir, ...)`).
  type Bound = { name: string; from: number; to: number };
  const bound: Bound[] = [];
  const visible = (s: string, at: number) => calls(s) || bound.some((b) => at > b.from && at < b.to && new RegExp(`\\b${b.name}\\b`).test(s));
  const binding = /\b(?:const|let|var)\s+(\w+)\s*=\s*([^;\n]+)/g;
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of text.matchAll(binding)) {
      if (bound.some((b) => b.from === m.index)) continue;
      if (visible(m[2]!, m.index)) {
        bound.push({ name: m[1]!, from: m.index, to: scopeEnd(text, m.index) });
        grew = true;
      }
    }
  }
  const out: string[] = [];
  for (const m of text.matchAll(WRITES)) {
    const args = argsAt(text, m.index + m[0].length - 1);
    if (visible(args, m.index)) out.push(`${m[0]}${args})`);
  }
  return out;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

describe("Orchid's private files have one writer and one reader (#303, #317)", () => {
  it("knows every helper it looks for", () => {
    for (const [name, mod] of Object.entries(SECRET_PATHS)) expect(typeof mod[name], name).toBe("function");
  });

  it("finds a write of a private file that skips the writer", () => {
    expect(strayWrites(`writeFileSync(orchidEnvFile(env), body);`)).toHaveLength(1);
    expect(strayWrites(`const dir = ownerUserDir(env);\nconst f = path.join(dir, "x");\nrenameSync(tmp, f);`)).toHaveLength(1);
    expect(strayWrites(`writePrivateFile(dashboardLinkFile(env), link);\nwriteFileSync(notes, text);`)).toEqual([]);
    expect(strayWrites(`const f = runningUserDirRecord(home);\nJSON.parse(readFileSync(f, "utf8"));`)).toHaveLength(1);
    // A name bound in one function is not the same name in another.
    expect(strayWrites(`function a() {\n  const file = dashboardSettingsFile(env);\n}\nfunction b() {\n  writeFileSync(file, text);\n}`)).toEqual([]);
  });

  it("finds none in src/ outside src/setup/private-file.ts", () => {
    const found = sources("src")
      .filter((f) => path.normalize(f) !== WRITER)
      .flatMap((f) => strayWrites(readFileSync(f, "utf8")).map((call) => `${f}: ${call}`));
    expect(found).toEqual([]);
  });
});
