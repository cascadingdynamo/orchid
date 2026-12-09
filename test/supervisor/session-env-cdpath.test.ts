import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#226 round 10): every agent session starts without CDPATH, and (round 11) without
 * POSIXLY_CORRECT, which makes GNU programs stop reading options at the first operand (`grep foo
 * a.md -e ~/.netrc` would read ~/.netrc as a file), where the read-only checks read GNU's own order. The permission checks read a
 * bare `cd src` as the folder src here (src/shell/walk.ts); CDPATH would send it to any folder it
 * lists, where those checks cannot follow. So every environment Orchid builds for a session, the
 * orchestrator's and each worker's, removes it. This reads the source, not one call: a new place
 * that starts a session (#234's per-worker sessions, its shared `sessionEnv`) fails here until it
 * removes CDPATH too.
 */

const SRC = path.join(__dirname, "..", "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** The text of the balanced (...) or {...} that opens at `open`. */
function balanced(text: string, open: number): string {
  const pairs: Record<string, string> = { "(": ")", "{": "}" };
  const close = pairs[text[open]!]!;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === close && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** The variables every session's environment removes. */
const REMOVED = ["CDPATH", "POSIXLY_CORRECT"];
const REMOVES = { test: (text: string) => REMOVED.every((name) => new RegExp(`\\b${name}:\\s*undefined\\b`).test(text)) };

describe("every agent session starts without CDPATH or POSIXLY_CORRECT (#226 rounds 10 and 11)", () => {
  const files = sources(SRC).map((file) => ({ file: path.relative(SRC, file), text: readFileSync(file, "utf8") }));

  it("each session start removes it, in its own env or in the builder it calls", () => {
    const builders = new Map<string, string>();
    for (const { text } of files) {
      for (const m of text.matchAll(/export function (\w*[Ee]nv\w*)\s*\(/g)) builders.set(m[1]!, balanced(text, text.indexOf("{", m.index! + m[0].length)));
    }
    // The env builder sessionStartOptions calls, when there is one.
    const startFile = files.find((f) => /export function sessionStartOptions\s*\(/.test(f.text));
    const startBody = startFile ? balanced(startFile.text, startFile.text.indexOf("{", startFile.text.search(/export function sessionStartOptions\s*\(/))) : "";
    const starts_ = /\benv:\s*(\w+)\(/;
    let starts = 0;
    for (const { file, text } of files) {
      for (const m of text.matchAll(/\brunner\.start\(/g)) {
        starts++;
        const call = balanced(text, m.index! + m[0].length - 1);
        // Since #317's one session builder (src/supervisor/session-start.ts), a start may hand its options
        // to sessionStartOptions, whose env is built by the builder it names.
        const viaStart = /\bsessionStartOptions\(/.test(call) ? starts_.exec(startBody) : null;
        const env = /\benv:\s*(\w+)\(/.exec(call) ?? viaStart;
        const builder = env ? builders.get(env[1]!) : undefined;
        expect(REMOVES.test(call) || (builder !== undefined && REMOVES.test(builder)), `${file}: a session started without removing ${REMOVED.join(" and ")}`).toBe(true);
      }
    }
    // Not vacuous: the orchestrator's start is found.
    expect(starts).toBeGreaterThan(0);
  });

  it("any environment that marks a session as supervised removes it too", () => {
    for (const { file, text } of files) {
      for (const m of text.matchAll(/ORCHID_SUPERVISED:\s*"1"/g)) {
        // The object literal the marker sits in.
        let open = m.index!;
        for (let depth = 0; open > 0; open--) {
          if (text[open] === "}") depth++;
          else if (text[open] === "{" && depth-- === 0) break;
        }
        expect(REMOVES.test(balanced(text, open)), `${file}: a supervised session's env keeps ${REMOVED.join(" or ")}`).toBe(true);
      }
    }
  });
});
