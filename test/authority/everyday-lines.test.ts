import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem, worktreesRoot } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { FakeSessionRunner, type FakeSession } from "../../src/supervisor/fake.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import type { StartOptions } from "../../src/supervisor/session.js";
import { deal, SANDBOX_HOST, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * The everyday lines (#598, #599): what agents type, through every check a sandboxed session's line
 * meets: the PreToolUse hook (`orchid hook pre-tool-use`), then the supervisor's canUseTool. A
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
  ["both", "(cd sub && git status)"],
  ["both", "git log --oneline | head -5"],
  ["worker", "npm test && git push"],
  ["both", "set -euo pipefail; git status"],
  ["both", "set -e && set -o pipefail && set -x && git status"],
  ["both", "if git diff --quiet; then echo clean; fi"],
  ["both", "if git diff --quiet; then echo same; elif true; then git status; else git log; fi"],
  ["both", "until git diff --quiet; do git status; done"],
  ["both", "! git diff --quiet"],
  ["both", "git status; ls"],
  ["worker", "git status && make test"],
  ["both", "command -v git >/dev/null && git --version"],
  ["both", "if [ -d .git ]; then git status; fi"],
  ["both", "git diff --quiet || echo changed"],
  ["both", "git log HEAD~1 -- 'src/*.ts' && git show HEAD@{1}:README.md"],
  ["worker", "git add '*.ts' && git diff --cached --stat > /dev/null 2>&1"],
  ["worker", "mkdir -p out && git diff > out/d.patch"],
  ["both", "{ git status; git log -1; }"],
  ["both", "grep -rn git README.md"],
  ["both", "which git"],
  ["worker", "type git && man git"],
  ["both", "[[ -d .git ]] && git status"],
  ["both", "[[ -n x ]] && [[ 1 -lt 2 ]] && git status"],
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
  ["worker", "cp a.ts src/a2.ts && mv src/a2.ts src/a3.ts && rm -f src/a3.ts"],
  ["worker", "cp -r src lib && touch lib/new.ts && chmod +x lib/new.ts"],
  ["worker", "cp -r src lib; sed -i 's/a/b/' lib/s.ts && cp lib/s.ts . && mv lib lib2 && cp -R lib2/* sub/"],
  ["worker", "sed -i 's/a/b/' a.ts"],
  ["worker", "sed -i -E 's/^(import .*);$/\\1/' src/*.ts && git diff --stat"],
  ["worker", "echo hi > a.txt; printf '%s\\n' x >> a.txt; tee b.txt < a.txt > /dev/null"],
  ["worker", "cat > \"$TMPDIR/probe.mjs\" <<'E'\nconsole.log(1)\nE\nnode \"$TMPDIR/probe.mjs\""],
  ["worker", "d=$(mktemp -d); echo x > \"$d/a.md\"; node src/cli.js \"$d\"; echo \"exit $?\""],
  ["worker", "for n in one two; do mkdir -p \"test/$n\"; echo \"# $n\" > \"test/$n/a.md\"; done"],
  ["worker", "cat > PLACE/src/y.ts <<'E'\nexport {};\nE"],
  ["worker", "python3 - <<'E'\nimport json\nprint(json.load(open('package.json'))['name'])\nE"],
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
  ["worker", "orchid run test --task t --stream s1 -- npm test"],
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
  ["worker", "git status; orchid stream merge s1"],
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
  ["worker", "for f in *; do rm -rf \"$f\"; done"],
  ["worker", "ls | xargs rm -rf"],
  ["both", "$x foo"],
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
  ["orchestrator", "cat <(npm test)"],
  ["orchestrator", "case x in x) npm test;; esac"],
  ["orchestrator", "for f in a; do node -e \"$f\"; done"],
];

const SLICES = 8;

describe.skipIf(!SANDBOX_HOST)("everyday lines through the hook and the supervisor, sandboxed (#598, #599)", () => {
  async function session(config: OrchidConfig = DEFAULT_CONFIG) {
    const repo = tempRepo();
    if (config !== DEFAULT_CONFIG) writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify(config));
    const project = testProject(repo);
    const runner = new FakeSessionRunner(() => undefined);
    const supervisor = testSupervisor({ project, config, runner, idleCheckMs: 60_000, pluginDir: path.resolve("plugin"), approvalWaitMs: 1, approvalPollMs: 1 });
    const place = path.join(worktreesRoot(repo), "s1");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/s1", place], { cwd: repo });
    for (const at of [repo, place]) {
      for (const d of ["sub", "src"]) mkdirSync(path.join(at, d));
      for (const f of ["a.ts", "b.ts", "src/s.ts"]) writeFileSync(path.join(at, f), `${f}\n`);
    }
    project.ledger.registerAgent({ id: "w1", role: "worker", worktree_path: place, status: "queued" });
    await supervisor.start();
    await supervisor.startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    const of = (worker: boolean) => runner.sessions.find((s: FakeSession) => (s.options.env.ORCHID_ROLE === "worker") === worker)!;
    /** Why the line doesn't run, or undefined. */
    const judge = async (role: "worker" | "orchestrator", template: string, how: { unsupervised?: boolean; input?: object } = {}): Promise<string | undefined> => {
      const cwd = role === "worker" ? place : repo;
      const command = template.replaceAll("ROOT", repo).replaceAll("PLACE", cwd);
      const out: string[] = [];
      await runCli(["hook", "pre-tool-use"], { cwd, env: { ORCHID_ROLE: role, ...(how.unsupervised ? {} : { ORCHID_SUPERVISED: "1" }) }, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", tool_name: "Bash", tool_input: { command, ...how.input } }) });
      const said = out.length ? (JSON.parse(out.join("\n")) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput : undefined;
      if (said?.permissionDecision === "deny") return `hook: ${said.permissionDecisionReason}`;
      const can: NonNullable<StartOptions["canUseTool"]> = of(role === "worker").options.canUseTool!;
      const d = await can("Bash", { command }, {});
      return d.allow ? undefined : `supervisor: ${d.message}`;
    };
    return { judge };
  }
  it("passes the plain lines in restricted mode's strict grammar too", () => {
    const repo = tempRepo();
    mkdirSync(path.join(repo, "sub"));
    for (const [, line] of PLAIN) for (const kind of ["worker", "orchestrator"] as const) expect(shellAuthorityProblem(line, { kind, root: repo, worktree: kind === "worker" ? repo : undefined, cwd: repo }), `${kind}: ${line}`).toBeUndefined();
  });

  it("names every problem in one refusal, the hook's and the supervisor's", async () => {
    const { judge } = await session();
    const why = await judge("worker", "GIT_DIR=x git status; sudo ls; echo x > /etc/x");
    expect(why).toMatch(/^hook: .*3 things to fix on this line: .*`sudo` is not allowed.*`> \/etc\/x` writes outside your worktree/s);
    expect(await judge("orchestrator", "npm test; echo x > a.txt")).toMatch(/2 things to fix on this line/);
  });

  it("judges as strictly as restricted mode unless the hook's session is surely sandboxed", async () => {
    const line = "for f in a; do echo $f; done; git status";
    const { judge } = await session();
    expect(await judge("worker", line)).toBeUndefined();
    expect(await judge("worker", line, { unsupervised: true })).toMatch(/^hook: /);
    expect(await judge("worker", line, { input: { dangerouslyDisableSandbox: true } })).toMatch(/^hook: /);
    const open = await session({ ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false } });
    expect(await open.judge("worker", line)).toMatch(/^hook: /);
  });

  it("holds a worker to workerBash once the owner takes a program off it", () => {
    const place = tempRepo();
    const ctx = { agentId: "w", worktree: place, root: place, cwd: place, sandboxed: true };
    const allow = (command: string, workerBash: string[]) => decidePermission("Bash", { command }, ctx, { ...DEFAULT_CONFIG, workerBash }).allow;
    expect(allow("mkdir x", [...DEFAULT_CONFIG.workerBash, "extra"])).toBe(true);
    expect(allow("mkdir x", ["git", "node"])).toBe(false);
    expect(allow("node x.js; git status", ["git", "node"])).toBe(true);
  });

  const roles = (v: Verdict) => (v === "both" ? (["worker", "orchestrator"] as const) : [v]);

  const slices = deal([...[...PLAIN, ...ALLOWED].map((x) => [true, ...x] as const), ...REFUSED.map((x) => [false, ...x] as const)], SLICES);
  it.each(slices.map((s, i) => [i + 1, s] as const))("runs what agents need and refuses what they may not do (slice %i)", async (_, slice) => {
    const { judge } = await session();
    const wrong: string[] = [];
    for (const [runs, who, line] of slice)
      for (const role of roles(who)) {
        const why = await judge(role, line);
        if (runs !== (why === undefined)) wrong.push(`${role} ${runs ? "refused" : "allowed"}: ${line}${why ? ` -> ${why}` : ""}`);
      }
    expect(wrong).toEqual([]);
  });
});
