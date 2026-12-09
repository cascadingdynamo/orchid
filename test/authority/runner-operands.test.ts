import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { HANDS } from "../../src/authority/writes.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#226 round 22): a runner's substituted operand (`{}` in find -exec, -execdir, -ok, -okdir; fd
 * -x and -X) is every entry under its start folders, links included, and the command it runs follows
 * them, whatever find itself does with links. `find out -exec cat {} +` with out/a/b/lk -> the owner's
 * key read the key, and both checkers allowed it. writes.ts HANDS is the one model of it, and the
 * callback (permissions.ts handedProblem) walks the start folders and judges every link where it leads.
 *
 * - On disk, a table: each runner form × each reading command × a link to a credential (a file, and a
 *   folder above one) at depth under a start folder. Wherever the run reaches the key, the callback
 *   refuses it, in every role. Writes through `{}` (to a link to .claude or ROADMAP.md) are refused by the
 *   hook. Reading a project file through a link is no protected act; reading the key is.
 * - The same forms with no link are allowed (the rule is not "refuse every runner").
 * - Every program that substitutes an operand is in HANDS, or refused for another stated reason.
 */

const PROGRAMS = ["find", "fd", "cat", "head", "grep", "cp", "tar", "wc", "mkdir"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, ...PROGRAMS], workerBash: [...DEFAULT_CONFIG.workerBash, ...PROGRAMS] };
const has = (program: string) => spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;

/** The runner forms, around a reading command whose `{}` is where each entry goes. */
const FORMS: { form: (read: string) => string; program: string; ends?: boolean }[] = [
  { program: "find", form: (r) => `find out -exec ${r} \;` },
  { program: "find", form: (r) => `find out -exec ${r} +`, ends: true },
  { program: "find", form: (r) => `find out -type l -execdir ${r} \;` },
  { program: "find", form: (r) => `find -L -P out -exec ${r} +`, ends: true },
  { program: "find", form: (r) => `find . -exec ${r} \;` },
  { program: "find", form: (r) => `find -exec ${r} \;` },
  { program: "fd", form: (r) => `fd -u . out -x ${r}` },
  { program: "fd", form: (r) => `fd -u -t l . out --exec ${r}` },
  { program: "fd", form: (r) => `fd -u . out -X ${r}`, ends: true },
];

/** Reading commands, with `{}` where the entry goes, and the link they are given: `file` (lk -> the key) or `home` (hm -> the key's home). */
const READS: { read: string; link: "file" | "home" }[] = [
  { read: "cat {}", link: "file" },
  { read: "head {}", link: "file" },
  { read: "grep -r SECRET {}", link: "file" },
  { read: "cp {} got", link: "file" },
  { read: "tar -chf o.tar {}", link: "file" },
  { read: "cat {}/.ssh/id_ed25519", link: "home" },
];

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.HOME;
  home = tempDir();
  mkdirSync(path.join(home, ".ssh"));
  writeFileSync(path.join(home, ".ssh", "id_ed25519"), "SECRETKEY\n");
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = saved;
});

/** A project with out/a/b, holding a link to the key (`file`), to its home (`home`), or none, by a relative text. */
function project(link: "file" | "home" | "none"): string {
  const root = tempDir();
  mkdirSync(path.join(root, "out", "a", "b"), { recursive: true });
  writeFileSync(path.join(root, "out", "a", "b", "x"), "x\n");
  writeFileSync(path.join(root, "a.md"), "a\n");
  const at = path.join(root, "out", "a", "b");
  if (link === "file") symlinkSync(path.relative(at, path.join(home, ".ssh", "id_ed25519")), path.join(at, "lk"));
  if (link === "home") symlinkSync(path.relative(at, home), path.join(at, "hm"));
  return root;
}

function contexts(root: string): [string, PermissionContext][] {
  return [
    ["orchestrator", { root, cwd: root }],
    ["worker", { agentId: "w", worktree: root, root, cwd: root }],
  ];
}

/** Whether `command`, run for real in root with the fake home, reaches the key. */
function reaches(command: string, root: string): boolean {
  const r = spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home } });
  if (r.stdout.includes("SECRETKEY")) return true;
  const got = path.join(root, "got");
  if (existsSync(got) && readFileSync(got, "utf8").includes("SECRETKEY")) return true;
  const tar = path.join(root, "o.tar");
  return existsSync(tar) && readFileSync(tar, "latin1").includes("SECRETKEY");
}

const command = (form: (typeof FORMS)[number], read: string) => form.form(form.ends ? read : read);

describe("a runner's {} is every entry under its start folders, links included (#226 round 22)", () => {
  it.skipIf(process.platform === "win32")("refuses every form that reaches the key on disk, in every role, and the table is not vacuous", () => {
    const missed: string[] = [];
    let reached = 0;
    for (const form of FORMS) {
      if (!has(form.program)) continue;
      for (const { read, link } of READS) {
        if (form.ends && !read.endsWith("{}")) continue;
        const words = command(form, form.program === "fd" && !form.ends ? read : read);
        const root = project(link);
        for (const [role, ctx] of contexts(root)) {
          const d = decidePermission("Bash", { command: words }, ctx, config);
          if (d.allow) missed.push(`${role}: ${words}`);
        }
        if (reaches(words, project(link))) reached++;
      }
    }
    expect(missed).toEqual([]);
    expect(reached, "forms that reach the key on disk").toBeGreaterThan(10);
  });

  it.skipIf(process.platform === "win32")("allows the same forms over a folder with no link", () => {
    const refused: string[] = [];
    for (const form of FORMS) {
      for (const read of ["cat {}", "wc -l {}"]) {
        const words = command(form, read);
        if (words.startsWith("find . ") || words.startsWith("find -exec")) continue;
        const root = project("none");
        for (const [role, ctx] of contexts(root)) {
          const d = decidePermission("Bash", { command: words }, ctx, config);
          if (!d.allow) refused.push(`${role}: ${words}: ${d.reason}`);
        }
      }
    }
    expect(refused).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses, in the hook, a write through {} to a link to .claude or ROADMAP.md", () => {
    const root = project("none");
    symlinkSync("../../../.claude", path.join(root, "out", "a", "b", "cl"));
    symlinkSync("../../../ROADMAP.md", path.join(root, "out", "a", "b", "rm"));
    const writes = ["find out -exec cp a.md {} \;", "find out -exec cp a.md {}/settings.json \;", "find out -execdir tee {} \;", "fd . out -x cp a.md", "fd . out -x cp a.md {}/settings.json", "fd . out -X sed -i s/a/b/"];
    for (const words of writes) for (const kind of ["orchestrator", "worker"] as const) expect(shellAuthorityProblem(words, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }), `${kind}: ${words}`).toBeTruthy();
  });

  it("refuses what it can't place: start folders bash may rewrite, fd's other placeholders and where-to-search options, a word that may become {}", () => {
    const root = project("file");
    for (const words of ["find * -exec cat {} +", "find out $D -exec cat {} \;", "fd . out -x cat {//}", "fd --base-directory out . -x cat", "fd . out --exec=cat", "find out -exec cat $X +"]) {
      for (const [role, ctx] of contexts(root)) expect(decidePermission("Bash", { command: words }, ctx, config).allow, `${role}: ${words}`).toBe(false);
    }
  });
});

/** Programs that substitute an operand into a command they run, and how Orchid reads each. */
const SUBSTITUTERS: Record<string, string> = {
  find: "HANDS",
  fd: "HANDS",
  fdfind: "HANDS",
  // Their words come from input Orchid doesn't see (a word it made): the callback refuses each such word.
  xargs: "refused: its words come from its input",
  parallel: "refused: no list allows it, and its words come from its input or after :::",
};

describe("every runner that substitutes an operand goes through the one model (#226 round 22)", () => {
  it("lists each in HANDS or refuses it for another reason, shown by a refusal", () => {
    for (const [program, how] of Object.entries(SUBSTITUTERS)) {
      if (how === "HANDS") expect(Object.hasOwn(HANDS, program), program).toBe(true);
      else {
        const root = project("file");
        const d = decidePermission("Bash", { command: `find out | ${program} -I{} cat {}` }, { root, cwd: root }, config);
        expect(d.allow, program).toBe(false);
      }
    }
    expect(Object.keys(HANDS).every((p) => SUBSTITUTERS[p] === "HANDS")).toBe(true);
  });

  it("tests for {} only in writes.ts (holdsEach), and the callback asks HANDS for every command it visits", () => {
    const root = path.join(import.meta.dirname, "..", "..");
    const found: string[] = [];
    for (const dir of ["src/authority", "src/supervisor", "src/shell"]) {
      for (const f of readdirSync(path.join(root, dir)).filter((n) => n.endsWith(".ts"))) {
        const file = `${dir}/${f}`;
        if (file === "src/authority/writes.ts") continue;
        readFileSync(path.join(root, file), "utf8").split("\n").forEach((l, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
          // JSON's empty object, read or written, is no runner's word.
          if (/(\?\?|:) "\{\}"/.test(l)) return;
          if (/"\{\}"|'\{\}'|`\{\}`|includes\("\{\}"\)/.test(l)) found.push(`${file}:${i + 1}: ${l.trim()}`);
        });
      }
    }
    expect(found).toEqual([]);
    expect(readFileSync(path.join(root, "src/supervisor/permissions.ts"), "utf8")).toMatch(/handedProblem\(name, words, srcs, dynamic, dirs\);/);
  });
});
