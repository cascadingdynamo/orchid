import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { destructiveCommand, gitWorkState, type WorkState } from "../../src/authority/index.js";
import { backupNow, snapshotChanges } from "../../src/backup/index.js";
import { addWorktree, bashPath, git, tempDir, tempRepo, rootLedger } from "../helpers.js";

const root = "/p/proj";
const wt = "/p/proj-worktrees/w1";
function state(over: Partial<WorkState> = {}): WorkState {
  return { changed: [], tracked: () => [], commits: () => [], headPushed: () => false, hasStash: () => false, branch: "feat/w1", ...over };
}
const worker = (command: string, s = state()) => destructiveCommand(command, { root, worktree: wt, cwd: wt, base: "main", state: s, tmp: "/tmp" });
const orchestrator = (command: string, s = state()) => destructiveCommand(command, { root, cwd: root, base: "main", state: s, tmp: "/tmp" });

describe("destructive commands: permanent deletion", () => {
  it("asks before deleting a new file that was never committed", () => {
    const v = worker("rm notes.md", state({ changed: [{ path: "notes.md", status: "A" }] }));
    expect(v).toMatchObject({ class: "ask", kind: "delete", lost: ["notes.md (never committed)"], ownWork: true });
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
    for (const command of ['rm "$f"', "rm *.log", "rm ./*.log", "ls | xargs rm", "find . -name '*.orig' -delete", 'mv "$f" out/', 'cp "$f" work/', 'cp "$f" keys/', 'cp "$f" .', 'cp out/a.txt "$d"'])
      expect(judge(command), command).toMatchObject({ class: "never", problem: expect.stringMatching(/name them: `rm a\.log b\.log`|Orchid can't place it: `\$[fd]` in `[^`]*` is known only when the line runs/) });
    // Moved first, so the check can't see what goes; programs it can't read; names known only when the line runs.
    for (const command of ["mv sub other && rm -rf other", "mv work/new.txt out/ && rm -rf out", "ln -s work l && rm -rf l/", "mv work/new.txt t; mv out/a.txt t", "mv work/new.txt out/ && echo x > out/new.txt",
      "busybox rm x", "dd if=/dev/null of=x", "install x y", "ln -sf x out/a.txt", "unzip x.zip", "patch -p1 -i p", "truncate -s 0 x", "shred x", "tee out/a.txt", 'tee "$f"', 'f=a.ts; > "$f"', "sed -i s/a/b/ .env*", "mv -t out x"])
      expect(judge(command), command).toMatchObject({ class: "never" });
    // A file mktemp made on the line is the temp folder's (#617); a variable set any other way is not known.
    expect(judge('tmp=$(mktemp); npm test > "$tmp"')).toBeUndefined();
    expect(judge('tmp=$(mktemp); tmp=x; npm test > "$tmp"')).toMatchObject({ class: "never", problem: expect.stringContaining("`$tmp` in `$tmp` is known only when the line runs.") });
    // Given the checker, the refusal shows only the forms it passes (advice.ts; here a stand-in that passes temp-folder names).
    const checked = destructiveCommand('tmp=$(mktemp); tmp=x; npm test > "$tmp"', { ...scope, unlisted: () => true, check: (l) => l.includes('"$TMPDIR/') });
    expect(checked).toMatchObject({ problem: expect.stringContaining('This runs: `tmp=$(mktemp); tmp=x; npm test > "$TMPDIR/out.txt"`.') });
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
    expect(s.changed).toEqual(expect.arrayContaining([{ path: "new.ts", status: "A" }, { path: "README.md", status: "M" }]));
    expect(destructiveCommand("rm new.ts", { root: repo, worktree: w, cwd: w, base: "main", state: s, tmp: os.tmpdir() })).toMatchObject({ class: "ask" });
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
    expect(dirty.changed).toEqual([{ path: "a.ts", status: "M" }]);
    expect(destructiveCommand("git reset --hard", ctx(dirty))).toMatchObject({ class: "ask", lost: ["a.ts (uncommitted changes)"] });
  });
});
