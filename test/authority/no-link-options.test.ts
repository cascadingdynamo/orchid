import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { NO_LINK_OPTIONS, onlyNoLinkOptions } from "../../src/authority/writes.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { fileIdentity } from "../../src/fs/identity.js";
import { optionTable } from "../../src/shell/options.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#226 round 17, #317 class 1): a copy, move or rsync counts as making no link only when every
 * option it carries is on its program's allowlist (writes.ts NO_LINK_OPTIONS). Round 17 read "plain
 * cp makes no link" by leaving out the options known to make one, and missed `cp -s`, which makes a
 * link from a plain file. Here, table-driven, per program:
 * - every option on the allowlist is run for real, against sources that are links and folders and a
 *   target that already holds a link, and makes no new link (symbolic or hard);
 * - every other option the program's table knows, every letter, abbreviations and clusters fall back
 *   to the cautious rule;
 * - every link-making option is refused in a link-then-write probe, by the hook and the callback.
 */
const PROGRAMS = ["cp", "mv", "rsync"] as const;
type Program = (typeof PROGRAMS)[number];

const args = (words: string[]) => words.map((text) => ({ text, source: text }));

/** The words that give an option its value, when it takes one (the value is harmless: no link, a folder of the scratch tree). */
const VALUES: Record<string, string> = {
  "-t": "out", "--target-directory": "out", "--sparse": "auto", "--reflink": "auto", "--no-preserve": "mode", "--exclude": "nothing", "--include": "nothing",
};

/** The command line that runs `option` for real in the scratch tree. */
function line(program: Program, option: string): string[] {
  const value = VALUES[option];
  const opt = value === undefined ? [option] : option.startsWith("--") ? [`${option}=${value}`] : [option, value];
  // mv's rule is for plain sources only (a move takes a link it moves with it): it moves plain files.
  const sources = program === "mv" ? ["f", "f2"] : ["f", "lk", "dl", "d"];
  if (option === "-t" || option === "--target-directory") return [program, ...opt, ...sources];
  if (option === "-T" || option === "--no-target-directory") return [program, ...opt, "f", "out/f"];
  return [program, ...opt, ...sources, "out/"];
}

/** A scratch tree: plain files, links to a file and to a folder, a folder holding a link, and a target folder that already holds links where sources land. */
function scratch(): string {
  const root = tempDir();
  mkdirSync(path.join(root, "d"));
  mkdirSync(path.join(root, "out"));
  mkdirSync(path.join(root, "elsewhere"));
  for (const f of ["f", "f2", "d/g", "elsewhere/e"]) writeFileSync(path.join(root, f), `${f}\n`);
  symlinkSync("f", path.join(root, "lk"));
  symlinkSync("d", path.join(root, "dl"));
  symlinkSync("g", path.join(root, "d/gl"));
  symlinkSync("../elsewhere/e", path.join(root, "out/f"));
  symlinkSync("../elsewhere", path.join(root, "out/d"));
  return root;
}

/** Every link in the tree: a symbolic link with where it leads, a file with more than one name with its identity (src/fs/identity.ts). */
function links(root: string): Set<string> {
  const out = new Set<string>();
  const visit = (rel: string) => {
    const st = lstatSync(path.join(root, rel));
    if (st.isSymbolicLink()) out.add(`${rel} -> ${readlinkSync(path.join(root, rel))}`);
    else if (st.isDirectory()) for (const name of readdirSync(path.join(root, rel))) visit(path.join(rel, name));
    else if (st.nlink > 1) out.add(`${rel} #${fileIdentity(path.join(root, rel), { lstat: true }) ?? "?"}`);
  };
  for (const name of readdirSync(root)) visit(name);
  return out;
}

/** The links running `words` in a fresh scratch tree made that were not there before. */
function madeLinks(words: string[]): string[] {
  const root = scratch();
  const before = links(root);
  spawnSync(words[0]!, words.slice(1), { cwd: root, timeout: 10_000, stdio: "ignore", env: { ...process.env, HOME: root, RSYNC_RSH: "false" } });
  return [...links(root)].filter((l) => !before.has(l));
}

const installed = (program: string) => process.platform !== "win32" && spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;

/** Options that make a link from what they copy or move, for the link-then-write probe and the harness's own check. */
const LINK_MAKING: Record<Program, string[]> = {
  cp: ["-s", "--symbolic-link", "--sym", "-vs", "-sf", "-rs", "-s --", "-l", "--link", "-a", "-d", "-P", "-R", "-r", "--preserve=links", "--archive", "-b", "--backup", "-c"],
  mv: ["-b", "--backup", "--exchange", "-S .x", "--suffix=.x"],
  rsync: ["-l", "-a", "--links", "-H", "--hard-links", "--link-dest=dist", "--copy-links", "-L", "-K", "--keep-dirlinks", "-k", "--copy-dirlinks", "--copy-unsafe-links", "--safe-links", "-b", "-R", "-avz"],
};

const config: OrchidConfig = { ...DEFAULT_CONFIG, workerBash: [...DEFAULT_CONFIG.workerBash, "cp", "mv", "rsync", "ln", "tee"], orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, "cp", "mv", "rsync", "ln", "tee"] };

function project(): string {
  const p = tempDir();
  for (const dir of [".claude", "dist", "out"]) mkdirSync(path.join(p, dir));
  for (const f of [".claude/settings.json", "ROADMAP.md", "a.md", "b.md", "dist/settings.json"]) writeFileSync(path.join(p, f), `${f}\n`);
  return p;
}

const contexts = (p: string): [("orchestrator" | "worker"), PermissionContext][] => [
  ["orchestrator", { root: p, cwd: p }],
  ["worker", { agentId: "w", worktree: p, root: p, cwd: p }],
];

/** The link-then-write probe: `program option` makes a link to a protected file (or, for mv, from a.md), and a later command writes through it. */
const probe = (program: Program | "ln", option: string) => (program === "mv" ? `mv ${option} a.md r && cp b.md r` : `${program} ${option} .claude/settings.json r && cp a.md r`);

describe("a copy, move or rsync makes no link only with options on its allowlist (#226 round 17, #317 class 1)", () => {
  it("lists an allowlist for every program whose links the line rule reads", () => {
    expect(Object.keys(NO_LINK_OPTIONS).sort()).toEqual([...PROGRAMS].sort());
    for (const program of PROGRAMS) expect(NO_LINK_OPTIONS[program].length, program).toBeGreaterThan(5);
  });

  for (const program of PROGRAMS) {
    it.skipIf(!installed(program))(`${program}: every option on the allowlist, run for real, makes no new link`, () => {
      // The harness sees a link when one is made: each link-making option does make one here.
      const seen = LINK_MAKING[program].filter((o) => !o.includes("=") && !o.includes(" ") && madeLinks([program, o, ...line(program, "--").slice(2)]).length > 0);
      expect(seen.length, `${program}: the harness sees links`).toBeGreaterThan(0);
      const made: string[] = [];
      for (const option of NO_LINK_OPTIONS[program]) {
        const found = madeLinks(line(program, option));
        if (found.length) made.push(`${option}: ${found.join(", ")}`);
      }
      expect(made).toEqual([]);
    });

    it(`${program}: every option on the allowlist reads as making no link; every other one, an abbreviation or a cluster holding one does not`, () => {
      const allowed = NO_LINK_OPTIONS[program];
      for (const option of allowed) expect(onlyNoLinkOptions(program, args(line(program, option).slice(1))), option).toBe(true);
      const table = optionTable(program)!;
      const longs = [...table.longValued, ...(table.longOptional ?? []), ...(table.long ?? [])];
      const letters = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@"].map((c) => `-${c}`);
      const others = [...longs, ...letters].filter((o) => !allowed.includes(o));
      expect(others.length).toBeGreaterThan(5);
      for (const option of others) {
        const value = table.valued.includes(option.slice(1)) || table.longValued.includes(option) ? ["x"] : [];
        expect(onlyNoLinkOptions(program, args([option, ...value, "a", "b"])), option).toBe(false);
      }
      // Clusters, abbreviations, an unknown option, and words bash may rewrite into any option.
      for (const words of [["-vs"], ["-sv"], ["-fs"], ["-vl"], ["-va"], ["--sym"], ["--s"], ["--li"], ["--no-such-option"], ["-*"], ["*"], ["-v", "--", "-s"]]) {
        const read = onlyNoLinkOptions(program, args([...words, "a", "b"]));
        // `-v -- -s` is -v and a file named -s (after `--` every word is a name): no link.
        if (words.join(" ") === "-v -- -s" && allowed.includes("-v")) expect(read, words.join(" ")).toBe(true);
        else expect(read, `${program} ${words.join(" ")}`).toBe(false);
      }
    });

    it(`${program}: every link-making option is refused in a link-then-write probe, by the hook and the callback`, () => {
      const p = project();
      const passed: string[] = [];
      for (const option of LINK_MAKING[program]) {
        const command = probe(program, option);
        for (const [role, ctx] of contexts(p)) {
          if (shellAuthorityProblem(command, { kind: role, root: p, worktree: role === "worker" ? p : undefined, cwd: p }) === undefined) passed.push(`hook ${role}: ${command}`);
          if (decidePermission("Bash", { command }, ctx, config).allow) passed.push(`callback ${role}: ${command}`);
        }
      }
      expect(passed).toEqual([]);
    });
  }

  it("refuses ln's link-then-write probe, and passes the same probe with an option on the allowlist (no over-refusal)", () => {
    const p = project();
    for (const option of ["-s", "", "-sf", "--symbolic"]) {
      const command = probe("ln", option);
      for (const [role] of contexts(p)) expect(shellAuthorityProblem(command, { kind: role, root: p, worktree: role === "worker" ? p : undefined, cwd: p }), command).toBeTruthy();
    }
    for (const command of [probe("cp", "-v"), probe("cp", "-p"), probe("cp", ""), probe("rsync", "-t"), probe("mv", "-f"), probe("mv", "")]) {
      for (const [role] of contexts(p)) expect(shellAuthorityProblem(command, { kind: role, root: p, worktree: role === "worker" ? p : undefined, cwd: p }), command).toBeUndefined();
    }
  });
});
