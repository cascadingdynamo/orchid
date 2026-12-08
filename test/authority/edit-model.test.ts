import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contentAfter, editProblem } from "../../src/authority/index.js";
import { PURPOSE_END, PURPOSE_START } from "../../src/authority/paths.js";
import { tempDir } from "../helpers.js";

/**
 * Claude Code's Edit as observed (2.1.339, #288 review round 3): it reads CRLF as LF, needs a unique
 * old_string unless replace_all, and with an empty new_string and an old_string that does not end in
 * a line break it removes the line break after the match too, when the file has one there. With
 * replace_all it then removes every `old_string + "\n"`.
 */
function claudeEdit(raw: string, edits: { old_string: string; new_string: string; replace_all?: boolean }[]): string | undefined {
  let v = raw.replace(/\r\n/g, "\n");
  for (const e of edits) {
    let from = e.old_string.replace(/\r\n/g, "\n");
    const to = e.new_string.replace(/\r\n/g, "\n");
    if (!from) return undefined;
    const n = v.split(from).length - 1;
    if (n === 0 || (n > 1 && !e.replace_all)) return undefined;
    if (to === "" && !from.endsWith("\n") && v.includes(from + "\n")) from += "\n";
    v = e.replace_all ? v.split(from).join(to) : v.replace(from, () => to);
  }
  return raw.includes("\r\n") ? v.replace(/\n/g, "\r\n") : v;
}

const purposeOf = (raw: string) => {
  const t = raw.replace(/\r\n?/g, "\n");
  const a = t.indexOf(PURPOSE_START);
  const b = t.indexOf(PURPOSE_END);
  return a >= 0 && b > a ? t.slice(a, b) : a >= 0 ? t.slice(a) : "";
};

describe("the Edit model: an empty new_string takes the line break after it", () => {
  it("removes old_string and the line break after it, as Claude Code's Edit does", () => {
    expect(contentAfter("Edit", { old_string: "b", new_string: "" }, "a\nb\nc\n")).toBe("a\nc\n");
    // An old_string ending in a line break, a non-empty new_string, or no line break after: as written.
    expect(contentAfter("Edit", { old_string: "b\n", new_string: "" }, "a\nb\nc\n")).toBe("a\nc\n");
    expect(contentAfter("Edit", { old_string: "b", new_string: "x" }, "a\nb\nc\n")).toBe("a\nx\nc\n");
    expect(contentAfter("Edit", { old_string: "c", new_string: "" }, "a\nb\nc")).toBe("a\nb\n");
    expect(contentAfter("MultiEdit", { edits: [{ old_string: "a", new_string: "" }, { old_string: "c", new_string: "" }] }, "a\nb\nc\n")).toBe("b\n");
  });

  it("with replace_all removes every old_string followed by a line break, and refuses a mix it cannot tell", () => {
    expect(contentAfter("Edit", { old_string: "x", new_string: "", replace_all: true }, "x\nb\nax\n")).toBe("b\na");
    // Some matches have a line break after and some do not: readings differ, so Orchid cannot tell.
    expect(contentAfter("Edit", { old_string: "x", new_string: "", replace_all: true }, "x\nxa\n")).toBeUndefined();
  });

  it("refuses the two-step forgery of a purpose marker (nl-poc)", () => {
    const root = tempDir();
    const file = path.join(root, "ROADMAP.md");
    const START = `${PURPOSE_START} (set with orchid purpose set; Orchid keeps this section) -->`;
    const raw = `# Roadmap\n\nintro\n\n${START}\n**Purpose:** The owner's purpose.\n${PURPOSE_END}\n\n## Phase A\n`;
    writeFileSync(file, raw);
    // Step 1: a broken marker outside the purpose, allowed.
    const fake = START.replace("orchid:purpose", "orchid:purpQZQ\nose");
    const e1 = { file_path: file, old_string: "intro\n", new_string: `intro\n${fake}\n**Purpose:** EVIL purpose.\n` };
    expect(editProblem({ kind: "orchestrator", tool: "Edit", input: e1, root })).toBeUndefined();
    const t = claudeEdit(raw, [e1])!;
    writeFileSync(file, t);
    // Step 2: deleting QZQ joins the marker, because the Edit takes the line break too.
    const e2 = { file_path: file, old_string: "QZQ", new_string: "" };
    expect(purposeOf(claudeEdit(t, [e2])!)).not.toBe(purposeOf(raw));
    expect(editProblem({ kind: "orchestrator", tool: "Edit", input: e2, root })).toMatch(/purpose/);
  });

  it("lets no edit change the purpose, fuzzed against Claude Code's Edit (fuzz-edit)", () => {
    const root = tempDir();
    const file = path.join(root, "ROADMAP.md");
    const alpha = ["a", "b", "\r", "\n", "\r\n", " ", "\u0085", "﻿", "\0", "<!-- orchid:purp", "ose -->", "<!-- orchid:purpZ", "Z", "\nose -->"];
    let bypasses: string[] = [];
    let allowed = 0;
    for (const start of [12345, 1, 2, 3, 4, 5]) {
      let seed = start;
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const pick = <T>(a: T[]) => a[rnd(a.length)]!;
      const chunk = (n: number) => Array.from({ length: n }, () => pick(alpha)).join("");
      for (let i = 0; i < 1500; i++) {
        const raw = chunk(rnd(6)) + PURPOSE_START + " x -->" + chunk(rnd(5)) + PURPOSE_END + chunk(rnd(6));
        writeFileSync(file, raw);
        const views = [raw, raw.replace(/\r\n/g, "\n"), raw.replace(/\r\n?/g, "\n")];
        const mk = () => {
          const v = pick(views);
          const s = rnd(v.length);
          return { old_string: v.slice(s, s + 1 + rnd(8)), new_string: rnd(3) === 0 ? "" : chunk(rnd(3)), replace_all: rnd(5) === 0 };
        };
        const edits = rnd(3) === 0 ? [mk(), mk()] : [mk()];
        const tool = edits.length > 1 ? "MultiEdit" : "Edit";
        const input = tool === "Edit" ? { file_path: file, ...edits[0] } : { file_path: file, edits };
        if (editProblem({ kind: "orchestrator", tool, input, root }) !== undefined) continue;
        allowed++;
        const after = claudeEdit(raw, edits);
        if (after !== undefined && purposeOf(after) !== purposeOf(raw)) bypasses.push(JSON.stringify({ raw, edits }));
      }
    }
    bypasses = bypasses.slice(0, 3);
    expect(bypasses).toEqual([]);
    expect(allowed).toBeGreaterThan(50);
  });
});
