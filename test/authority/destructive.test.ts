import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { destructiveCommand, gitWorkState, type WorkState } from "../../src/authority/index.js";
import { backupNow, snapshotChanges } from "../../src/backup/index.js";
import { addWorktree, bashPath, git, onCleanup, shq, tempDir, tempRepo, rootLedger } from "../helpers.js";

// Not a one-letter folder: Windows' Bash reads /p as drive P:.
const root = "/work/proj";
const wt = "/work/proj-worktrees/w1";
function state(over: Partial<WorkState> = {}): WorkState {
  return { changed: [], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1", ...over };
}
const worker = (command: string, s = state()) => destructiveCommand(command, { root, worktree: wt, cwd: wt, base: "main", state: s, tmp: "/tmp" });
const orchestrator = (command: string, s = state()) => destructiveCommand(command, { root, cwd: root, base: "main", state: s, tmp: "/tmp" });

/**
 * No snapshot, so Orchid can't tell what holds work ({ path: "*" }): the class is a check that reads
 * the list and takes "I don't know" for "nothing" (#708). One sample at least for every kind the file knows.
 */
describe("an unknown state never reads as nothing to lose (#708)", () => {
  const SAMPLES: Record<string, string[]> = {
    rm: ["rm a.txt", "rm -rf d", "rm -- a.txt"], rmdir: ["rmdir d"], unlink: ["unlink a.txt"], shred: ["shred a.txt"], truncate: ["truncate -s 0 a.txt"],
    find: ["find d -delete"], rsync: ["rsync -a --delete e/ d/"],
    mv: ["mv b.txt a.txt", "mv b.txt d/"], cp: ["cp b.txt a.txt", "cp b.txt d/", "cp b.txt d"],
    ">": ["echo x > a.txt", "echo x >| a.txt", "echo x &> a.txt"],
    "git rm": ["git rm a.txt"], "git clean": ["git clean -f", "git clean -f a.txt", "git clean -fdx"],
    "git reset": ["git reset --hard", "git reset --merge", "git reset --keep HEAD"],
    "git checkout": ["git checkout -- a.txt", "git checkout -- .", "git checkout HEAD -- a.txt", "git checkout -f", "git checkout a.txt", "git checkout HEAD a.txt", "git checkout -- ':/a.txt'"],
    "git restore": ["git restore a.txt", "git restore --staged --worktree a.txt", "git restore '*.txt'"],
    "git switch": ["git switch -f main", "git switch --discard-changes main"],
    "git stash": ["git stash drop", "git stash clear"], "git worktree": ["git worktree prune"],
    "git commit": ["git commit --amend"], "git rebase": ["git rebase main"], "git filter-repo": ["git filter-repo --path x"], "git filter-branch": ["git filter-branch"],
    "git branch": ["git branch -D x"], "git tag": ["git tag -d v1"], "git reflog": ["git reflog expire --all"], "git gc": ["git gc --prune=now"], "git prune": ["git prune"],
    "git update-ref": ["git update-ref -d refs/heads/x"], "git replace": ["git replace a b"], "git notes": ["git notes remove"], "git push": ["git push -f"],
  };
  const repo = () => {
    const root = tempRepo();
    const place = addWorktree(root, "w1");
    for (const f of ["a.txt", "b.txt", "d/b.txt", "e/c.txt"]) {
      mkdirSync(path.dirname(path.join(place, f)), { recursive: true });
      writeFileSync(path.join(place, f), "x\n");
    }
    mkdirSync(path.join(place, "empty"));
    return { root, place };
  };
  const judge = (at: { root: string; place: string }, command: string, changed: WorkState["changed"], unlisted?: () => boolean) =>
    destructiveCommand(command, { root: at.root, worktree: at.place, cwd: at.place, base: "main", state: state({ changed, hasStash: () => true }), tmp: "/nowhere", ...(unlisted ? { unlisted } : {}) });
  const UNKNOWN_STATE: WorkState["changed"] = [{ path: "*", status: "A" }];

  it("every kind of loss the file knows asks, whoever runs it, so the refusal for a failed snapshot is reached", () => {
    const source = readFileSync(path.resolve("src/authority/destructive.ts"), "utf8");
    const git = source.slice(source.indexOf("function gitVerdicts("), source.indexOf("export function destructiveCommand("));
    const known = [...[...git.matchAll(/^ {4}case "([\w-]+)":/gm)].map((m) => `git ${m[1]}`), ...[.../const DELETERS = new Set\(\[(.+?)\]\)/.exec(source)![1]!.matchAll(/"([\w-]+)"/g)].map((m) => m[1]!), ">"];
    expect(known.length).toBeGreaterThan(25);
    expect(known.filter((k) => !SAMPLES[k]), "kinds with no sample here").toEqual([]);
    const at = repo();
    for (const command of Object.values(SAMPLES).flat()) for (const unlisted of [undefined, () => false, () => true]) {
      const v = judge(at, command, UNKNOWN_STATE, unlisted);
      expect(v?.class === "ask" ? v.lost.length > 0 : v?.class === "never", `${command}: ${JSON.stringify(v)}`).toBe(true);
    }
  });

  it("what loses nothing whatever the state stays free: a new file, an append, an unstage, a branch switch that keeps changes", () => {
    const at = repo();
    for (const command of ["echo x > new.txt", "echo x >> a.txt", "mv b.txt new.txt", "cp b.txt new.txt", "cp b.txt empty/", "git restore --staged a.txt", "git checkout main", "git checkout -b empty", "git switch main", "git clean -n", "git reset", "git stash", "rm -rf /nowhere/x"])
      expect(judge(at, command, UNKNOWN_STATE), command).toBeUndefined();
  });

  it("known and clean, the same discards are free; known and changed, only what they take counts", () => {
    const at = repo();
    const discards = ["git checkout", "git restore", "git switch"].flatMap((k) => SAMPLES[k]!).concat("git reset --hard", "git clean -f", "mv b.txt a.txt", "cp b.txt a.txt", "echo x > a.txt");
    for (const command of discards) expect(judge(at, command, []), command).toBeUndefined();
    const changed: WorkState["changed"] = [{ path: "a.txt", status: "M" }, { path: "d/b.txt", status: "M" }, { path: "n.tmp", status: "A" }];
    const lost = (command: string) => (judge(at, command, changed) as { lost?: string[] } | undefined)?.lost;
    for (const command of ["git checkout a.txt", "git checkout HEAD a.txt", "git checkout -- a.txt", "git checkout -- :/a.txt", "cd d && git checkout ../a.txt"]) expect(lost(command), command).toEqual(["a.txt (uncommitted changes)"]);
    // A pattern is not worked out: it may take any changed file.
    for (const command of ["git checkout .", "git checkout -- :/", "git restore '*.txt'", "git restore 'a.*'"]) expect(lost(command), command).toEqual(["a.txt (uncommitted changes)", "d/b.txt (uncommitted changes)"]);
    expect(lost("git clean -f '*.tmp'")).toEqual(["n.tmp (never committed)"]);
    for (const command of ["git checkout b.txt", "git checkout main", "git checkout -b d", "git restore docs", "git clean -f logs"]) expect(lost(command), command).toBeUndefined();
  });
});

describe("destructive commands: permanent deletion", () => {
  it("asks before deleting a new file that was never committed", () => {
    const v = worker("rm notes.md", state({ changed: [{ path: "notes.md", status: "A" }] }));
    expect(v).toMatchObject({ class: "ask", kind: "delete", lost: ["notes.md (never committed)"], ownWork: true });
  });
  it("asks before deleting one whose name starts with a dash, named after `--`", () => {
    for (const command of ["rm -- -notes.txt", "rm -f -- -notes.txt", "rm ./-notes.txt"]) expect(worker(command, state({ changed: [{ path: "-notes.txt", status: "A" }] })), command).toMatchObject({ class: "ask", lost: ["-notes.txt (never committed)"] });
  });
  it("git clean -e names what stays: everything else that was never committed is asked about", () => {
    const s = state({ changed: [{ path: "notes.txt", status: "A" }, { path: "src/a.ts", status: "A" }] });
    for (const command of ["git clean -fd -e build", "git clean -fde build", "git clean -f --exclude build -d", "git clean -fd --exclude=build"]) expect(worker(command, s), command).toMatchObject({ class: "ask", lost: ["notes.txt (never committed)", "src/a.ts (never committed)"] });
    expect(worker("git clean -fd -e build src", s)).toMatchObject({ class: "ask", lost: ["src/a.ts (never committed)"] });
    expect(worker("git clean -fd -e build out", s)).toBeUndefined();
  });
  it("git clean, however its options are written, asks about each file real git deletes, and about none that stays", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w1");
    writeFileSync(path.join(wt, ".gitignore"), ".env\n*.log\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "ignores");
    const open = ["notes.txt", "src/a.ts", "build/o.js", "bin/x", "node/y", "conf/a.txt"];
    const files = [...open, ".env", "conf/.env", "x.log"];
    const s = state({ branch: "w1", changed: open.map((p) => ({ path: p, status: "A" as const })) });
    const read = (options: string) => {
      for (const f of files) (mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }), writeFileSync(path.join(wt, f), "x\n"));
      const v = destructiveCommand(`git clean ${options}`, { root: repo, worktree: wt, cwd: wt, base: "main", tmp: "/nowhere", state: s });
      try {
        execFileSync("git", ["clean", ...options.split(" ").map((w) => w.replaceAll("'", ""))], { cwd: wt, stdio: "ignore" });
      } catch {
        // One git refuses deletes nothing.
      }
      return { asked: v?.class === "ask" ? v.lost.map((l) => l.replace(" (never committed)", "")).sort() : [], gone: files.filter((f) => f !== "x.log" && !existsSync(path.join(wt, f))).sort() };
    };
    const exact = [
      "-fd", "-fdx", "-fd -e build", "-fd --excl build", "-fd --exclude=build", "-fd -ebuild", "-fd -ebin", "-fd -enode", "-fde node", "-fd -e -n", "-fd --exclude -n", "-fd -en", "-fd -e build -e bin", "-fd -ebin src",
      "-fd -e build -- src", "-fdq -enotes.txt", "-d --forc", "-n -fd", "-fd --dry", "-fd -n --no-dry-run", "-fdx -e .env", "-fdx -e.env -e notes.txt", "-fdxe conf", "-fd -- -n", "-evendor -d --force", "-fdx :/", "-fd ./src",
    ];
    for (const options of exact) {
      const { asked, gone } = read(options);
      expect(asked, options).toEqual(gone);
    }
    // git needs no -f where its settings say so, nor to be told which files by hand.
    for (const command of ["git -c clean.requireForce=false clean -d", "git clean -d", "echo 1 | git clean -id"]) expect(worker(command, s), command).toMatchObject({ class: "ask", lost: expect.arrayContaining(["notes.txt (never committed)"]) });
    for (const command of ["git clean -n", "git clean -nd", "git -c clean.requireForce=false clean -dn", "git clean --dry-run -x"]) expect(worker(command, s), command).toBeUndefined();
    const keys = (command: string) => {
      for (const f of files) (mkdirSync(path.dirname(path.join(wt, f)), { recursive: true }), writeFileSync(path.join(wt, f), "x\n"));
      const v = destructiveCommand(command, { root: repo, worktree: wt, cwd: wt, base: "main", tmp: "/nowhere", state: s });
      return v?.class === "ask" ? v.lost.map((l) => l.replace(" (never committed)", "")).sort() : v?.class;
    };
    // The line may change what git ignores or tracks before the clean runs: it is sent back to be run alone.
    for (const command of ["F=.gitignore; echo x >> \"$F\"; git clean -fd", "rm .gitignore && git clean -fd", "rm -f \".git\"ignore && git clean -fd", "sed -i '' d .giti* && git clean -fd", "F=.gitignore; rm \"$F\"; git clean -fd", "git checkout old && git clean -fd", "git checkout list && git clean -fd", "git checkout -b new old && git clean -fd", "git \"checkout\" old && git clean -fd", "git reset --hard HEAD~1; git clean -fdq", "git bisect start HEAD HEAD~2; git clean -fd", "git diff --output=.gitignore; git clean -fd", "git log -p --outp .gitignore; git clean -fd", "git clean -fx conf/.gitignore; git clean -fd conf", "git -c core.excludesFile=/dev/null clean -fd", "git -c core.ignoreCase=false clean -fd", "git config core.excludesFile x; git clean -fd", "for i in 1 2; do git clean -fd; git checkout old; done", "if true; then while true; do git clean -fd; git checkout old; done; fi", "trap 'git clean -fd' EXIT; git checkout old", "git clean -fd & git checkout old", "echo 'a' & git clean -fd & git checkout 'old'", "echo it\\'s & git clean -fd & git checkout old; echo 'x'", "echo $'it\\'s' & git clean -fd & git checkout old; echo 'x'",
      "echo \"$(true)\"; for i in 1 2; do git clean -fd; git checkout \"old\"; done", "echo \"$X\"; for i in 1 2; do git clean -fd; git checkout \"old\"; done", "echo \"${X:-\"a\"}\"; for i in 1 2; do git clean -fd; git checkout \"old\"; done", "echo \"$X\" & git clean -fd & git checkout \"old\"", "git status -s && \\\nfor i in 1 2; do git clean -fd; git checkout old; done",
      "bash -c 'true; for i in 1 2; do git clean -fd; git checkout old; done'", "bash -c \"trap 'git clean -fd' EXIT; git checkout old\"", "eval 'for i in 1 2; do git clean -fd; git checkout old; done'"]) expect(keys(command), command).toBe("never");
    // With -X every file is named already, whatever the line did to the rules.
    for (const command of ["echo '*' > .gitignore && git clean -fdX", "echo '*' >> src/.gitignore; git clean -fdX", "git clean -fdX"]) expect(keys(command), command).toEqual([...open, ".env", "conf/.env"].sort());
    // What puts back the commit it is on, only reads, or comes later changes nothing for it.
    for (const command of ["git checkout -- . && git clean -fd", "git checkout -- src/t.ts && git clean -fd", "git reset --hard && git clean -fd", "git reset -q --hard HEAD; git clean -fd", "git restore . && git clean -fd", "git status && git clean -fd", "git log --oneline -1 && git clean -fd", "git reset -q; git clean -fd", "git reset HEAD && git clean -fd", "git checkout -b new && git clean -fd", "git switch -c new && git clean -fd", "git worktree list; git clean -fd", "cd \"$(git rev-parse --show-toplevel)\" && git clean -fd .", "ls | awk '{print $2}'; git clean -fd", "git -c color.ui=never clean -fd", "git clean -ndx conf; git clean -fd", "git check-ignore conf/.env; git clean -fd", "git checkout -q -b n && git clean -fd", "[[ -n \"$X\" ]] && git clean -fd", "kill \"$PID\"; git clean -fd", "jq '.[0]' package.json; git clean -fd", "git clean -fd && git rm -q f && git commit -m \"cleanup for v2\"", "git clean -fd && git rm -q f && git commit -m \"fix(api): drop load()\"", "git clean -fd && git rm -q f && git commit -m 'Remove t & its docs'", "git clean -fd && git rm -q f && git commit -m \"Remove $X & ${Y}\"", "bash -c 'git status; git clean -fd'", "git config --get user.name; git clean -fd", "cat .gitignore; git clean -fd", "git add x && git commit -qm x && git clean -fd", "git clean -fd && git checkout -b new", "git clean -fd; echo x > .gitignore"]) expect(keys(command), command).toEqual([...open].sort());
    // Another work tree or repository than the folder's own is refused; git's -C is read.
    for (const command of ["git --work-tree=src clean -fd", "git --work-tree src clean -fd", "cd src && git --git-dir=../.git clean -fd"]) expect(keys(command), command).toBe("never");
    // It is held to the folder it runs in.
    for (const command of ["git -C conf clean -fdx .", "git -C conf clean -fdx", "cd conf && git clean -fdx"]) expect(keys(command), command).toEqual(["conf/.env", "conf/a.txt"]);
    // Asking git how it works deletes nothing.
    for (const command of ["git clean -h", "git clean --help"]) expect(keys(command), command).toBeUndefined();
    // git ignores files by rules the state doesn't read (.git/info/exclude): with -X any listed file may go.
    writeFileSync(path.resolve(wt, execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: wt, encoding: "utf8" }).trim()), "conf\n");
    expect(read("-fdX").gone).toContain("conf/a.txt");
    // A pattern is not worked out: what it may keep is asked about too.
    for (const options of ["-fdX", "-fdX conf", "-fdX -e notes.txt", "-fdX -enotes.txt src", "-fd -e '*.txt'", "-fdx -e /build", "-fd -e notes.txt -e '!notes.txt'", "-fdX -e '*.txt'", "-fdX -e NOTES.TXT", "-fX -e /src 'sr?'", "-fdX -ebuild -e /src '*a*'", "-fX -e conf '*.txt'", "-fdx -e conf 'con*'", "-fdx '*.env'", "-fdx '**/.env'", "-fdx :/conf", "-fdx 'con*'", "-fd 's*/*'", "-fd 'con*/'", "-fd -e .env 'con*/'", "-fd 'conf?'", "-fd 'con*[/]'", "-fd -e a.txt 'conf?'", "-fd ':(glob)*/'", "-f './not*'", "-fd :/!conf", "-fd :/^conf", "-fdx :/:conf"]) {
      const { asked, gone } = read(options);
      expect(asked, options).toEqual(expect.arrayContaining(gone));
    }
    for (const command of ["cd src && git clean -f 'a*'", "git -C src clean -fd '../con*'", "git --icase-pathspecs clean -fd 'NOT*'", "git --glob-pathspecs clean -fd '**/a.ts'", "git --icase-pathspecs clean -fd SRC"]) expect(keys(command), command).toEqual([...open, ".env", "conf/.env"].sort());
    expect(keys("cd src && git clean -f '$a.ts'")).toEqual([...open].sort());
    // git refuses a path outside the repository, so the check looks at none.
    writeFileSync(path.join(path.dirname(wt), ".env"), "x\n");
    for (const command of ["git clean -fdx ..", "git clean -fdx /", "cd src && git clean -fdx ../.."]) expect(keys(command), command).toBeUndefined();
  });
  it("the owner's own files Orchid copies into a worker's place are no work a clean loses there; in the main checkout they are theirs", () => {
    const s = state({ changed: [{ path: "CLAUDE.local.md", status: "A" }, { path: ".claude/settings.local.json", status: "A" }] });
    expect(worker("git clean -fd", s)).toBeUndefined();
    expect(destructiveCommand("git clean -fd", { root: "/p", cwd: "/p", base: "main", tmp: "/nowhere", state: s })).toMatchObject({ class: "ask" });
  });
  it("a file the line stops tracking before a clean is no longer safe from it; one nothing touched stays free", () => {
    const s = state({ changed: [{ path: "src/t.ts", status: "M" }] });
    for (const command of ["git rm --cached -f src/t.ts; git clean -f src/t.ts", "git update-index --force-remove src/t.ts && git clean -fd src", "git reset -q HEAD~1 && git clean -fd"]) expect(worker(command, s), command).toMatchObject({ class: "never", problem: expect.stringContaining("Run it as its own command") });
    expect(worker("git clean -fd", s)).toBeUndefined();
    expect(worker("git rm --cached -f src/t.ts; git clean -fd docs", s)).toBeUndefined();
    expect(worker("git checkout old && git clean -fd", state({ changed: [] }))).toBeUndefined();
  });
  it("a line that only writes to the session's own temp folder before a clean is judged as it is", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w1");
    writeFileSync(path.join(wt, ".env"), "K=1\n");
    const judge = (command: string) => destructiveCommand(command, { root: repo, worktree: wt, cwd: wt, base: "main", tmp: "/nowhere", ownTmp: tempDir(), state: state() });
    for (const command of ["ls > \"$TMPDIR/out.txt\"; git clean -fd", "mkdir -p \"$TMPDIR/a\"; git clean -fd"]) expect(judge(command), command).toBeUndefined();
    for (const command of ["ls > \"$X\"; git clean -fd", "touch \"$X\"; git clean -fd"]) expect(judge(command), command).toMatchObject({ class: "never" });
  });
  it("a checkout or restore by pattern counts every changed file, from any folder and with or without `--`", () => {
    const s = state({ changed: [{ path: "src/t.ts", status: "M" }] });
    for (const command of ["cd src && git restore 't*'", "cd src && git checkout -- 't*'", "git checkout '*.ts'", "git checkout HEAD '*.ts'", "git checkout ':/'", "git checkout HEAD :/src/t.ts", "git restore ':/!conf'", "git --icase-pathspecs checkout -- SRC"]) expect(worker(command, s), command).toMatchObject({ class: "ask", lost: ["src/t.ts (uncommitted changes)"] });
    for (const command of ["git checkout main", "git checkout HEAD~1", "git restore docs", "git checkout -- docs", "git checkout -- :/docs/a.ts"]) expect(worker(command, s), command).toBeUndefined();
  });
  it("a pathspec with an escaped character takes every file, and many paths over many files are read at once", () => {
    const s = state({ changed: [{ path: "app/[id]/page.tsx", status: "M" }, { path: "app/[id]/new.tsx", status: "A" }, { path: `${"a".repeat(3000)}c`, status: "A" }] });
    expect(worker("git checkout -- 'app/\\[id\\]/page.tsx'", s)).toMatchObject({ class: "ask", lost: ["app/[id]/page.tsx (uncommitted changes)"] });
    expect(worker("git clean -f 'app/\\[id\\]/new.tsx'", s)).toMatchObject({ class: "ask", lost: expect.arrayContaining(["app/[id]/new.tsx (never committed)"]) });
    const began = performance.now();
    expect(worker("git clean -f '*a*a*a*a*a*a*b'", s)).toMatchObject({ class: "ask" });
    const many = state({ changed: Array.from({ length: 5000 }, (_, i) => ({ path: `src/f${i}.ts`, status: "A" as const })) });
    expect(worker(`git clean -f ${Array.from({ length: 300 }, (_, i) => `docs/p${i}`).join(" ")}`, many)).toBeUndefined();
    expect(performance.now() - began).toBeLessThan(4000);
  });
  it("lets an ignored build output go without asking", () => {
    expect(worker("rm -rf dist")).toBeUndefined();
    expect(worker("rm -rf /tmp/scratch")).toBeUndefined();
  });
  it("asks before a .env goes, at any depth, and not before an ordinary file or a tracked template", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w9");
    for (const f of [".env", "a/b/.env.local", "a/x.txt", "t/.env.example", "dist/o.js", "dist/node_modules/p/.env", "c/.env"]) {
      mkdirSync(path.dirname(path.join(place, f)), { recursive: true });
      writeFileSync(path.join(place, f), "x\n");
    }
    const s = state({ tracked: (r) => (r === "t/.env.example" ? [r] : []) });
    const judge = (command: string) => destructiveCommand(command, { root: repo, worktree: place, cwd: place, base: "main", state: s, tmp: "/tmp" })?.class;
    for (const command of ["rm .env", "rm -f ./.env", "rm a/b/.env.local", "rm -rf a", "rm -rf ./a/b", "git clean -fdx", "git clean -fdX a", "find a -delete", "unlink .env", "truncate -s 0 .env", "> .env", "cp a/x.txt .env", "mv -f a/x.txt .env", "cp c/.env a/b/../../", "rsync -a --delete dist/ a/", "cd a && rm -rf b"])
      expect(judge(command), command).toBe("ask");
    for (const command of ["rm a/x.txt", "rm -rf dist", "rm -rf t", "rm t/.env.example", "mv .env .env.bak", "echo x > a/new.txt", "cp .env .env.copy", "git clean -fd"]) expect(judge(command), command).toBeUndefined();
  });
  it("asks before a git repository inside the place goes, which no snapshot keeps, and not before a build folder or scratch space", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w7");
    writeFileSync(path.join(place, ".gitignore"), "cache\ndist\nnode_modules\n");
    git(place, "add", "-A");
    git(place, "commit", "-qm", "ignores");
    const tmp = tempDir();
    const ownTmp = tempDir();
    const inner = (dir: string) => (mkdirSync(dir, { recursive: true }), git(dir, "init", "-q"), writeFileSync(path.join(dir, "work.txt"), "x\n"));
    for (const dir of ["vendor/x", "deep/a/b", "cache/y", "node_modules/p"]) inner(path.join(place, dir));
    for (const dir of [tmp, ownTmp]) inner(path.join(dir, "clone"));
    git(repo, "worktree", "add", "-q", "-b", "check", path.join(tmp, "check"));
    for (const f of ["dist/o.js", "e/a.txt", "plain/.git/notes"]) (mkdirSync(path.dirname(path.join(place, f)), { recursive: true }), writeFileSync(path.join(place, f), "x\n"));
    const snap = backupNow(rootLedger(repo), repo, place)!;
    const s = { ...state(), changed: snapshotChanges(repo, snap.commit).filter((c) => c.path !== "e/a.txt"), nested: snap.nested };
    // The snapshot holds nothing of them, so only the disk tells.
    expect(s.changed).toEqual([]);
    const judge = (command: string, over: Partial<WorkState> = {}) => destructiveCommand(command, { root: repo, worktree: place, cwd: place, base: "main", state: { ...s, ...over }, tmp, ownTmp });
    const lost: Record<string, string[]> = {
      "rm -rf vendor/x": ["vendor/x"], "rm -rf vendor": ["vendor/x"], "rm -rf ./deep": ["deep/a/b"], "rm -rf vendor/x/.git": ["vendor/x"], "rm -rf dist cache": ["cache/y"], "find vendor -delete": ["vendor/x"],
      "rsync -a --delete e/ vendor/": ["vendor/x"], "git clean -ffd": ["deep/a/b", "vendor/x"], "git clean -ffd vendor": ["vendor/x"], "git clean -d --force -f -e vendor": ["deep/a/b"], "git clean -ffdx": ["cache/y", "deep/a/b", "vendor/x"],
    };
    for (const [command, names] of Object.entries(lost)) {
      const v = judge(command);
      expect(v, command).toMatchObject({ class: "ask", what: expect.stringContaining("no snapshot keeps"), ownWork: false });
      expect((v as { lost: string[] }).lost.sort(), command).toEqual(names);
    }
    // With other work beside it, both are named.
    expect(judge("rm -rf vendor", { changed: [{ path: "vendor/new.ts", status: "A" }] })).toMatchObject({ class: "ask", what: expect.stringContaining("no snapshot keeps"), lost: ["vendor/new.ts (never committed)", "vendor/x"], ownWork: false });
    // git clean leaves such a repository unless told twice, and git rm what it doesn't track.
    for (const command of ["rm -rf dist", "rm -rf dist node_modules", "rm -rf plain", "rm -rf e", "git clean -fd", "git clean -fdx dist", "git clean -ffd e", "git rm -r vendor", `rm -rf ${bashPath(path.join(tmp, "clone"))} ${bashPath(path.join(tmp, "check"))} ${bashPath(path.join(ownTmp, "clone"))}`]) expect(judge(command), command).toBeUndefined();
  });
  it("refuses a sandboxed worker what it can't see the loss of, as main refuses the program, and doesn't ask the owner", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w8");
    for (const f of ["out/a.txt", "work/new.txt", "keys/.env"]) {
      mkdirSync(path.dirname(path.join(place, f)), { recursive: true });
      writeFileSync(path.join(place, f), "x\n");
    }
    const s = state({ changed: [{ path: "work/new.txt", status: "A" }] });
    mkdirSync(path.join(place, "sub"));
    // The worker's own temp folder, as the supervisor knows it: `$TMPDIR` paths are judged in it.
    const scope = { root: repo, worktree: place, cwd: place, base: "main", state: s, tmp: "/tmp", ownTmp: tempDir() };
    const judge = (command: string, unlisted: ((p: string) => boolean) | undefined = () => true) => destructiveCommand(command, { ...scope, unlisted });
    for (const command of ['rm "$f"', "rm *.log", "rm ./*.log", "ls | xargs rm", "find . -name '*.orig' -delete", "find -name '*.orig' -delete", 'mv "$f" out/', 'cp "$f" work/', 'cp "$f" keys/', 'cp "$f" .', 'cp out/a.txt "$d"'])
      expect(judge(command), command).toMatchObject({ class: "never", problem: expect.stringMatching(/name them: `rm a\.log b\.log`|`\$[fd]` in `[^`]*` is known only when the line runs/) });
    // Moved first, so the check can't see what goes; programs it can't read; names known only when the line runs.
    for (const command of ["mv sub other && rm -rf other", "mv work/new.txt out/ && rm -rf out", "ln -s work l && rm -rf l/", "mv work/new.txt t; mv out/a.txt t", "mv work/new.txt out/ && echo x > out/new.txt",
      "busybox rm x", "dd if=/dev/null of=x", "install x y", "ln -sf x out/a.txt", "unzip x.zip", "patch -p1 -i p", "truncate -s 0 x", "shred x", "tee out/a.txt", 'tee "$f"', 'f=a.ts; > "$f"', "sed -i s/a/b/ .env*", "mv -t out x"])
      expect(judge(command), command).toMatchObject({ class: "never" });
    // A file mktemp made on the line is the temp folder's (#617); a variable set any other way is not known.
    expect(judge('tmp=$(mktemp); npm test > "$tmp"')).toBeUndefined();
    expect(judge('tmp=$(mktemp); tmp=x; npm test > "$tmp"')).toMatchObject({ class: "never", problem: expect.stringContaining("`$tmp` in `$tmp` is known only when the line runs:") });
    // Each cause comes with a fixed instruction, never a rewritten command (advice.ts).
    expect(judge('tmp=$(mktemp); tmp=x; npm test > "$tmp"')).toMatchObject({ problem: expect.stringContaining('write the name out, under "$TMPDIR/" or in your worktree') });
    expect(judge('npm test > "$TMPDIR/out.txt"')).toBeUndefined();
    expect(judge("mv sub other && rm -rf other")).toMatchObject({ problem: expect.stringContaining("Run it as its own command") });
    expect(judge("rm -rf out/*")).toMatchObject({ problem: expect.stringContaining("`rm -rf out`") });
    // A .env written over or edited, and uncommitted work in a folder copied over.
    for (const command of ["sed -i s/a/b/ keys/.env", "tee keys/.env", "cp -r other/keys .", "cp other/new.txt work/"]) {
      for (const d of ["other/keys", "other"]) mkdirSync(path.join(place, d), { recursive: true });
      expect(judge(command), command).toMatchObject({ class: "ask" });
    }
    for (const command of ["mv out/a.txt sub/ && cp out/b sub/", "rm -rf out && mv sub out", "ln -s out l", "tee new.txt", "tee -a out/a.txt", "sed -i s/a/b/ out/a.txt", 'echo x > "$TMPDIR/a"', "cp -r out sub", "unzip -l x.zip"]) expect(judge(command), command).toBeUndefined();
    // Where the owner listed the program, and in restricted mode: as on main.
    expect(judge("rm -f ./*.log", () => false)).toMatchObject({ class: "ask" });
    expect(destructiveCommand("rm -f ./*.log", scope)).toMatchObject({ class: "ask" });
    expect(destructiveCommand("mv a b && rm b; dd of=x; patch -i p", scope)).toBeUndefined();
    for (const command of ['cp "$f" out/', "cp *.txt out/", "rm out/a.txt"]) expect(judge(command), command).toBeUndefined();
    expect(judge("rm work/new.txt")).toMatchObject({ class: "ask" });
  });
  it("never deletes the project, the worktree itself, git's files or anything outside", () => {
    expect(worker(`rm -rf ${bashPath(root)}`)).toMatchObject({ class: "never" });
    expect(worker("rm -rf .")).toMatchObject({ class: "never" });
    expect(worker("rm .git")).toMatchObject({ class: "never" });
    expect(worker("rm -rf /home/someone/Documents")).toMatchObject({ class: "never" });
    expect(orchestrator(`rm -rf ${bashPath(root)}`)).toMatchObject({ class: "never" });
    expect(worker("git worktree remove .")).toMatchObject({ class: "never" });
  });
  it("judges a delete through a link where it really leads: a link from scratch space into the project", () => {
    const repo = tempRepo();
    const scratch = tempDir();
    symlinkSync(repo, path.join(scratch, "plink"), "dir");
    const s = state({ changed: [{ path: "src/a.txt", status: "A" }], tracked: () => ["src/b.txt"] });
    const orch = (command: string) => destructiveCommand(command, { root: repo, cwd: repo, base: "main", state: s, tmp: scratch });
    const link = bashPath(path.join(scratch, "plink"));
    expect(orch(`rm -rf ${link}/.git`)).toMatchObject({ class: "never" });
    expect(orch(`rm -rf ${link}/src`)).toMatchObject({ class: "ask", lost: ["src/a.txt (never committed)"] });
    // A path through a symlink loop is never judged as written.
    symlinkSync(path.join(scratch, "loop"), path.join(scratch, "loop"));
    expect(orch(`rm -rf ${bashPath(path.join(scratch, "loop"))}/x`)).toMatchObject({ class: "never" });
  });
  it("keeps the archive flow for tracked files of the main checkout", () => {
    expect(orchestrator("rm README.md", state({ tracked: (r) => (r === "README.md" ? ["README.md"] : []) }))).toEqual({ class: "archive", paths: ["README.md"] });
  });
  it("sees deletes through find -exec, git clean, rsync --delete, cp over a file with work, and > truncation", () => {
    const s = state({ changed: [{ path: "src/new.ts", status: "A" }, { path: "src/a.ts", status: "M" }] });
    expect(worker("find src -name '*.ts' -exec rm {} ;", s)).toMatchObject({ class: "ask" });
    expect(worker("git clean -fd", s)).toMatchObject({ class: "ask", kind: "discard", lost: ["src/new.ts (never committed)"] });
    expect(worker("git clean -n", s)).toBeUndefined();
    expect(worker("rsync -a --delete /tmp/x/ src", s)).toMatchObject({ class: "ask" });
    expect(worker("cp other.ts src/a.ts", s)).toMatchObject({ class: "ask" });
    expect(worker("echo hi > src/a.ts", s)).toMatchObject({ class: "ask" });
    expect(worker("echo hi > src/fresh.ts", s)).toBeUndefined();
  });
  it("find's start folders are read past its options and `--`, and are `.` when none is named", () => {
    const s = state({ changed: [{ path: "src/new.ts", status: "A" }, { path: "docs/new.md", status: "A" }] });
    const asks: Record<string, string[]> = {
      "find -H src -delete": ["src/new.ts"], "find -L src -type f -delete": ["src/new.ts"], "find -- src -delete": ["src/new.ts"], "find -Px src -name '*.ts' -exec rm {} ;": ["src/new.ts"], "find -D tree src -delete": ["src/new.ts"], "find -f src -delete": ["src/new.ts"],
      "find -f src docs -delete": ["src/new.ts", "docs/new.md"], "find -H src docs -delete": ["src/new.ts", "docs/new.md"], "cd src && find -type f -delete": ["src/new.ts"], "cd src && find -name '*.ts' -delete": ["src/new.ts"],
    };
    for (const [command, lost] of Object.entries(asks)) expect(worker(command, s), command).toMatchObject({ class: "ask", lost: lost.map((f) => `${f} (never committed)`) });
    // No folder named is the one it runs in, as `find .` is: the whole place here.
    for (const command of ["find -type f -delete", "find -H -type f -delete", "find ! -name x -delete", "find -delete", "find . -type f -delete"]) expect(worker(command, s), command).toMatchObject({ class: "never" });
    for (const command of ["find src -name '*.ts'", "find -H src -type f", "find -type f", "find -- src", "find -H dist -delete", "find -- dist -type f -delete", "cd dist && find -type f -delete"]) expect(worker(command, s), command).toBeUndefined();
  });
  it("a word after `--` is a file, never an option that spares one", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w6");
    const files = ["--cached", "--staged", "-a", "-n", "a.txt"];
    for (const f of files) writeFileSync(path.join(place, f), "x\n");
    const s = state({ changed: files.map((p) => ({ path: p, status: "M" as const })) });
    const judge = (command: string) => destructiveCommand(command, { root: repo, worktree: place, cwd: place, base: "main", state: s, tmp: "/nowhere", unlisted: () => true });
    const asks: Record<string, string[]> = { "cp -- -n a.txt": ["a.txt"], "mv -- -n a.txt": ["a.txt"], "cp a.txt -- -n": ["-n"], "git rm -f a.txt -- --cached": ["a.txt", "--cached"], "git rm -f -- a.txt --cached": ["a.txt", "--cached"], "git restore -- --staged": ["--staged"], "git restore -- a.txt --staged": ["--staged", "a.txt"] };
    for (const [command, lost] of Object.entries(asks)) expect(judge(command), command).toMatchObject({ class: "ask", lost: lost.map((f) => `${f} (uncommitted changes)`) });
    for (const command of ["tee -- -a", "tee a.txt -- -a", "patch -- --dry-run"]) expect(judge(command), command).toMatchObject({ class: "never" });
    // Before it, or where a `--` is another option's value, the option counts.
    for (const command of ["cp -n b.txt a.txt", "cp -n -- b.txt a.txt", "mv --no-clobber -- b.txt a.txt", "tee -a a.txt", "tee -a -- -n", "git rm --cached a.txt", "git rm --cached -- a.txt", "git restore --staged -- a.txt", "patch --dry-run -i p", "cp -- b.txt new.txt"]) expect(judge(command), command).toBeUndefined();
    expect(judge("git commit -m -- --amend")).toMatchObject({ class: "ask", kind: "history" });
    expect(judge("git restore --staged -W -- a.txt")).toMatchObject({ class: "ask" });
  });
  // GNU coreutils: `-t DIR` copies every operand into DIR, `-T` takes the last operand as the file or folder itself. macOS has neither.
  it("GNU cp and mv: `-t <folder>` over work is sent back to be written folder last, and `-T` is judged by what the folder holds", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w5");
    for (const f of ["a.txt", "clean/c.txt", "d/a.txt", "d/e.txt", "e/e.txt", "e/new.txt", "keys/.env"]) (mkdirSync(path.dirname(path.join(place, f)), { recursive: true }), writeFileSync(path.join(place, f), "x\n"));
    const s = state({ changed: [{ path: "d/a.txt", status: "M" }, { path: "d/e.txt", status: "A" }] });
    // As the hook and restricted mode ask it, for a program the owner listed, and for one they didn't.
    const modes = [undefined, () => false, () => true];
    const judge = (command: string, unlisted?: () => boolean) => destructiveCommand(command, { root: repo, worktree: place, cwd: place, base: "main", state: s, tmp: "/nowhere", ...(unlisted ? { unlisted } : {}) });
    for (const command of ["cp -t d a.txt", "cp -td a.txt", "cp -vt d a.txt", "cp a.txt -t d", "cp --target-directory=d a.txt", "cp --target-directory d a.txt", "cp --target-dir=d a.txt", "cp -t d -- a.txt", "mv -t d a.txt", "mv --target-directory=d a.txt", "cp -t keys a.txt", "ls | xargs cp -t clean", "cp --target-directory=clean d/a.txt", "cp --target-directory=.. a.txt"])
      for (const mode of modes) expect(judge(command, mode), command).toMatchObject({ class: "never", problem: expect.stringContaining("with the folder last, not with -t") });
    const lost: Record<string, string> = { "cp a.txt d/": "d/a.txt (uncommitted changes)", "mv a.txt d": "d/a.txt (uncommitted changes)", "cp -T a.txt d/a.txt": "d/a.txt (uncommitted changes)", "cp -rT e d": "d/e.txt (never committed)", "cp -r -T e d": "d/e.txt (never committed)", "cp -r --no-target-dir e d": "d/e.txt (never committed)", "mv --no-target-directory e d": "d/e.txt (never committed)" };
    for (const [command, file] of Object.entries(lost)) for (const mode of modes) expect(judge(command, mode), command).toMatchObject({ class: "ask", lost: [file] });
    for (const mode of modes) for (const command of ["cp a.txt clean/", "cp -r e d", "cp -r e clean", "cp -rT e clean", "cp -rT e fresh", "cp -T a.txt clean/c.txt", "cp -n -t d a.txt", "mv -T a.txt b.txt"]) expect(judge(command, mode), command).toBeUndefined();
    for (const mode of modes) expect(judge('cp --target-directory=clean "$f"', mode)?.class).toBe(mode?.() ? "never" : "ask");
    // Nothing at stake in any word: a sandboxed worker alone is told to write it folder last, as before.
    for (const command of ["cp -t clean a.txt", "cp --target-directory=clean a.txt e/e.txt", "mv -t clean a.txt"]) for (const mode of modes) expect(judge(command, mode)?.class, command).toBe(mode?.() ? "never" : undefined);
  });
  it("a copy into a folder is judged by each file a pattern takes, and by macOS's reading of `src/`", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w6");
    for (const f of ["a.txt", "d/a.txt", "d/e.txt", "e/e.txt", "e/new.txt", "f/new.txt", "keys/.env"]) (mkdirSync(path.dirname(path.join(place, f)), { recursive: true }), writeFileSync(path.join(place, f), "x\n"));
    const s = state({ changed: [{ path: "d/a.txt", status: "M" }, { path: "d/e.txt", status: "A" }] });
    const judge = (command: string, unlisted?: () => boolean) => destructiveCommand(command, { root: repo, worktree: place, cwd: place, base: "main", state: s, tmp: "/nowhere", ...(unlisted ? { unlisted } : {}) });
    const asks = { class: "ask", lost: ["d/e.txt (never committed)"] };
    for (const command of ["cp e/*.txt d/", "cp e/* d", "mv e/*.txt d/", "cp e/{e,new}.txt d/", "cp e/[a-f].txt d"]) {
      for (const mode of [undefined, () => false]) expect(judge(command, mode), command).toMatchObject(asks);
      expect(judge(command, () => true), command).toBeDefined();
    }
    // The last of -n, -f and -i wins, in one word or several.
    for (const mode of [undefined, () => false, () => true]) for (const command of ["cp -n -f e/e.txt d", "cp -nf e/e.txt d", "mv -n -i e/e.txt d", "mv -n --forc e/e.txt d", "cp -S n e/e.txt d", "cp --no-clobber --force e/e.txt d/e.txt"]) expect(judge(command, mode), command).toMatchObject(asks);
    for (const mode of [undefined, () => false]) for (const command of ["cp f/*.txt d/", "cp f/{new,none}.txt d/", "mv f/* d"]) expect(judge(command, mode), command).toBeUndefined();
    // BSD cp copies what is in `e/`; GNU cp copies the folder itself, and mv always moves it.
    for (const mode of [undefined, () => false, () => true]) {
      for (const command of ["cp -r e/ d", "cp -R e/ d/"]) process.platform === "darwin" ? expect(judge(command, mode), command).toMatchObject(asks) : expect(judge(command, mode), command).toBeUndefined();
      for (const command of ["cp -r e d", "mv e/ d", "cp -r f/ d", "cp -R e/ fresh", "cp e/ d", "cp -p e/ d/", "cp -r d/ d", "cp -rn e/e.txt d", "cp -Rn e/. d/", "mv -fn e/e.txt d", "cp -r e/ keys", "cp e/e.txt d -n"]) expect(judge(command, mode), command).toBeUndefined();
    }
  });
  it("a copy into a folder is judged by names with brackets, by a link's own place, and by a pattern too long to read", () => {
    const repo = tempRepo();
    const place = addWorktree(repo, "w6");
    for (const f of ["src/[slug].tsx", "lib/[slug].tsx", "src/$lang.tsx", "lib/$lang.tsx", "src/[id]/p.tsx", "lib/[id]/p.tsx", "src/new.tsx", "lib/x.ts", "kept/x.ts", "p/one/x.ts", "folder/y", ".env", "lib/deep/n.txt", ...Array.from({ length: 600 }, (_, i) => `many/${i}.png`)])
      (mkdirSync(path.dirname(path.join(place, f)), { recursive: true }), writeFileSync(path.join(place, f), "x\n"));
    mkdirSync(path.join(place, "links"));
    if (process.platform !== "win32") (symlinkSync("../lib/x.ts", path.join(place, "links/x.ts")), symlinkSync("../folder", path.join(place, "links/[slug].tsx")));
    const s = state({ changed: ["[slug].tsx", "$lang.tsx", "[id]/p.tsx", "x.ts", "deep/n.txt"].map((f) => ({ path: `lib/${f}`, status: "M" as const })) });
    const judge = (command: string) => destructiveCommand(command, { root: repo, worktree: place, cwd: place, base: "main", state: s, tmp: "/nowhere" });
    const loses = (command: string, ...files: string[]) => expect(judge(command), command).toMatchObject({ class: "ask", lost: files.map((f) => `lib/${f} (uncommitted changes)`) });
    for (const command of ["cp 'src/[slug].tsx' lib/", "mv 'src/[slug].tsx' lib", "cd src && cp '[slug].tsx' ../lib/", "cp src/*slug*.tsx lib/"]) loses(command, "[slug].tsx");
    loses("cp src/*lang.tsx lib/", "$lang.tsx");
    loses("cp -r 'src/[id]' lib/", "[id]/p.tsx");
    // Too many files to list: what is in the folder itself, and below it only where folders are copied. No secret is guessed at.
    loses("cp many/* lib/", "[slug].tsx", "$lang.tsx", "x.ts");
    loses("cp -r many/* lib/", "[slug].tsx", "$lang.tsx", "[id]/p.tsx", "x.ts", "deep/n.txt");
    for (const command of ["cp many/* .", "mv many/*.png .", "cp ~-/src/new.tsx lib/"]) expect(judge(command), command).toBeUndefined();
    for (const command of ["cp src/new.tsx lib/", "cp 'src/[slug].tsx' kept/", "cp many/* kept/", "cp many/1*.png lib/", "cp lib/x.ts lib/"]) expect(judge(command), command).toBeUndefined();
    if (process.platform === "darwin") loses("cp -r p/*/ lib/", "x.ts");
    if (process.platform === "win32") return;
    // -a, -R and -P copy the link itself over the file it points to.
    for (const command of ["cp -a links/x.ts lib/", "cp -R links/x.ts lib", "cp -P links/x.ts lib/", "cd links && cp -a x.ts ../lib/", "mv links/x.ts lib/"]) loses(command, "x.ts");
    loses("cp -P 'links/[slug].tsx' lib/", "[slug].tsx");
    // Plain cp reads through the link, so it is the same file or a folder it does not copy.
    for (const command of ["cp links/x.ts lib/", "cp 'links/[slug].tsx' lib/", "cp src/new.tsx/ kept/"]) expect(judge(command), command).toBeUndefined();
    // A link to nothing goes over a file as any other does.
    mkdirSync(path.join(place, "dangling"));
    symlinkSync("nowhere", path.join(place, "dangling/x.ts"));
    loses("cp -a dangling/. lib/", "x.ts");
    symlinkSync("nowhere", path.join(place, "dangling/.env"));
    for (const command of ["cp -a dangling/. .", ...(process.platform === "darwin" ? ["cp -a dangling/ .", "cp -R dangling/ ./"] : [])]) expect(judge(command), command).toMatchObject({ class: "ask", lost: expect.arrayContaining([".env"]) });
    if (process.getuid?.() === 0) return;
    // A folder nobody can read is no reason to refuse a copy that never goes into it.
    mkdirSync(path.join(place, "kept/shut"));
    chmodSync(path.join(place, "kept/shut"), 0);
    onCleanup(() => chmodSync(path.join(place, "kept/shut"), 0o755));
    expect(judge("cp many/*.png kept/")).toBeUndefined();
  });
  it("reads through sh -c and git -C", () => {
    const s = state({ changed: [{ path: "a.txt", status: "A" }] });
    expect(worker("sh -c 'rm a.txt'", s)).toMatchObject({ class: "ask" });
    expect(worker(`git -C ${bashPath(wt)} clean -f`, s)).toMatchObject({ class: "ask" });
  });
});

describe("destructive commands: discarding uncommitted work", () => {
  const dirty = state({ changed: [{ path: "a.ts", status: "M" }] });
  it("asks only when there is something to lose", () => {
    expect(worker("git reset --hard", dirty)).toMatchObject({ class: "ask", kind: "discard", lost: ["a.ts (uncommitted changes)"] });
    expect(worker("git reset --hard")).toBeUndefined();
    expect(worker("git checkout -- .", dirty)).toMatchObject({ class: "ask" });
    expect(worker("git restore a.ts", dirty)).toMatchObject({ class: "ask" });
    expect(worker("git restore --staged a.ts", dirty)).toBeUndefined();
    expect(worker("git switch --discard-changes main", dirty)).toMatchObject({ class: "ask" });
    expect(worker("git stash drop", state({ hasStash: () => true }))).toMatchObject({ class: "ask" });
    // #164 review: git's own options that take a value do not hide the subcommand.
    for (const c of ["git --attr-source HEAD reset --hard", "git --config-env a.b=C reset --hard", "git --shallow-file x checkout -- .", "git --no-pager --namespace n restore a.ts"]) expect(worker(c, dirty), c).toMatchObject({ class: "ask" });
  });
  it("asks before a line drops the work it just stashed, and not before a stash alone or one it puts back", () => {
    const s = state({ changed: [{ path: "a.ts", status: "M" }, { path: "n.ts", status: "A" }] });
    const lost = ["a.ts (uncommitted changes)", "n.ts (never committed)"];
    for (const command of ["git stash -u && git stash drop", "git stash push -u -m wip; git stash clear", "git stash; git stash drop", "git stash save wip && git stash drop -q", "sh -c 'git stash -u; git stash drop'", "for i in 1 2; do git stash drop; git stash -u; done"])
      for (const unlisted of [undefined, () => true]) expect(destructiveCommand(command, { root, worktree: wt, cwd: wt, base: "main", state: s, tmp: "/tmp", ...(unlisted ? { unlisted } : {}) }), command).toMatchObject({ class: "ask", kind: "discard", lost, ownWork: true });
    for (const command of ["git stash -u", "git stash push -m wip", "git stash -u && npm test; git stash pop", "git stash list; git stash drop", "git stash pop; git stash drop"]) expect(worker(command, s), command).toBeUndefined();
    expect(worker("git stash -u && git stash drop")).toBeUndefined();
    // The owner's older stash is still named: with nothing to stash, the drop takes that one.
    expect(worker("git stash -u && git stash drop", { ...s, hasStash: () => true })).toMatchObject({ class: "ask", lost: [...lost, "stash entries"], ownWork: false });
  });
  it("a stash of ignored files too (-a) takes the keys, which no snapshot keeps", () => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "w1");
    writeFileSync(path.join(wt, ".env"), "K=1\n");
    const judge = (command: string) => destructiveCommand(command, { root: repo, worktree: wt, cwd: wt, base: "main", tmp: "/nowhere", state: state() });
    for (const command of ["git stash -a && git stash drop", "git stash push -qa; git stash clear", "git stash --all && git stash drop"]) expect(judge(command), command).toMatchObject({ class: "ask", lost: [".env"], ownWork: false });
    for (const command of ["git stash -a", "git stash -u && git stash drop"]) expect(judge(command), command).toBeUndefined();
  });
});

describe("destructive commands: history edits", () => {
  it("asks for an amend, recommending Allow only for the agent's own unpushed work", () => {
    expect(worker("git commit --amend -m x", state({ commits: () => ["abc123 wip"] }))).toMatchObject({ class: "ask", kind: "history", lost: ["abc123 wip"], ownWork: true });
    expect(worker("git commit --amend -m x", state({ headPushed: () => true }))).toMatchObject({ ownWork: false });
    expect(worker("git commit -m x")).toBeUndefined();
  });
  it("covers rebase, resets that move back, forced branch and tag changes, reflog, gc, prune, update-ref and forced pushes", () => {
    for (const c of ["git rebase main", "git branch -D old", "git tag -d v1", "git reflog expire --expire=now --all", "git gc --prune=now", "git prune", "git update-ref -d refs/heads/x", "git push --force origin feat", "git push origin +feat", "git push origin :feat", "git worktree prune", "git filter-repo --path x"]) {
      expect(worker(c), c).toMatchObject({ class: "ask", kind: "history" });
    }
    expect(worker("git reset --soft HEAD~1", state({ commits: (r) => (r === "HEAD~1..HEAD" ? ["abc last"] : []) }))).toMatchObject({ class: "ask", kind: "history" });
    for (const c of ["git rebase --abort", "git cherry-pick --abort", "git push origin feat", "git branch -d merged", "git tag v2"]) expect(worker(c), c).toBeUndefined();
  });
  it("never recommends Allow for a force push", () => {
    expect(worker("git push -f")).toMatchObject({ ownWork: false });
  });
});

describe("destructive commands: state from a real snapshot", () => {
  it("finds the uncommitted new file an agent is about to delete", () => {
    const repo = tempRepo();
    const w = addWorktree(repo, "w9");
    writeFileSync(path.join(w, "new.ts"), "work\n");
    writeFileSync(path.join(w, "README.md"), "changed\n");
    const snap = backupNow(rootLedger(repo), repo, w)!;
    const head = git(w, "rev-parse", "HEAD");
    const s = gitWorkState(repo, { head, branch: "feat/w9", changed: snapshotChanges(repo, snap.commit) });
    expect(s.changed).toEqual(expect.arrayContaining([expect.objectContaining({ path: "new.ts", status: "A" }), expect.objectContaining({ path: "README.md", status: "M" })]));
    expect(destructiveCommand("rm new.ts", { root: repo, worktree: w, cwd: w, base: "main", state: s, tmp: os.tmpdir() })).toMatchObject({ class: "ask" });
  });

  // git writes such a name in quotes and escapes unless it is asked for with -z. Windows allows none of `"`, `\` and a line break in a name.
  const NAMES = ["übersicht.md", "日記.md", "a b.md", ...(process.platform === "win32" ? [] : ['a"b.md', "back\\slash.md", "line\nbreak.md", "tab\tname.md"])];
  it.each(NAMES)("protects the uncommitted work in %j, and only that", (name) => {
    const repo = tempRepo();
    const w = addWorktree(repo, "w13");
    const judge = (command: string) => {
      // A snapshot is taken anew only when a file changed.
      writeFileSync(path.join(w, "another"), `${n}`);
      const head = git(w, "rev-parse", "HEAD");
      const snap = backupNow(rootLedger(repo), repo, w, { head, now: new Date(Date.now() + 2000 * ++n) })!;
      const s = gitWorkState(repo, { head, branch: "feat/w13", changed: snapshotChanges(repo, snap.commit) });
      return destructiveCommand(command, { root: repo, worktree: w, cwd: w, base: "main", state: s, tmp: os.tmpdir() });
    };
    let n = 0;
    const file = path.join(w, name);
    writeFileSync(file, "work\r\n");
    expect(judge(`rm ${shq(name)}`)).toMatchObject({ class: "ask", lost: [`${name} (never committed)`] });
    git(w, "add", "--", name);
    git(w, "commit", "-qm", "it");
    expect(judge(`rm ${shq(name)}`)).toBeUndefined();
    // Only its line ends differ: no change (#320).
    writeFileSync(file, "work\n");
    expect(judge("git reset --hard")).toBeUndefined();
    writeFileSync(file, "edited\n");
    for (const command of [`rm ${shq(name)}`, `git checkout -- ${shq(name)}`, `git restore ${shq(name.normalize("NFC"))}`, "git reset --hard", `echo x > ${shq(name)}`]) expect(judge(command), command).toMatchObject({ class: "ask", lost: [`${name} (uncommitted changes)`] });
  });

  // macOS finds a file by either spelling of its accents, and keeps the one it was made with.
  it.skipIf(process.platform !== "darwin")("protects a file whose name is written with the accents apart, named either way", () => {
    const repo = tempRepo();
    const w = addWorktree(repo, "w14");
    writeFileSync(path.join(w, "übersicht.md".normalize("NFD")), "work\n");
    const s = gitWorkState(repo, { head: git(w, "rev-parse", "HEAD"), branch: "feat/w14", changed: snapshotChanges(repo, backupNow(rootLedger(repo), repo, w)!.commit) });
    for (const form of ["NFC", "NFD"]) expect(destructiveCommand(`rm ${"übersicht.md".normalize(form)}`, { root: repo, worktree: w, cwd: w, base: "main", state: s, tmp: os.tmpdir() }), form).toMatchObject({ class: "ask" });
  });

  // #320: a checkout under core.autocrlf (Git for Windows' default) holds CRLF where HEAD holds LF.
  // Written by hand here, so every host sees the same bytes a Windows checkout has.
  it("asks nothing about a place whose files differ from HEAD only by CRLF line ends, and names only a real edit", () => {
    const repo = tempRepo();
    const w = addWorktree(repo, "w12");
    writeFileSync(path.join(w, "README.md"), "test\r\n");
    const head = git(w, "rev-parse", "HEAD");
    const ctx = (s: WorkState) => ({ root: repo, worktree: w, cwd: w, base: "main", state: s, tmp: os.tmpdir() });
    const clean = gitWorkState(repo, { head, branch: "feat/w12", changed: snapshotChanges(repo, backupNow(rootLedger(repo), repo, w)!.commit) });
    expect(clean.changed).toEqual([]);
    expect(destructiveCommand("git reset --hard", ctx(clean))).toBeUndefined();
    writeFileSync(path.join(w, "a.ts"), "work\r\n");
    git(w, "add", "a.ts");
    git(w, "commit", "-qm", "a");
    writeFileSync(path.join(w, "a.ts"), "edited\r\n");
    const dirty = gitWorkState(repo, { head: git(w, "rev-parse", "HEAD"), branch: "feat/w12", changed: snapshotChanges(repo, backupNow(rootLedger(repo), repo, w, { now: new Date(Date.now() + 2000) })!.commit) });
    expect(dirty.changed).toMatchObject([{ path: "a.ts", status: "M" }]);
    expect(destructiveCommand("git reset --hard", ctx(dirty))).toMatchObject({ class: "ask", lost: ["a.ts (uncommitted changes)"] });
  });
});
