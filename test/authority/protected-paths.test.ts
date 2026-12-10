import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { credentialPath, DEFAULT_AGENT_SANDBOX, sandboxPlan } from "../../src/authority/index.js";
import { credentialJudge, credentialPaths } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, pathInCommand, recursiveReader, type PermissionContext } from "../../src/supervisor/permissions.js";
import { braceWords, expandPath, UNKNOWN } from "../../src/shell/walk.js";
import { gnuLong, gnuValue, READ_ONLY, READ_ONLY_NAMES, readOnlyProblem } from "../../src/supervisor/readonly.js";
import { shellWords, tempDir } from "../helpers.js";
import { globEscape } from "../../src/shell/glob.js";

/**
 * #226: the protected paths (credentials, Orchid's private folder and machine state) hold whatever
 * way an agent reaches them: through a symlink on the protected side, a search root above them
 * (Grep, Glob), or a glob word in a command. And what a worker does in its own worktree still runs.
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const supported = { supported: true, missing: [] };

afterEach(() => vi.unstubAllEnvs());

/** Both roles, each sandboxed and in restricted mode, in `place`, judged with `env` as the supervisor's own. */
function contexts(place: string, env?: NodeJS.ProcessEnv): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted, ...(env ? { env } : {}) }]));
}

function expectRefused(tool: string, input: Record<string, unknown>, place: string, env?: NodeJS.ProcessEnv, config: OrchidConfig = DEFAULT_CONFIG) {
  for (const [who, ctx] of contexts(place, env)) {
    const d = decidePermission(tool, input, ctx, config);
    expect(d, `${who} ${tool} ${JSON.stringify(input)}`).toMatchObject({ allow: false });
    expect((d as { reason?: string }).reason, `${who} ${tool} ${JSON.stringify(input)}`).toContain("credentials");
  }
}

function expectAllowed(tool: string, input: Record<string, unknown>, place: string, env?: NodeJS.ProcessEnv) {
  for (const [who, ctx] of contexts(place, env)) expect(decidePermission(tool, input, ctx, DEFAULT_CONFIG), `${who} ${tool} ${JSON.stringify(input)}`).toEqual({ allow: true });
}

/** Read, Grep on its folder, and `cat` in a command: each refused, for both roles in both modes. */
function expectHidden(file: string, env: NodeJS.ProcessEnv, config: OrchidConfig = DEFAULT_CONFIG) {
  const place = tempDir();
  expectRefused("Read", { file_path: file }, place, env, config);
  expectRefused("Grep", { pattern: "x", path: path.dirname(file) }, place, env, config);
  expectRefused("Bash", { command: `cat ${file}` }, place, env, config);
}

describe("a protected path that is a symlink hides where it leads (#226)", () => {
  it.skipIf(!posix)("ORCHID_ACCOUNT_DB in a linked folder: the database in the real folder is hidden too", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "real"));
    symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
    const file = path.join(dir, "real", "account.db");
    writeFileSync(file, "");
    const env = { ...process.env, ORCHID_ACCOUNT_DB: path.join(dir, "link", "account.db") };
    expect(credentialPath(file, [], home, [], env)).toBe(path.join(dir, "link", "account.db"));
    expect(credentialPath(`${file}-wal`, [], home, [], env)).toBe(path.join(dir, "link", "account.db-wal"));
    expectHidden(file, env);
    // The sandbox hides the real file as well as the name the variable gives.
    const root = path.join(tempDir(), "proj");
    mkdirSync(root);
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home, tmp: "/tmp", platform: "linux", support: supported, env });
    expect(plan.settings!.filesystem.denyRead).toEqual(expect.arrayContaining([path.join(dir, "link", "account.db"), file]));
    // Only the database: the rest of the real folder stays readable.
    expect(credentialPath(path.join(dir, "real", "notes.txt"), [], home, [], env)).toBeUndefined();
  });

  it.skipIf(!posix)("a credentials folder linked into a dotfiles checkout is hidden in the checkout", () => {
    const fakeHome = tempDir();
    const dotfiles = path.join(tempDir(), "dotfiles", "gh");
    mkdirSync(dotfiles, { recursive: true });
    writeFileSync(path.join(dotfiles, "hosts.yml"), "");
    mkdirSync(path.join(fakeHome, ".config"));
    symlinkSync(dotfiles, path.join(fakeHome, ".config", "gh"));
    expect(credentialPath(path.join(dotfiles, "hosts.yml"), [], fakeHome)).toBe(path.join(fakeHome, ".config", "gh"));
    // A glob into it, and a search root above it, too.
    expect(credentialPath(path.join(dotfiles, "host*"), [], fakeHome)).toBe(path.join(fakeHome, ".config", "gh"));
    expect(credentialPath(path.join(path.dirname(dotfiles), "*"), [], fakeHome)).toBe(path.join(fakeHome, ".config", "gh"));
    expect(credentialPath(path.join(path.dirname(dotfiles), "readme.md"), [], fakeHome)).toBeUndefined();
  });

  it.skipIf(!posix)("an extraDenyRead entry that is a link, and XDG_STATE_HOME through a link", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "vault"));
    symlinkSync(path.join(dir, "vault"), path.join(dir, "vault-link"));
    const config = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, extraDenyRead: [path.join(dir, "vault-link")] } };
    expectHidden(path.join(dir, "vault", "key.pem"), { ...process.env }, config);
    const state = tempDir();
    mkdirSync(path.join(state, "orchid"));
    symlinkSync(state, path.join(dir, "state-link"));
    const env = { ...process.env, XDG_STATE_HOME: path.join(dir, "state-link") };
    expectHidden(path.join(state, "orchid", "jobs.db"), env);
  });
});

describe("the supervisor's own environment names what is hidden (#221, #226)", () => {
  it("a context.env that differs from process.env: the files it names are hidden, and only by it", () => {
    vi.stubEnv("ORCHID_JOBS_DB", "");
    vi.stubEnv("ORCHID_ACCOUNT_DB", "");
    const q = path.join(tempDir(), "q");
    mkdirSync(q);
    const env = { ...process.env, ORCHID_JOBS_DB: path.join(q, "jobs.db"), ORCHID_ACCOUNT_DB: path.join(q, "acct", "account.db") };
    // The update, keeper and update-check files follow the job queue out of the state folder.
    expect(credentialPaths(env)).toEqual(expect.arrayContaining(["jobs.db", "jobs.db-wal", "update.json", "daemon.json", "update-check.json", "update-stale"].map((f) => path.join(q, f))));
    for (const f of ["jobs.db", "jobs.db-shm", "update.json", "daemon.json", "update-check.json", path.join("update-stale", "update-x.json"), path.join("acct", "account.db")]) expectHidden(path.join(q, f), env);
    // This process's environment names none of them: judged by it, they are ordinary files.
    const place = tempDir();
    expect(decidePermission("Read", { file_path: path.join(q, "update.json") }, { root: place, cwd: place }, DEFAULT_CONFIG)).toEqual({ allow: true });
    // A folder beside them stays readable.
    expect(credentialPath(path.join(q, "notes.txt"), [], home, [], env)).toBeUndefined();
  });

  it("context.env wins over a different value in process.env", () => {
    const a = path.join(tempDir(), "a.db");
    const b = path.join(tempDir(), "b.db");
    vi.stubEnv("ORCHID_ACCOUNT_DB", a);
    expectHidden(b, { ...process.env, ORCHID_ACCOUNT_DB: b });
  });
});

describe("Grep and Glob are judged by everything they search (#226)", () => {
  it("refuses a search root that holds a protected path, and a Glob pattern that reaches one", () => {
    const place = tempDir();
    // `/` is the root of the cwd's drive on Windows, which may not hold the home folder: the win32 mock covers `C:\\`.
    for (const p of ["~", home, path.join(home, ".local"), path.join(home, ".local", "state"), path.join(home, ".config"), ...(posix ? ["/"] : [])]) {
      expectRefused("Grep", { pattern: "token", path: p }, place);
      expectRefused("Glob", { pattern: "**/*", path: p }, place);
    }
    for (const pattern of [...(posix ? ["/**", "/*/*/.ssh/*"] : []), `${home}/.ssh/*`, `${home}/.git-credential?`, `${home}/.config/g*/hosts.yml`, "~/.*", `${home}/**/*.yml`]) expectRefused("Glob", { pattern }, place);
    // A relative pattern climbing out of the worktree is judged from where it lands.
    expectRefused("Glob", { pattern: path.relative(place, home) + "/.ss*/*" }, place);
    // Inside a protected folder, as before.
    expectRefused("Grep", { pattern: "x", path: path.join(home, ".ssh") }, place);
  });

  it("still searches the worktree, with or without a path, whatever the pattern", () => {
    const place = tempDir();
    mkdirSync(path.join(place, "src"));
    expectAllowed("Grep", { pattern: ".*token.*" }, place);
    expectAllowed("Grep", { pattern: "x", path: place, glob: "**/*.ts" }, place);
    expectAllowed("Grep", { pattern: "x", path: "src" }, place);
    expectAllowed("Glob", { pattern: "**/*.ts" }, place);
    expectAllowed("Glob", { pattern: "src/**/[a-z]*.{ts,md}" }, place);
    expectAllowed("Glob", { pattern: `${place}/**/*.md` }, place);
    expectAllowed("Glob", { pattern: "*.md", path: place }, place);
    expectAllowed("Read", { file_path: path.join(place, "src", "[id].tsx") }, place);
  });
});

describe("glob words in a command are judged by their literal part (#226)", () => {
  const judge = (p: string) => credentialPath(p);

  it("refuses a glob that may match a protected path, in both roles and both modes", () => {
    const place = tempDir();
    for (const command of [
      "cat ~/.ssh/id_*",
      "cat ~/.ssh/id_rs?",
      "cat ~/.git-credential?",
      "cat ~/.git-credential[s]",
      "cat ~/.config/g*/hosts.yml",
      "cat ~/.*",
      `grep -r token '${home}'/.config/*`,
      "cat < ~/.ssh/id_*",
    ]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused("Bash", { command }, place);
    }
    // $HOME is expanded for this check (judgeBash refuses the `$` word before it, a second line).
    expect(pathInCommand("head -n 5 $HOME/.ss*/id_rsa", place, judge)).toBeDefined();
    // A glob word with no separator, from where the command has moved to (a worker may not cd there at all).
    const cd = `cd '${home}' && cat .git-credential?`;
    expect(pathInCommand(cd, place, judge)).toBeDefined();
    expect((decidePermission("Bash", { command: cd }, { root: place, cwd: place }, DEFAULT_CONFIG) as { reason?: string }).reason).toContain("credentials");
  });

  it("lets a glob in the worktree, or one whose literal part holds no protected path, through", () => {
    const place = tempDir();
    for (const command of ["cat *.md", `cat '${place}'/*.md`, "cat src/*.ts docs/**/*.md", "ls ~/notes*", `ls '${home}'/Projects/*`, "grep -rn 'a.*b' src/", "sed -n '/^export/,/^}/p' a.ts", "find . -name '*.ts'"]) {
      expect(pathInCommand(command, place, judge), command).toBeUndefined();
    }
    for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command: "cat *.md" }, ctx, DEFAULT_CONFIG), `${who} cat *.md`).toEqual({ allow: true });
  });
});

describe("braces, ~name and recursive readers (#226 review)", () => {
  const judge = (p: string) => credentialPath(p, [], home);
  /** A worktree inside the home folder, as on the owner's machine (~/Projects/<proj>-worktrees/w1). */
  function worktreeInHome(): string {
    const wt = path.join(home, "Projects", `p${Math.random().toString(36).slice(2, 8)}-worktrees`, "w1");
    mkdirSync(path.join(wt, "src"), { recursive: true });
    writeFileSync(path.join(wt, "a.md"), "");
    return wt;
  }

  it("expands braces before ~, and judges every alternative, in both roles and both modes", () => {
    const place = worktreeInHome();
    const up = path.relative(path.join(place, "a"), home).split(path.sep).join("/");
    expect(braceWords("{,~/.ssh/}id_rsa")).toEqual(expect.arrayContaining(["id_rsa", "~/.ssh/id_rsa"]));
    expect(braceWords("x{1..3}")).toEqual(["x*"]);
    expect(braceWords("${HOME}")).toEqual(["${HOME}"]);
    for (const command of [
      "cat {,~/.ssh/}id_rsa",
      "cat {~/.ssh/id_rsa,a.md}",
      "cat ~/{.ssh,x}/id_rsa",
      `cat a{.md,/${up}/.ssh/id_rsa}`,
      `cat /{x,${home.slice(1)}}/.ssh/id_rsa`,
      "cat < {~/.ssh/id_rsa,}",
    ]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused("Bash", { command }, place);
    }
    // Past the brace cap: refused for what it is (round 7), not as a credential.
    const many = "cat {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}/x";
    expect(pathInCommand(many, place, judge)).toBeDefined();
    for (const ctx of [{ root: place, cwd: place }, { agentId: "w", worktree: place, root: place, cwd: place }]) {
      expect((decidePermission("Bash", { command: many }, ctx, DEFAULT_CONFIG) as { reason: string }).reason).toContain("expands to more than 64 paths");
    }
    for (const pattern of [`{src,${path.relative(place, home)}/.ssh}/*`, `{a,${home}/.ssh}/*`, "{a,~/.ssh}/*"]) expectRefused("Glob", { pattern }, place);
    expectAllowed("Glob", { pattern: "{src,docs}/**/*.{ts,md}" }, place);
    expect(pathInCommand("cat {a,b}.md src/{x,y}.ts", place, judge)).toBeUndefined();
  });

  it("expands ~name to that user's home, and refuses a ~name whose home it cannot find", () => {
    const place = worktreeInHome();
    const me = os.userInfo().username;
    expect(expandPath(place, `~${me}/.ssh`)).toBe(path.join(home, ".ssh"));
    expect(expandPath(place, "~no-such-user-226/x")).toBe(UNKNOWN);
    for (const command of [`cat ~${me}/.ssh/id_rsa`, "cat ~no-such-user-226/.ssh/id_rsa", "cat ~+/x", "cat {a,~no-such-user-226}/x"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused("Bash", { command }, place);
    }
  });

  it("judges the folders a recursive reader is given as search roots", () => {
    const place = worktreeInHome();
    for (const command of [
      "grep -r token ~",
      "grep token ~/.config",
      "grep --recursive token ~/.local",
      "grep -rn token ~/.config",
      "rg token ~/.config",
      "rg token ~",
      "find ~ -name hosts.yml",
      "du -sh ~/.config",
      "ls -R ~",
      `ls -laR '${home}'`,
    ]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused("Bash", { command }, place);
    }
    // Where a recursive reader runs with no folder: the folder it is in.
    expect(pathInCommand(`cd '${home}' && rg token`, place, judge)).toBeDefined();
    expect((decidePermission("Bash", { command: `cd '${home}' && grep -r token` }, { root: place, cwd: place }, DEFAULT_CONFIG) as { reason?: string }).reason).toContain("credentials");
    // tar, cp, rsync and zip read folders whole too (not allowed by default, but a configured list may allow them).
    for (const words of [["tar", "czf", "x.tgz", "~"], ["cp", "-r", "~/.config", "x"], ["cp", "-a", "a", "b"], ["rsync", "-av", "a", "b"], ["zip", "-r", "x.zip", "a"], ["grep", "-n", "x", "a"]]) expect(recursiveReader(words), words.join(" ")).toBe(true);
    for (const words of [["ls", "-la"], ["cp", "a", "b"], ["cat", "-r"]]) expect(recursiveReader(words), words.join(" ")).toBe(false);
    expect(pathInCommand("cp -r ~/.config x", place, judge)).toBeDefined();
  });

  it("keeps what a worker does in its worktree inside the home folder allowed", () => {
    const place = worktreeInHome();
    expectAllowed("Grep", { pattern: "x" }, place);
    expectAllowed("Grep", { pattern: "x", path: "src" }, place);
    expectAllowed("Grep", { pattern: "x", path: "~/Projects" }, place);
    expectAllowed("Glob", { pattern: "**/*.ts" }, place);
    for (const command of ["cat *.md", "ls src/*", "rg foo", "rg foo src", "ls ~/Projects/*", "grep 'foo.*' a.md", "git log -- '*.ts'", "grep -rn foo src", "grep -r foo .", "find src -name '*.ts'", "du -sh src"]) {
      expect(pathInCommand(command, place, judge), command).toBeUndefined();
    }
    for (const command of ["cat *.md", "ls src/*", "grep 'foo.*' a.md", "git log -- '*.ts'", "grep -rn foo src"]) expectAllowed("Bash", { command }, place);
  });

  it.skipIf(!posix)("refuses a read through a symlink the agent made in its worktree", () => {
    const place = worktreeInHome();
    symlinkSync(path.join(home, ".ssh"), path.join(place, "sshlink"));
    symlinkSync(path.join(place, "sshlink"), path.join(place, "chain"));
    symlinkSync(home, path.join(place, "homelink"));
    expectRefused("Read", { file_path: "sshlink/id_rsa" }, place);
    expectRefused("Read", { file_path: path.join(place, "chain", "id_rsa") }, place);
    expectRefused("Grep", { pattern: "x", path: "homelink" }, place);
    expectRefused("Glob", { pattern: "homelink/.*/*" }, place);
    for (const command of ["cat sshlink/id_rsa", "cat chain/id_rsa", "cat homelink/.ssh/id_rsa", "rg token homelink", "cat sshlink/*"]) expectRefused("Bash", { command }, place);
  });
});

describe("every read-only program declares whether it recurses (#226 re-review)", () => {
  const judge = (p: string) => credentialPath(p, [], home);

  it("refuses each recursing read-only program over the home folder, with each of its recursion options", () => {
    const place = tempDir();
    // One judge for the whole loop: the protected paths are resolved once, as for one command.
    const judge = credentialJudge([], home);
    let checked = 0;
    for (const name of READ_ONLY_NAMES) {
      const r = READ_ONLY[name]!.recurses;
      if (r === "never") continue;
      // Each option as written, bundled, and as GNU abbreviates its name and its value (#226 round 3).
      const flags =
        r === "always"
          ? [""]
          : [
              ...[...r.short].flatMap((c) => [`-${c}`, `-n${c}`]),
              ...r.long.flatMap((l) => [l, l.slice(0, 5)]),
              ...(r.valued ?? []).flatMap((v) =>
                v.values.flatMap((value) => [
                  `${v.long}=${value}`,
                  `${v.long} ${value}`,
                  `${v.long.slice(0, 5)}=${value.slice(0, 3)}`,
                  `${v.long.slice(0, 5)} ${value.slice(0, 3)}`,
                  ...(v.short ? [`-${v.short} ${value}`, `-${v.short}${value}`, `-${v.short}${value.slice(0, 3)}`, `-n${v.short} ${value.slice(0, 3)}`] : []),
                ]),
              ),
            ];
      for (const flag of flags) {
        // grep's and rg's first operand is their pattern, not a path (#226 round 6): give them one first.
        const pattern = ["grep", "egrep", "fgrep", "rg"].includes(name) ? " x" : "";
        const [home_, config] = [`${name} ${flag}${pattern} ~`.replace(/\s+/g, " "), `${name} ${flag}${pattern} ~/.config x`.replace(/\s+/g, " ")];
        for (const command of [home_, config]) expect(pathInCommand(command, place, judge), command).toBeDefined();
        // The whole decision in all four contexts once per option (each walks the disk; Windows CI is slow at it).
        expectRefused("Bash", { command: home_ }, place);
        checked++;
      }
    }
    // grep, egrep, fgrep, rg, find and du (always), ls -R and diff -r with each spelling.
    expect(checked).toBeGreaterThanOrEqual(14);
  });

  it("refuses diff -r over a folder that holds credentials, bundled or long", () => {
    const place = tempDir();
    for (const command of ["diff -r ~/.config cfg", "diff -rq ~/.config cfg", "diff --recursive ~/.config cfg", "diff -qr cfg ~", "diff --recursive=x ~ cfg"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
    }
    for (const command of ["diff -r ~/.config cfg", "diff -rq ~/.config cfg", "diff --recursive ~/.config cfg"]) expectRefused("Bash", { command }, place);
    // Comparing two files, or folders in the worktree without following their links, still runs.
    for (const command of ["diff a.md b.md", "diff -r --no-dereference src docs", "diff -u a b"]) expect(pathInCommand(command, place, judge), command).toBeUndefined();
    expectAllowed("Bash", { command: "diff -r --no-dereference src docs" }, place);
  });

  it("covers the programs a configured list may allow, and refuses file lists Orchid cannot see", () => {
    const place = tempDir();
    for (const command of ["git diff --no-index ~/.config x", "git grep --no-index token", "tree ~", "cp -a ~/.config x"]) {
      expect(pathInCommand(command.includes("grep --no-index") ? `cd '${home}' && ${command}` : command, place, judge), command).toBeDefined();
    }
    // git diff reads the tracked files of its work tree (round 7): judged as everything under it; git log reads none.
    expect(recursiveReader(["git", "diff", "a", "b"])).toBe(true);
    expect(recursiveReader(["git", "log", "-p"])).toBe(false);
    for (const words of [["wc", "--files0-from=list"], ["wc", "--files0", "list"], ["wc", "--f=list"], ["du", "--files0-from", "list"], ["sort", "--files0-from=list"]]) {
      expect(readOnlyProblem(words), words.join(" ")).toBeTruthy();
    }
    expect(readOnlyProblem(["wc", "-l", "a"])).toBeUndefined();
  });
});

describe("GNU abbreviations and jq's program text (#226 round 3)", () => {
  const judge = (p: string) => credentialPath(p, [], home);

  it("refuses grep's --directories in every spelling GNU reads, and judges grep over the home folder in any case", () => {
    const place = tempDir();
    for (const command of ["grep --dir=recurse x ~", "grep --direc=rec x ~", "grep --directories=rec x ~", "grep --dir rec x ~", "grep -d rec x ~", "grep -drec x ~", "grep -nd rec x ~", "grep --recur x ~"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expect(readOnlyProblem(command.split(" ")), command).toBeTruthy();
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG).allow, `${who} ${command}`).toBe(false);
    }
    // grep counts as recursing whatever its options (#226 round 5: ugrep reads a folder it is given).
    for (const words of [["grep", "--directories=skip", "x"], ["grep", "-d", "read", "x"], ["grep", "-dskip", "x"]]) expect(recursiveReader(words), words.join(" ")).toBe(true);
    expect(gnuLong("--dir", "--directories")).toBe(true);
    expect(gnuLong("--", "--directories")).toBe(false);
    expect(gnuValue("rec", ["recurse"])).toBe(true);
    expect(gnuValue("", ["recurse"])).toBe(false);
  });

  it("refuses jq's library path, module imports, a program from a file, and the environment", () => {
    const place = tempDir();
    for (const command of [
      `jq -n -L ~ 'import ".docker/config" as $c; $c'`,
      `jq -n --library-path / 'import "home/me/.docker/config" as $c; $c'`,
      `jq -n -L~/.config 'import "gcloud/x" as $c; $c'`,
      `jq -nL ~ '$c'`,
      `jq --lib ~ -n '1'`,
      `jq -n 'include "x"; 1'`,
      `jq -n 'import "x" as $c; $c'`,
      "jq -n env",
      "jq -n '$ENV.HOME'",
      "jq -f prog.jq a.json",
      "jq --from-file prog.jq a.json",
    ]) expect(readOnlyProblem(command.match(/'[^']*'|\S+/g)!.map((w) => w.replace(/^'|'$/g, ""))), command).toBeTruthy();
    for (const command of [`jq -n -L ~ 'import ".docker/config" as $c; $c'`, "jq -n env"]) {
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG).allow, `${who} ${command}`).toBe(false);
    }
    // Ordinary jq still runs, also on a file named env.json and with --arg values that say env.
    for (const command of ["jq .a f.json", "jq -r '.[] | .name' env.json", "jq --arg k env -n '$k'", "jq --indent 2 ."]) expect(readOnlyProblem(...shellWords(command)), command).toBeUndefined();
  });
});

describe("jq takes only the options it is known to read, and awk and sed cannot reach a file (#226 round 4)", () => {
  const words = (command: string) => command.match(/'[^']*'|\S+/g)!.map((w) => w.replace(/^'|'$/g, ""));
  const ro = (command: string) => {
    const raw = command.match(/'[^']*'|\S+/g)!;
    return readOnlyProblem(words(command), raw.map((w) => (/^'.*'$/s.test(w) ? globEscape(w.slice(1, -1)) : w)));
  };

  it("finds jq's program wherever it is, and refuses what it would load or print from outside", () => {
    for (const command of [
      // Not the first word: after --arg-like options and their values, after --args, after --.
      `jq -n --arg k v 'import "x" as $c; $c'`,
      `jq --argjson k 1 --slurpfile s a.json --rawfile r b.txt -n 'include "x"; 1'`,
      `jq --indent 2 -n --args 'env' a b`,
      `jq -n -- '$ENV'`,
      // jq 1.6 reads `$ ENV` (with a space or a comment between) as $ENV.
      "jq -n '$ ENV'",
      "jq -n '$ # c\nENV'",
      // modulemeta loads a module from the library path, and a parse error prints its lines.
      `jq -n '"x" | modulemeta'`,
      // jq 1.6 and 1.7 skip a lone "-", so the next word is the program.
      `jq - 'import "x" as $c; $c'`,
      // Options jq does not list, or that read a file Orchid does not see: refused, not skipped.
      `jq --argfile k a.json --run-tests t.txt`,
      "jq --run-tests t.txt",
      `jq --unknown 'import "x" as $c; $c'`,
      "jq -nX .",
      "jq --library-path=/x .",
      "jq -Lx .",
    ]) expect(ro(command), command).toBeTruthy();
    // $__loc__, input_filename and getpath print where the program is and the data it was given; nothing else.
    for (const command of [
      "jq -n '$__loc__'",
      "jq 'input_filename' a.json",
      `jq 'getpath(["a","b"])' a.json`,
      "jq -n --arg k v '$k'",
      "jq -rc --tab --seq -S '.environment' env.json",
      "jq --raw-output0 --stream -e .a f.json",
      "jq --argfile k a.json -n '$k'",
      "jq -n --args '$ARGS' import env",
    ]) expect(readOnlyProblem(...shellWords(command)), command).toBeUndefined();
  });

  it("judges the file --rawfile, --slurpfile and --argfile read like any other operand", () => {
    const place = tempDir();
    for (const option of ["--rawfile", "--slurpfile", "--argfile"]) expectRefused("Bash", { command: `jq -n ${option} k ~/.ssh/id_rsa '$k'` }, place);
  });

  it("refuses every sed command and flag that reads, writes or runs, and every option it does not list", () => {
    // Read as sed reads it, not split at every ';': GNU sed skips a / inside a regex's brackets, so
    // `/[/p;s/]/w ../p` is one address and a w command that writes ../p. A bracket holding / is refused.
    for (const script of ["r /etc/passwd", "1r x", "R x", "w out", "W out", "e", "1e id", "s/a/b/e", "s/a/b/w out", "s/a/b/gw out", "F", "1v", "$!N;w x", "s/a/b/;e id", "/x/r f", "y/a/b/", "a text", "{p}", "s|a|b|w out", "/[/p;s/]/w ../p", "s/[/]/x/p", "/[\\/]/p", "/[a/p", "s/[[:a/]]/x/p", "1", "q5", "l 5", "p # c", "s/a/b\\\n/"]) {
      expect(readOnlyProblem(["sed", "-n", script, "f"]), script).toBeTruthy();
      expect(readOnlyProblem(["sed", "-n", "-e", "p", "-e", script, "f"]), script).toBeTruthy();
    }
    for (const args of [["-i", "p", "f"], ["--in-place", "p", "f"], ["-f", "s.sed", "f"], ["--file=s.sed", "f"], ["-n", "--follow-symlinks", "p", "f"], ["-E", "-z", "-c", "p"]]) {
      expect(readOnlyProblem(["sed", ...args]), args.join(" ")).toBeTruthy();
    }
    // Quoted, as an agent writes them: each word is as written (a plain string would read `$=` as a variable).
    for (const args of [["-n", "1,80p", "f"], ["-n", "/a/,/b/p", "f"], ["s/a/b/g", "f"], ["-n", "$=", "f"], ["-n", "s/a;b/c/p", "f"], ["-nE", "s/[[:alpha:]]+;/x/gp", "f"], ["-n", "/[^]a]/Ip; 3,+2 !p", "f"], ["-n", "-e", "1p", "-e", "0~4N;/x/,$d", "f"]]) {
      expect(readOnlyProblem(["sed", ...args], ["sed", ...args].map(globEscape)), args.join(" ")).toBeUndefined();
    }
  });

  it("refuses awk in every spelling: getline, system(), pipes and ENVIRON cannot be checked", () => {
    for (const name of ["awk", "gawk", "mawk", "nawk", "busybox"]) {
      expect(readOnlyProblem([name, "{print}", "f"]), name).toBeNull();
      expect(Object.hasOwn(READ_ONLY, name), name).toBe(false);
      for (const [who, ctx] of contexts(tempDir())) expect(decidePermission("Bash", { command: `${name} '{print}' f` }, ctx, DEFAULT_CONFIG).allow, `${who} ${name}`).toBe(false);
    }
  });
});
