import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Part of #317 (class 4). Code that judges sandbox paths (POSIX on every host) must use path.posix,
// never the host's path.resolve/path.join: on Windows those make C:\home\u\x and nothing matches.
// Each entry is a module that judges text the sandbox saw, with the functions that do it.
const JUDGES: Record<string, string[]> = {
  "src/authority/sandbox.ts": ["hiddenRead"],
};

/** The body of `export function name`, up to the next top-level closing brace. */
function body(src: string, name: string): string {
  const at = src.indexOf(`export function ${name}`);
  if (at < 0) throw new Error(`${name} not found`);
  const end = src.indexOf("\n}\n", at);
  return src.slice(at, end);
}

describe("sandbox path judging is host-independent (#317)", () => {
  for (const [file, names] of Object.entries(JUDGES)) {
    for (const name of names) {
      it(`${name} in ${file} uses no host path.resolve/join/sep/relative`, () => {
        const code = body(readFileSync(file, "utf8"), name).split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
        expect(code.match(/\bpath\.(?!posix\b)\w+/g) ?? []).toEqual([]);
      });
    }
  }
  it("the supervisor's hidden-read check compares with path.posix", () => {
    const src = readFileSync("src/supervisor/supervisor.ts", "utf8");
    const at = src.indexOf("private sandboxHid(");
    const code = src.slice(at, src.indexOf("\n  }\n", at));
    // path.join(os.homedir(), ".claude") is the host's own folder name, compared with a plan path: allowlisted.
    expect((code.match(/\bpath\.(?!posix\b)\w+/g) ?? []).filter((m) => m !== "path.join")).toEqual([]);
  });
});
