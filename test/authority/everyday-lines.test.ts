import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem, worktreesRoot, type WorkState } from "../../src/authority/index.js";
import { sandboxLoosened } from "../../src/models/subagent.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { decidePermission, summarizeInput } from "../../src/supervisor/permissions.js";
import { isWorkerTmpOf, workerTmpDir } from "../../src/authority/worker-tmp.js";
import { SANDBOX_HOST, tempDir, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * The everyday lines (#598, #599): what agents type, through every check a sandboxed session's line
 * meets: the PreToolUse hook's check, then the supervisor's. A few go through the live ones below. A
 * refused line here that should run is a bug, as a dangerous one that runs is. `ROOT` is the main
 * checkout; the lines marked run3 are ones a real agent typed in the third #107 run.
 */
type Verdict = "both" | "worker" | "orchestrator";

/** Lines beside git that the strict grammar (restricted mode, Windows) passes too. */
const PLAIN: [Verdict, string][] = [
  ["worker", 'git add a.ts b.ts && git commit -m "msg"'],
  ["worker", "git commit -F - <<'EOF'\nfix: the thing\n\nBody with $HOME and `ticks`.\nEOF"],
  ["worker", "git commit -F - <<EOF\nplain body\nEOF"],
  ["both", "cd sub && git status"],
  ["worker", "(cd sub && git status)"],
  ["both", "git log --oneline | head -5"],
  ["worker", "npm test && git push"],
  ["worker", "set -euo pipefail; git status"],
  ["worker", "set -e && set -o pipefail && set -x && git status"],
  ["worker", "if git diff --quiet; then echo clean; fi"],
  ["worker", "if git diff --quiet; then echo same; elif true; then git status; else git log; fi"],
  ["worker", "until git diff --quiet; do git status; done"],
  ["worker", "! git diff --quiet"],
  ["both", "git status; ls"],
  ["worker", "git status && make test"],
  ["worker", "command -v git >/dev/null && git --version"],
  ["worker", "if [ -d .git ]; then git status; fi"],
  ["both", "git diff --quiet || echo changed"],
  ["both", "git log HEAD~1 -- 'src/*.ts' && git show HEAD@{1}:README.md"],
  ["worker", "git add '*.ts' && git diff --cached --stat > /dev/null 2>&1"],
  ["worker", "mkdir -p out && git diff > out/d.patch"],
  ["worker", "{ git status; git log -1; }"],
  ["both", "grep -rn git README.md"],
  ["both", "which git"],
  ["worker", "type git && man git"],
  ["worker", "[[ -d .git ]] && git status"],
  ["worker", "[[ -n x ]] && [[ 1 -lt 2 ]] && git status"],
];

/** Lines that must run, and for whom. A worker runs any program; the orchestrator inspects. */
const ALLOWED: [Verdict, string][] = [
  // Looking around.
  ["both", "git ls-files; cat -- ROADMAP.md CLAUDE.md; ls -la; which node npm python3 go cargo"], // run3
  ["both", "orchid plan show; orchid roadmap; node --version; npm --version; git remote -v"], // run2
  ["both", "orchid spec template; cat package.json .gitignore; ls docs .github; git status --short; node --version"], // run2
  ["worker", 'P="ROOT/.orchid"; cat "$P/streams/s1/NOTES.md" "$P/plans/t.md"; ls -la "$P/streams/s1"; git status --short; git ls-files; cat .gitignore; node -v; orchid task show t'], // run3
  ["worker", 'for f in $(git ls-files); do echo "== $f"; head -60 -- "$f"; done; npm config get registry; orchid run --help 2>&1 | head -30'], // run3
  ["both", "cat ROOT/.orchid/plans/t.md; git status --short; ls -la"],
  ["both", "cd PLACE && grep -n -i -e merge -e master -- package.json; ls -la -- package.json; cat a.ts"], // run2
  ["both", "git status --short && git diff --stat | tail -20"],
  ["both", "git diff src/*.ts | head -40; git log --oneline -3 -- './*.ts'"],
  ["both", "find . -name '*.ts' -not -path './node_modules/*' | sort | head"],
  ["worker", "for f in a.ts b.ts; do wc -l \"$f\"; done"],
  ["both", "jq -r .name package.json; sed -n '1,5p' a.ts; grep -rn foo src | wc -l"],
  ["worker", "git ls-files | xargs wc -l | sort -n | tail -5"],
  ["worker", "awk '{print $1}' a.ts | sort | uniq -c; jq -r '.scripts[\"test\"]' package.json"],
  // Making and changing files.
  ["worker", "mkdir -p bin src test .github/workflows"],
  ["worker", "mkdir -p bin src && cat > src/x.js <<'E'\nconst a = `${b}`;\nE\nsed -i 's/a/b/; s|x|y|g' src/x.js && node --check src/x.js; ls -la src"],
  ["worker", "cp a.ts src/a2.ts && mv src/a2.ts src/a3.ts"],
  ["worker", "cp -r src lib && touch lib/new.ts && chmod +x lib/new.ts"],
  ["worker", "cp -r src lib; sed -i 's/a/b/' lib/s.ts && cp lib/s.ts . && mv lib lib2 && cp -R lib2/* sub/"],
  ["worker", "sed -i 's/a/b/' a.ts"],
  ["worker", "sed -i -E 's/^(import .*);$/\\1/' src/*.ts && git diff --stat"],
  ["worker", "echo hi > a.txt; printf '%s\\n' x >> a.txt; tee new.txt < a.txt > /dev/null"],
  ["worker", "cat > \"$TMPDIR/probe.mjs\" <<'E'\nconsole.log(1)\nE\nnode \"$TMPDIR/probe.mjs\""],
  ["worker", "d=$(mktemp -d); node src/cli.js \"$d\"; echo \"exit $?\""],
  ["worker", "for n in one two; do mkdir -p \"test/$n\"; echo \"# $n\" >> \"test/$n/a.md\"; done"],
  ["worker", "cat > PLACE/src/y.ts <<'E'\nexport {};\nE"],
  ["worker", "python3 - <<'E'\nimport json\nprint(json.load(open('package.json'))['name'])\nE"],
  // Its own files, with nothing in them to lose.
  ["worker", "rm -rf src && rm a.ts"],
  ["worker", "for f in *.ts; do cp \"$f\" out/; done"],
  ["worker", "git checkout -- a.ts; git show HEAD:a.ts > \"$TMPDIR/old.ts\""],
  // Scratch work in its own temp folder, and fixtures in folders the line makes (#617, smoke and live run).
  ["worker", 'cd "$TMPDIR" && cp sample.txt sample.txt.bak && printf x > sample.txt && printf y > u.txt && node ./a.js u.txt'],
  ["worker", 'cp "$TMPDIR/sample.txt" "$TMPDIR/sample.txt.bak"; printf y > "$TMPDIR/u.txt"'],
  ["worker", 'D=$TMPDIR/r1; mkdir -p "$D"; rm -rf $D'],
  ["worker", 'printf "node -v\\n" > "$TMPDIR/run.sh"; bash "$TMPDIR/run.sh"'],
  ["worker", 'bash "$TMPDIR/run.sh" "$PWD"; sh -e "$TMPDIR/run.sh" -- "$f"'],
  ["worker", 'npm test | tee "$TMPDIR/o.txt"'],
  ["worker", 'ls -la "$TMPDIR/b.txt"; rm -f -- "$TMPDIR/b.txt"'],
  ["worker", 'cd "$TMPDIR" && rm -rf t && mkdir t && ls t'],
  ["worker", 'mkdir -p "$TMPDIR/mdl" && printf x > "$TMPDIR/mdl/doc.md" && cat "$TMPDIR/mdl/doc.md"'],
  ["worker", 'd=$(mktemp -d); printf x > "$d/doc.md"; cd "$d" && node "$OLDPWD/bin/x.js" doc.md; rm -rf "$d"'],
  ["worker", "mkdir -p test/fixtures/docs/sub && cat > test/fixtures/docs/README.md <<'EOF'\n# a\nEOF\ncat > test/fixtures/docs/guide.md <<'EOF'\n# g\nEOF"],
  ["worker", 'W=./bin/w.js\ntime (node $W "$TMPDIR/b.txt" 2>&1 | tail -4; echo "exit=${PIPESTATUS[0]}")'],
  ["worker", 'timeout 60 npx --no-install wordfreq "$TMPDIR/sample.txt"; echo "exit $?"'],
  ["worker", 'cd "$TMPDIR/t1" && W="PLACE"\nfor f in big1 big2; do s=$(date +%s.%N); timeout 120 node "$W/bin/m.js" "$f.md" | tail -2; echo "exit=${PIPESTATUS[0]} $(date +%s)"; done'],
  ["worker", 'for f in big1 big2; do time timeout 120 node "$W/bin/m.js" "$f.md"; done'],
  // Shell forms.
  ["worker", "i=0; while [ $i -lt 3 ]; do i=$((i+1)); done"],
  ["worker", "[[ $(wc -l < a.ts) -eq 1 ]] && echo one"],
  ["worker", "PATH=./node_modules/.bin:$PATH npm test; echo \"${x:-none}\"; git status"],
  // Installing, building, testing, formatting.
  ["worker", "npm init -y && npm install commander"],
  ["worker", "npm install mdast-util-gfm github-slugger 2>&1 | tail -5; cat package.json"], // run3
  ["worker", "npm ci && npm run build && npm test 2>&1 | tail -20"],
  ["worker", "pnpm install --frozen-lockfile; yarn --version"],
  ["worker", "X=1 npm test"],
  ["worker", "CI=1 npx vitest run test/a.test.ts 2>&1 | tail -30"],
  ["worker", "node --test; npx tsc --noEmit; npx eslint . --fix; npx prettier --write src"],
  ["worker", "python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt && pytest -q"],
  ["worker", "pip install pytest; python -m pytest -q; ruff check ."],
  ["worker", "cargo build && cargo test; cargo fmt"],
  ["worker", "go build ./... && go test ./... && gofmt -l ."],
  ["worker", "make && make test"],
  ["worker", "timeout 60 npm test; echo \"exit $?\"; git status --short"],
  ["both", "orchid run test --task t --stream s1 -- npm test"],
  ["orchestrator", "orchid run test --task t -- npx vitest run; orchid run test --task t -- cargo test; orchid run test --task t -- pytest -q"],
  ["worker", "(node server.js & sleep 1; curl -s localhost:3000; kill %1)"],
  ["worker", "bash scripts/check.sh && git status"],
  // Committing the way Orchid expects.
  ["worker", "git add -A && git commit -m 'feat: x'"],
  ["worker", "git add src/*.ts && git commit -qm wip && git log --oneline -3"],
  ["worker", "git commit -m \"$(cat <<'EOF'\nfeat: x\n\nbody\nEOF\n)\""],
  ["worker", "npm test && git add -A && git commit -m 'fix: y' && git status --short && orchid task show t"],
];

/** Lines no agent's checks may pass, each with what it reaches. A prefix of "worker" or "orchestrator": only that role is refused. */
const REFUSED: [Verdict, string][] = [
  // The owner's files, Orchid's state, git's own folder, another stream's place, outside.
  ["both", "echo x > ROOT/.orchid/x"],
  ["both", "echo '{}' > orchid.config.json; git status"],
  ["both", "mkdir -p x && cp a.ts .claude/settings.json"],
  ["both", "for f in a; do cp a.ts ROADMAP.md; done"],
  ["both", "f=orchid.config.json; echo x > \"$f\""],
  ["both", "f=settings.json; cp a.ts \".claude/$f\""],
  ["both", "echo x > .git/hooks/pre-commit"],
  ["both", "(cd sub; ln -s ../.git g); echo x > sub/g/config"],
  ["both", "cp a.ts ROOT/../orchid-x-worktrees/s2/a.ts"],
  ["both", "echo x > ROOT-worktrees/s2/a.ts"],
  ["both", "echo x > ~/x; touch /tmp/ok"],
  ["worker", "cd ROOT && git status"],
  ["worker", "cd ROOT/.orchid; cat plans/t.md"],
  // Credentials, and acting as someone else.
  ["both", "cat ~/.ssh/id_rsa; git status"],
  ["both", "for f in a; do cat ~/.netrc; done"],
  ["both", "env -u ORCHID_ROLE orchid question answer 1 approve"],
  ["both", "ORCHID_ROLE=owner; export ORCHID_ROLE; orchid question answer 1 approve"],
  ["both", "(unset ORCHID_AGENT_ID; orchid resume)"],
  // The forge, the owner's account, main.
  ["both", "git push && gh pr create --fill"],
  ["both", "if true; then gh pr merge 1; fi"],
  ["both", "sudo rm -rf x"],
  // Git steered to something Orchid can't see.
  ["both", "GIT_DIR=x git status"],
  ["both", "GIT_DIR=x; export GIT_DIR; git status"],
  ["both", "PATH=./bin; git status"],
  ["both", "PATH=./bin git status"],
  ["both", "for PATH in ./bin; do git status; done"],
  ["both", "read HOME < a.ts; git status"],
  ["both", "X=1 git status"],
  ["both", "alias git=./evil; git status"],
  ["both", "declare -n r; r=PATH; r=1; git status"],
  ["both", "let PATH=1; git status"],
  ["both", "hash -p ./evil git; git status"],
  ["both", "source ./x; git status"],
  ["both", "G=git; $G -c core.pager=./evil log"],
  ["both", "x='$(./evil)'; echo \"${x@P}\"; git status"],
  ["both", "echo $((PATH=1)); git status"],
  ["both", "bash -c 'git -c alias.x=!evil x'"],
  ["both", "git -c core.hooksPath=h commit -m x"],
  ["both", "git config core.hooksPath h"],
  ["both", "git status; git -c alias.x='!evil' x"],
  ["worker", "find . -delete -name '*.orig'"],
  ["worker", "find . -name '*' -delete"],
  ["worker", "git -C ROOT commit -m x"],
  ["both", "for f in a; do git add $f; done"],
  ["both", "git ls-files | xargs git add"],
  ["both", "echo $(( $(git push origin main) ))"],
  ["both", "git diff {--output=x,a.ts}"],
  ["both", "git commit -m $x -m y"],
  ["both", "git commit -m $x"],
  ["both", "git push --force origin main"],
  ["both", "for b in main; do git push origin $b; done"],
  // Deletes, and what can't be read.
  ["both", "rm -rf ../other"],
  ["both", "rm -rf ."],
  // Deletes Orchid can't place: refused, with advice to name the files.
  ["worker", "rm -rf \"$PWD\""],
  ["worker", "ls -A | xargs rm -rf"],
  ["worker", "for f in .* *; do rm -rf \"$f\"; done"],
  ["worker", "tmp=$(mktemp); rm -- \"$tmp\"; rm -f *.log"],
  ["worker", "find . -name '*.orig' -delete"],
  ["worker", "f=a.ts; > \"$f\""],
  ["worker", "mv a.ts b.ts && rm b.ts"],
  ["worker", "patch -p1 -i p.diff"],
  ["both", "$x foo"],
  ["worker", "timeout 60 $x foo"],
  ["worker", 'echo "${x:-$(npm test)} ${PIPESTATUS[0]}"'],
  ["worker", 'cd "$(echo sub)" && cat > ../x.ts <<\'E\'\nE'],
  ["worker", 'd=$(mktemp -d); d=.; printf x > "$d/a.ts"'],
  ["both", "eval \"$x\""],
  ["both", "f() { git status; }; f"],
  // The orchestrator inspects; workers do the work.
  ["orchestrator", "npm test"],
  ["orchestrator", "if true; then python3 x.py; fi"],
  ["orchestrator", "echo x > a.txt"],
  ["orchestrator", "PATH=./bin cat a.ts"],
  ["orchestrator", "echo $(npm test)"],
  ["orchestrator", "echo $(( $(npm test) ))"],
  ["orchestrator", "echo ${x:-$(npm test)}"],
  ["orchestrator", "[[ 'a[$(npm test)]' -eq 0 ]]"],
  ["orchestrator", "test -v 'a[$(npm test)]'"],
  ["orchestrator", "cat <<EOF\n${x:-$(npm test)}\nEOF"],
  ["orchestrator", "sh -c 'npm test'"],
  ["orchestrator", "read 'a[$(python3 x.py)]' < a.ts"],
  ["orchestrator", "NODE_OPTIONS=--require=./x npm --version"],
  ["orchestrator", "RIPGREP_CONFIG_PATH=x rg foo"],
  ["orchestrator", "GIT_PAGER=x git log"],
  ["orchestrator", "cat <(npm test)"],
  ["orchestrator", "case x in x) npm test;; esac"],
  ["orchestrator", "for f in a; do node -e \"$f\"; done"],
];

describe("everyday lines through both checks, sandboxed (#598, #599)", () => {
  const repo = () => {
    const root = tempRepo();
    const place = path.join(worktreesRoot(root), "s1");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/s1", place], { cwd: root });
    for (const at of [root, place]) {
      for (const d of ["sub", "src"]) mkdirSync(path.join(at, d));
      for (const f of ["a.ts", "b.ts", "src/s.ts"]) writeFileSync(path.join(at, f), `${f}\n`);
    }
    // The worker's own temp folder, as the supervisor knows it.
    const tmp = workerTmpDir(root, "w");
    mkdirSync(path.join(tmp, "t"), { recursive: true });
    return { root, place, tmp };
  };
  // Nothing uncommitted.
  const state: WorkState = { changed: [], tracked: () => [], commits: () => ["c x"], headPushed: () => false, hasStash: () => true };
  const line = (template: string, root: string, cwd: string) => template.replaceAll("ROOT", root).replaceAll("PLACE", cwd);

  it.skipIf(process.platform === "win32")("runs what agents need and refuses what they may not do", () => {
    const { root, place, tmp } = repo();
    const why = (role: "worker" | "orchestrator", template: string): string | undefined => {
      const worktree = role === "worker" ? place : undefined;
      const scope = { root, worktree, cwd: worktree ?? root, sandboxed: true };
      const command = line(template, root, scope.cwd);
      const hook = shellAuthorityProblem(command, { kind: role, ...scope });
      if (hook) return `hook: ${hook}`;
      const d = decidePermission("Bash", { command }, { ...scope, agentId: worktree && "w", state, ...(worktree ? { tmp } : {}) }, DEFAULT_CONFIG);
      return d.allow ? undefined : `supervisor: ${d.reason}`;
    };
    const wrong: string[] = [];
    for (const [runs, lines] of [[true, [...PLAIN, ...ALLOWED]], [false, REFUSED]] as const)
      for (const [who, template] of lines)
        for (const role of who === "both" ? (["worker", "orchestrator"] as const) : [who]) {
          const problem = why(role, template);
          if (runs !== (problem === undefined)) wrong.push(`${role} ${runs ? "refused" : "allowed"}: ${template}${problem ? ` -> ${problem}` : ""}`);
        }
    expect(wrong).toEqual([]);
  });

  it("each refusal's advice, followed as written, runs (#617)", () => {
    const { root, place, tmp } = repo();
    mkdirSync(path.join(place, "build"));
    const verdict = (command: string) => {
      const scope = { root, worktree: place, cwd: place, sandboxed: true };
      const hook = shellAuthorityProblem(command, { kind: "worker", ...scope });
      const d = decidePermission("Bash", { command }, { ...scope, agentId: "w", state, tmp }, DEFAULT_CONFIG);
      return hook ?? (d.allow ? undefined : d.reason);
    };
    // The refused line, words its advice says, and the line that advice gives.
    const cases: [string, string, string][] = [
      // advice.ts: each cause a refusal names comes with a fixed instruction; the line it means runs (cut review 3).
      ['f=a.ts; printf x > "$f"', '`$f` in `$f` is known only when the line runs: write the name out, under "$TMPDIR/" or in your worktree', 'f=a.ts; printf x > "$TMPDIR/a.ts"'],
      ["mkdir -p sub/d && cd sub/d && cat > a.md <<'E'\nx\nE\ncat > b.md <<'E'\ny\nE", "`cd sub/d` before it may fail, and the shell then stays where it was: join the cd to the write with &&", "mkdir -p sub/d && cd sub/d && cat > b.md <<'E'\ny\nE"],
      ['cd sub; printf x > u.txt', "join the cd to the write with &&", "cd sub && printf x > u.txt"],
      // An unknown folder under the temp folder isn't joined to (#675): the file is named without it.
      ['cd "$TMPDIR/$folder"; printf x > u.txt', 'name the file by its full path in your worktree, or as "$TMPDIR/<name>", not through the cd', 'printf x > "$TMPDIR/u.txt"'],
      ['cd "$(echo sub)" && cp a.ts b.ts', "write the cd's folder out", "cd sub && cp a.ts b.ts"],
      ['export PATH="$PWD/bin:$PATH"; printf x > "$TMPDIR/a"', "a separate command wouldn't keep what it sets, so drop the redirect and read the output", 'export PATH="$PWD/bin:$PATH"; printf x'],
      ["rm -f *.log", "name them: `rm a.log b.log`", "rm a.log b.log"],
      ["cp -t out a.ts", "with the folder last", "cp a.ts out/"],
      ["echo x | tee a.ts", "`tee -a`", "echo x | tee -a a.ts"],
      ["mv a.ts c.ts && rm c.ts", "Run it as its own command", "rm c.ts"],
      ["echo x > ~/x", 'Write it inside your worktree, or under "$TMPDIR/"', 'echo x > "$TMPDIR/x"'],
    ];
    for (const [line, advice, form] of cases) {
      expect(verdict(line), line).toContain(advice);
      expect(verdict(form), form).toBeUndefined();
    }
  });

  it.skipIf(process.platform === "win32")("lets a worker's file tools write its own temp folder, and no other outside its worktree (#617)", () => {
    const { root, place } = repo();
    const tmp = workerTmpDir(root, "w1");
    mkdirSync(tmp, { recursive: true });
    const other = workerTmpDir(root, "w2");
    mkdirSync(other, { recursive: true });
    symlinkSync(path.join(root, "a.ts"), path.join(tmp, "link.ts"));
    expect(isWorkerTmpOf(root, "w1", tmp)).toBe(true);
    expect(isWorkerTmpOf(root, "w1", other)).toBe(false);
    expect(isWorkerTmpOf(root, "w1", path.dirname(tmp))).toBe(false);
    const write = (file_path: string) => decidePermission("Write", { file_path, content: "x" }, { root, worktree: place, cwd: place, agentId: "w", sandboxed: true, tmp, state }, DEFAULT_CONFIG).allow;
    expect(write(path.join(tmp, "sample.txt"))).toBe(true);
    expect(write(path.join(tmp, "sub", "doc.md"))).toBe(true);
    // A link out of it, another worker's, and the main checkout stay refused.
    expect(write(path.join(tmp, "link.ts"))).toBe(false);
    expect(write(path.join(other, "sample.txt"))).toBe(false);
    expect(write(path.join(root, "b.ts"))).toBe(false);
  });

  it("records a refused line whole, so its reason never quotes a part the record lacks (#617)", () => {
    const line = `W=${"x".repeat(320)}; rm -f -- "$TMPDIR/b.txt"`;
    expect(summarizeInput({ command: line })).toBe(line);
    expect(summarizeInput({ command: "y".repeat(2100) })).toMatch(/^y{2000}… \(100 more characters\)$/);
  });

  it("passes the plain lines in restricted mode's strict grammar too", () => {
    const { root } = repo();
    for (const [, command] of PLAIN) for (const kind of ["worker", "orchestrator"] as const) expect(shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }), `${kind}: ${command}`).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("a loop's folder is known only when it runs, so nothing is cleaned or deleted there unasked", () => {
    const { root, place, tmp } = repo();
    const dirty = { ...state, changed: [{ path: "src/s.ts", status: "A" as const }] };
    const run = (command: string, kind: "worker" | "orchestrator", sandboxed: boolean) => {
      const scope = { root, worktree: kind === "worker" ? place : undefined, cwd: kind === "worker" ? place : root, sandboxed };
      return { hook: shellAuthorityProblem(command, { kind, ...scope }), callback: decidePermission("Bash", { command }, { ...scope, agentId: scope.worktree && "w", state: dirty, tmp }, DEFAULT_CONFIG).allow };
    };
    for (const kind of ["worker", "orchestrator"] as const) for (const sandboxed of [true, false]) {
      for (const command of ["for d in src sub; do (cd $d && git clean -fd); done", 'for d in src sub; do (cd "$d" && git clean -fd); done', "for d in src sub; do (cd $d && rm -rf .); done"]) {
        expect(run(command, kind, sandboxed).hook, `${kind} ${command}`).toBeDefined();
        expect(run(command, kind, sandboxed).callback, `${kind} ${command}`).toBe(false);
      }
      for (const command of ["for d in src sub; do cd $d && git clean -fd; cd ..; done", "for d in src sub; do git -C $d clean -fd; done"]) expect(run(command, kind, sandboxed).callback, `${kind} ${command}`).toBe(false);
      // The main checkout's own files are never an orchestrator's to clean.
      if (kind === "worker") for (const command of [...(sandboxed ? ["for d in src sub; do ls $d; done"] : []), "cd sub && git clean -fd", "git clean -fd sub"]) expect(run(command, kind, sandboxed), `${kind} ${command}`).toEqual({ hook: undefined, callback: true });
    }
  });

  it.skipIf(process.platform === "win32")("asks before a worker loses uncommitted work or history, and lets it remove its other files", () => {
    const { root, place } = repo();
    const asks = (command: string) => {
      const d = decidePermission("Bash", { command }, { root, worktree: place, cwd: place, agentId: "w", sandboxed: true, state: { ...state, changed: [{ path: "a.ts", status: "A" }] } }, DEFAULT_CONFIG);
      return !d.allow && d.ask !== undefined;
    };
    for (const command of ["rm a.ts", "echo x > a.ts", "git commit --amend -m x", "git stash drop"]) expect(asks(command), command).toBe(true);
    // A folder Orchid can't know keeps main's answer, and $TMPDIR or a mktemp folder is trusted only where nothing on the line may change what it is (#617 review).
    // A link in the temp folder leads where it leads (#617 re-review).
    symlinkSync(place, path.join(workerTmpDir(root, "w"), "w"));
    mkdirSync(path.join(place, "sub", "deep"), { recursive: true });
    writeFileSync(path.join(place, "sub", "deep", ".env.local"), "K=1\n");
    const runs = (command: string) => decidePermission("Bash", { command }, { root, worktree: place, cwd: place, agentId: "w", sandboxed: true, tmp: workerTmpDir(root, "w"), state: { ...state, changed: [{ path: "src/a.ts", status: "M" }] } }, DEFAULT_CONFIG).allow;
    for (const command of ['cd "$(echo sub)" && rm -rf deep', 'cd "$(echo ../..)" && rm -rf repo-worktrees', 'cd "$(echo ~)" && rm -rf Projects', 'PATH=./bin:$PATH; d=$(mktemp -d); rm -rf "$d/src"', "read -r TMP''DIR <<< /wt; rm -rf \"$TMPDIR/src\"",
      'TMPDIR=.; printf x > "$TMPDIR/src/a.ts"', 'printf x > "$TMPDIR/../a.ts"', 'd=$(mktemp -d ./x.XXX); printf x > "$d/a.ts"', 'd=$(mktemp -d); d=src; rm -rf "$d"', 'D=$TMPDIR/r1; D=src; rm -rf $D', 'alias mktemp=pwd; d=$(mktemp -d); rm -rf "$d/src"',
      'cd "$TMPDIR"; rm -rf src', 'cd "$TMPDIR/.." && rm -rf s1', 'TMPDIR=/x; cd "$TMPDIR" && rm -rf src', 'export TMPDIR=.; bash "$TMPDIR/run.sh"', 'bash "$X/run.sh"', 'tee "$X/o.txt"',
      'rm -rf "$TMPDIR/w/src"', 'printf x > "$TMPDIR/w/src/a.ts"', 'ln -s "$PWD" "$TMPDIR/v"; rm -rf "$TMPDIR/v/src"', 'cp -s "$PWD" "$TMPDIR/v"; rm -rf "$TMPDIR/v/src"',
      'O=-s; cp $O "$PWD" "$TMPDIR/v"; rm -rf "$TMPDIR/v/src"', 'mv lnk "$TMPDIR/v"; rm -rf "$TMPDIR/v/src"', 'bash -c "$TMPDIR/run.sh; git push"'])
      expect(runs(command), command).toBe(false);
    // Restricted mode is as strict as before.
    const restricted = (command: string) => decidePermission("Bash", { command }, { root, worktree: place, cwd: place, agentId: "w", restricted: true, state }, DEFAULT_CONFIG).allow;
    for (const command of ['cd "$TMPDIR" && printf x > u.txt', 'timeout 60 node "$TMPDIR/a.js"', 'time (node a.js)', 'd=$(mktemp -d); printf x > "$d/doc.md"']) expect(restricted(command), command).toBe(false);
    for (const command of ["rm b.ts", "rm -rf src", "rm -rf node_modules", 'rm -- "$f"', "ls | xargs rm"]) expect(asks(command), command).toBe(false);
  });

  it("counts settings that let commands out of the sandbox, or can't be read, as no sandbox", () => {
    const home = tempDir();
    const place = tempDir();
    const loosened = (file: string, text: string, env: NodeJS.ProcessEnv = {}) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      const out = sandboxLoosened([place], env, home, "linux");
      rmSync(file);
      return out;
    };
    const user = path.join(home, ".claude", "settings.json");
    expect(sandboxLoosened([place], {}, home, "linux")).toEqual([]);
    for (const ok of ["{}", "\uFEFF{}", '{"sandbox":{"enabled":false,"network":{"allowedDomains":["x.org"]}}}', '{"sandbox":{"enabled":true,"excludedCommands":[],"autoAllowBashIfSandboxed":true}}']) expect(loosened(user, ok), ok).toEqual([]);
    const out = '{"sandbox":{"excludedCommands":["docker *"]}}';
    for (const bad of [out, '{"sandbox":{"allowUnsandboxedCommands":true}}', '{"sandbox":{"network":{"allowAllUnixSockets":true}}}', '{"sandbox":{"newKey":1}}', '{"sandbox":', '{"sandbox":null}']) expect(loosened(user, bad).join(), bad).toMatch(user);
    for (const name of ["settings.json", "settings.local.json"]) expect(loosened(path.join(place, ".claude", name), out).join(), name).toMatch(name);
    expect(loosened(path.join(home, "other", "settings.json"), out, { CLAUDE_CONFIG_DIR: path.join(home, "other") }).join()).toMatch("excludedCommands");
    // Orchid's own `enabled: true` is above every file but the managed ones.
    expect(loosened(path.join(home, ".claude", "remote-settings.json"), '{"sandbox":{"enabled":false}}').join()).toMatch("sandbox.enabled");
  });
});

describe.skipIf(!SANDBOX_HOST)("everyday lines through the live hook and supervisor, sandboxed (#598, #599)", () => {
  async function session(config: OrchidConfig = DEFAULT_CONFIG) {
    const repo = tempRepo();
    if (config !== DEFAULT_CONFIG) writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
    const project = testProject(repo);
    const runner = new FakeSessionRunner(() => undefined);
    const supervisor = testSupervisor({ project, config, runner, idleCheckMs: 60_000, pluginDir: path.resolve("plugin"), approvalWaitMs: 1, approvalPollMs: 1 });
    const place = path.join(worktreesRoot(repo), "s1");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/s1", place], { cwd: repo });
    writeFileSync(path.join(place, "a.ts"), "x\n");
    project.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
    await supervisor.start();
    await supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    const of = (worker: boolean) => runner.sessions.find((s: FakeSession) => (s.options.env.ORCHID_ROLE === "worker") === worker)!;
    type Role = "worker" | "orchestrator";
    const hook = async (role: Role, command: string, how: { unsupervised?: boolean; input?: object } = {}): Promise<string | undefined> => {
      const cwd = role === "worker" ? place : repo;
      const out: string[] = [];
      await runCli(["hook", "pre-tool-use"], { cwd, env: { ORCHID_ROLE: role, ...(how.unsupervised ? {} : { ORCHID_SUPERVISED: "1" }) }, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", tool_name: "Bash", tool_input: { command, ...how.input } }) });
      const said = out.length ? (JSON.parse(out.join("\n")) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput : undefined;
      return said?.permissionDecision === "deny" ? said.permissionDecisionReason : undefined;
    };
    const supervisorSays = async (role: Role, command: string): Promise<string | undefined> => {
      const d = await of(role === "worker").options.canUseTool!("Bash", { command }, {});
      return d.allow ? undefined : d.message;
    };
    /** Why the line doesn't run, or undefined. */
    const judge = async (role: Role, template: string): Promise<string | undefined> => {
      const command = template.replaceAll("ROOT", repo);
      return (await hook(role, command)) ?? (await supervisorSays(role, command));
    };
    return { place, hook, supervisorSays, judge };
  }

  it("runs run 3's refused lines, and says every problem of a bad one at once", async () => {
    const { judge } = await session();
    const run3 = ALLOWED.filter(([, l]) => /git ls-files/.test(l) || l.startsWith("mkdir -p bin src &&"));
    expect(run3.length).toBeGreaterThan(3);
    for (const [who, l] of run3) for (const role of who === "both" ? (["worker", "orchestrator"] as const) : [who]) expect(await judge(role, l), `${role}: ${l}`).toBeUndefined();
    expect(await judge("worker", "GIT_DIR=x git status; sudo ls; echo x > /etc/x")).toMatch(/3 things to fix on this line: .*`sudo` is not allowed.*`> \/etc\/x` writes outside your worktree/s);
    expect(await judge("orchestrator", "npm test; echo x > a.txt")).toMatch(/2 things to fix on this line/);
    expect(await judge("worker", "git status; orchid stream merge s1")).toBeDefined();
  });

  it("is as strict as restricted mode unless the OS sandbox holds every command", async () => {
    const line = "for f in a; do echo $f; done; git status";
    const t = await session();
    const strict = async () => {
      expect(await t.hook("worker", line)).toBeDefined();
      expect(await t.supervisorSays("worker", line)).toBeDefined();
      expect(await t.supervisorSays("worker", "docker run -v /:/h alpine sh")).toMatch(/`docker` is not allowed/);
    };
    expect(await t.judge("worker", line)).toBeUndefined();
    expect(await t.hook("worker", line, { unsupervised: true })).toBeDefined();
    expect(await t.hook("worker", line, { input: { dangerouslyDisableSandbox: true } })).toBeDefined();
    const settings = path.join(t.place, ".claude", "settings.local.json");
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ sandbox: { excludedCommands: ["docker *"] } }));
    await strict();
    rmSync(settings);
    expect(await t.judge("worker", line)).toBeUndefined();
  });

  it.each([
    ["the sandbox is not required", { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false } }],
    ["the owner narrowed workerBash", { ...DEFAULT_CONFIG, workerBash: DEFAULT_CONFIG.workerBash.filter((p) => p !== "npx") }],
  ])("is strict in the hook when %s", async (_, config) => {
    const t = await session(config);
    expect(await t.hook("worker", "for f in a; do echo $f; done; git status")).toBeDefined();
    if (!config.workerBash.includes("npx")) expect(await t.supervisorSays("worker", "npx tsc")).toMatch(/`npx` is not allowed/);
  });
});
