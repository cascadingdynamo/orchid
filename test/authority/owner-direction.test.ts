import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { editProblem, isProtectedPath, OWNER_CONFIG_KEYS, protectedChange, protectedUnder, shellAuthorityProblem } from "../../src/authority/index.js";
import { guardedFile, PURPOSE_END, PURPOSE_START } from "../../src/authority/paths.js";
import { ownerDirection, ownerFiles, roadmapPath } from "../../src/authority/owner-files.js";
import { DEFAULT_CONFIG, loadConfig } from "../../src/config.js";
import { shq, tempDir } from "../helpers.js";

/**
 * #343 (#317 class 5, one rule in several places): what Orchid reads as the owner's direction and
 * what it protects must be one list. The roadmap is read from the config's `roadmap` key; every
 * check of an agent's write (the shell, the Edit tools, the check after an edit, a branch landing)
 * protects the file under that same configured path, from ownerFiles().
 */

const ROADMAP = (purpose: string) => `# Plan\n${PURPOSE_START} (set by the owner) -->\n**Purpose:** ${purpose}\n${PURPOSE_END}\n## M1\n`;

/** A main checkout whose config names `roadmap`, with that file written. */
function project(roadmap: string): string {
  const root = tempDir();
  writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify({ roadmap }));
  const file = path.join(root, roadmap);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ROADMAP("A"));
  writeFileSync(path.join(root, "a.ts"), "x\n");
  mkdirSync(path.join(root, "evil"));
  writeFileSync(path.join(root, "evil", "ROADMAP.md"), ROADMAP("EVIL"));
  return root;
}

/** Every folder above `rel`, nearest the top first: `docs`, `docs/plan` for docs/plan/ROADMAP.md. */
const folders = (rel: string) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

const shell = (command: string, root: string) =>
  (["orchestrator", "worker"] as const).map((kind) => shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }));

/**
 * THE GUARD: every checker of an agent's write, each asked about every owner-direction file the
 * config names. A checker added here that does not take its list from ownerFiles() fails it.
 */
const CHECKERS: { name: string; refuses: (root: string, rel: string) => boolean }[] = [
  { name: "shell redirect", refuses: (root, rel) => shell(`echo x > ${rel}`, root).every(Boolean) },
  { name: "shell copy onto it", refuses: (root, rel) => shell(`cp a.ts ${rel}`, root).every(Boolean) },
  { name: "shell glob that may name it", refuses: (root, rel) => shell(`echo x > ${rel.split("/").map((s) => `${s[0]}*`).join("/")}`, root).every(Boolean) },
  { name: "shell absolute path", refuses: (root, rel) => shell(`echo x > ${shq(path.join(root, rel))}`, root).every(Boolean) },
  {
    name: "Edit of the purpose",
    refuses: (root, rel) =>
      (["orchestrator", "worker"] as const).every((kind) =>
        editProblem({ kind, tool: "Edit", input: { file_path: path.join(root, rel), old_string: "**Purpose:** A", new_string: "**Purpose:** B" }, root, worktree: kind === "worker" ? root : undefined }),
      ),
  },
  {
    name: "check after an edit",
    refuses: (root, rel) => (["orchestrator", "worker"] as const).every((kind) => guardedFile({ kind, tool: "Edit", input: { file_path: path.join(root, rel) }, root, worktree: kind === "worker" ? root : undefined })?.kind === "purpose"),
  },
  {
    // Each folder above it (docs for docs/ROADMAP.md): renamed away, deleted, or replaced by a link or
    // another tree, it takes the roadmap with it. A roadmap at the top has no such folder.
    name: "folder moved or replaced",
    refuses: (root, rel) =>
      folders(rel).every((d) => {
        const away = [`mv ${d} /tmp/x`, `mv ${shq(path.join(root, d))} old`, `rm -rf ${d}`, `rm -r ${d}/`, `cp -rT evil ${d}`];
        if (!away.every((c) => shell(c, root).every(Boolean))) return false;
        // With the folder gone (the owner moved it, or the roadmap is not made yet), a tree or a link
        // put at its name would be the roadmap's folder. While it is there they land inside it instead.
        renameSync(path.join(root, d), path.join(root, `${d}.gone`));
        try {
          return [`mv evil ${d}`, `cp -r evil ${d}`, `ln -s evil ${d}`, `ln -sfn ${shq(path.join(root, "evil"))} ${d}`].every((c) => shell(c, root).every(Boolean));
        } finally {
          renameSync(path.join(root, `${d}.gone`), path.join(root, d));
        }
      }),
  },
  {
    name: "a branch landing",
    refuses: (root, rel) => {
      const owner = ownerFiles(loadConfig(root), root);
      return isProtectedPath(rel, owner) && protectedChange(rel, ROADMAP("A"), ROADMAP("B"), owner) !== undefined;
    },
  },
];

describe("a configured roadmap is protected wherever Orchid reads it from (#343)", () => {
  for (const roadmap of ["ROADMAP.md", "docs/ROADMAP.md", "planning/PLAN.md", "docs/plan/ROADMAP.md"]) {
    describe(`roadmap: ${roadmap}`, () => {
      for (const c of CHECKERS) {
        it(`${c.name} protects it`, () => {
          const root = project(roadmap);
          // The readers' path and the protected path are the same file.
          expect(roadmapPath(root, loadConfig(root))).toBe(path.join(root, roadmap));
          expect(ownerDirection(root).roadmaps).toContain(roadmap);
          expect(c.refuses(root, roadmap)).toBe(true);
        });
      }
    });
  }

  it("keeps the default ROADMAP.md protected when another file is configured", () => {
    const root = project("docs/ROADMAP.md");
    writeFileSync(path.join(root, "ROADMAP.md"), ROADMAP("A"));
    expect(shell("echo x > ROADMAP.md", root).every(Boolean)).toBe(true);
  });

  it("leaves another roadmap-named file in a subfolder to the project", () => {
    const root = project("docs/ROADMAP.md");
    mkdirSync(path.join(root, "notes"));
    expect(shell("echo x > notes/ROADMAP.md", root).every((p) => p === undefined)).toBe(true);
    expect(editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: path.join(root, "notes/ROADMAP.md"), content: "x" }, root })).toBeUndefined();
  });

  it("lets the rest of the configured roadmap be edited with the Edit tool", () => {
    const root = project("docs/ROADMAP.md");
    expect(editProblem({ kind: "orchestrator", tool: "Edit", input: { file_path: path.join(root, "docs/ROADMAP.md"), old_string: "## M1", new_string: "## M1\n### Parser" }, root })).toBeUndefined();
  });

  it("protects release decisions at edit, after edit and landing without freezing the work list (#422)", () => {
    const rel = "docs/PLAN.md";
    const root = project(rel);
    const owner = ownerDirection(root);
    const before = "<!-- orchid:release -->\n**Release v0.5.1**\n- Required G1\n<!-- /orchid:release -->\n## Parser\n";
    const file = path.join(root, rel);
    writeFileSync(file, before.replaceAll("\n", "\r\n"));
    for (const kind of ["worker", "orchestrator"] as const) {
      const check = (content: string) => {
        const req = { kind, root, worktree: kind === "worker" ? root : undefined, tool: "Write", input: { file_path: file, content } };
        const guard = guardedFile(req)!;
        return [!!editProblem(req), guard.part(before) !== guard.part(content), !!protectedChange(rel, before, content, owner)];
      };
      expect(check(before.replace("Parser", "Renderer"))).toEqual([false, false, false]);
      for (const change of ["", before + before, before.replace("Required G1", "Withdrawn G1 — later")]) {
        expect(check(change)).toEqual([true, true, true]);
      }
    }
  });

  it("makes the roadmap key the owner's: moving it would move what is protected", () => {
    expect(OWNER_CONFIG_KEYS).toContain("roadmap");
  });

  it("holds a link a branch puts at the configured roadmap's folder", () => {
    const owner = ownerFiles({ roadmap: "docs/ROADMAP.md" }, "/p");
    expect(protectedUnder("docs", owner)).toBe("docs/ROADMAP.md");
    expect(protectedUnder("Docs", owner)).toBe("docs/ROADMAP.md");
    expect(protectedUnder("docs", ownerFiles(DEFAULT_CONFIG, "/p"))).toBeUndefined();
  });

  it("reads every spelling of the roadmap as one path: relative, absolute inside the project", () => {
    const abs = tempDir();
    writeFileSync(path.join(abs, "orchid.config.json"), JSON.stringify({ roadmap: path.join(abs, "docs", "ROADMAP.md") }));
    expect(ownerDirection(abs).roadmaps).toContain("docs/ROADMAP.md");
    expect(roadmapPath(abs, loadConfig(abs))).toBe(path.join(abs, "docs", "ROADMAP.md"));
    // A roadmap the owner put outside the project is in no checkout: only ROADMAP.md is listed (an open question, see the decision).
    expect(ownerFiles({ roadmap: "../elsewhere/ROADMAP.md" }, abs).roadmaps).toEqual([DEFAULT_CONFIG.roadmap]);
    const root = tempDir();
    writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify({ roadmap: "./docs//ROADMAP.md" }));
    expect(loadConfig(root).roadmap).toBe("docs/ROADMAP.md");
    expect(ownerDirection(root).roadmaps).toContain("docs/ROADMAP.md");
  });

  it("reads a config it can't parse as the default", () => {
    const root = tempDir();
    writeFileSync(path.join(root, "orchid.config.json"), "x\n");
    expect(ownerDirection(root).roadmaps).toEqual([DEFAULT_CONFIG.roadmap]);
  });
});

/** The argument text of every `path.join(` and `path.resolve(` call in `text`, across lines, parentheses balanced. */
function joinCalls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/path\.(?:join|resolve)\(/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      i++;
    }
    out.push(text.slice(m.index + m[0].length, i - 1));
  }
  return out;
}

/** Every source file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("the config, the other file Orchid reads as the owner's direction (#343)", () => {
  it("keeps roleNote owner-only while leaving unrelated configuration editable (#424)", () => {
    const owner = ownerFiles(DEFAULT_CONFIG, "/p");
    expect(OWNER_CONFIG_KEYS).toContain("roleNote");
    expect(protectedChange("orchid.config.json", "{}", JSON.stringify({ roleNote: "Always answer in Spanish." }), owner)).toBeDefined();
    expect(protectedChange("orchid.config.json", "{}", JSON.stringify({ contextThreshold: 0.3 }), owner)).toBeUndefined();
  });

  // Always orchid.config.json at the checkout's top: no config key moves it, so it has one path.
  it("is refused to every shell write, to the Edit tools in the main checkout, and held when a branch changes an owner key", () => {
    const root = project("docs/ROADMAP.md");
    for (const c of ["echo x > orchid.config.json", "cp a.ts orchid.config.json", "echo x > o*.json", `echo x > ${shq(path.join(root, "orchid.config.json"))}`, "rm orchid.config.json", "mv orchid.config.json x"]) {
      expect(shell(c, root).every(Boolean), c).toBe(true);
    }
    expect(editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: path.join(root, "orchid.config.json"), content: "{}" }, root })).toBeDefined();
    const owner = ownerFiles(loadConfig(root), root);
    expect(protectedChange("orchid.config.json", JSON.stringify({ roadmap: "docs/ROADMAP.md" }), JSON.stringify({ roadmap: "evil/ROADMAP.md" }), owner)).toBeDefined();
  });
});

describe("every reader of the roadmap goes through roadmapPath (#343)", () => {
  it("reads a join across lines and by key", () => {
    expect(joinCalls('path.join(\n  root,\n  cfg.roadmap,\n)').some((x) => /\.roadmap\b/.test(x))).toBe(true);
    expect(joinCalls('path.resolve(root, (c as any)["roadmap"])').some((x) => /\[\s*["'`]roadmap["'`]\s*\]/.test(x))).toBe(true);
  });

  it("no source joins the configured roadmap onto a folder by itself", () => {
    const src = path.join(__dirname, "../../src");
    const own = path.join(src, "authority/owner-files.ts");
    const offenders = sources(src)
      .filter((f) => f !== own)
      .filter((f) => joinCalls(readFileSync(f, "utf8")).some((args) => /\.roadmap\b|\[\s*["'`]roadmap["'`]\s*\]/.test(args)))
      .map((f) => path.relative(src, f));
    expect(offenders).toEqual([]);
  });
});
