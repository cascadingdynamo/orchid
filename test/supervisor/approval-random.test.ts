import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { approvalRecord, forgetAllSessions, OWNER, worktreesRoot } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { GitWorktreeSource } from "../../src/git/worktrees.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { git, tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";
import { budget } from "../time-budget.js";

/**
 * Random sequences over an approval (#707, #708), through the real supervisor and ledger, judged by
 * an oracle written from what the owner is promised, never from the code:
 *   A1 an Allow runs only the command the owner saw, once, for a session that is still open;
 *   A2 it counts as used only when it ran;   A3 a worker's own work never loses it;
 *   A4 when it no longer fits, the agent and the owner read why;   A5 what can't be read is not run.
 * git and the snapshots are played from memory, so a run costs no process; the files are real.
 * More seeds: APPROVAL_SEEDS=5000 npx vitest run test/supervisor/approval-random.test.ts
 */
type Files = Record<string, string>;

const repo = vi.hoisted(() => ({
  place: "", head: "", branch: "", committed: {} as Files, trees: new Map<string, Files>(), broken: false,
  /** Called at every look at the place, before it is read and, with what it found, after. */
  before: () => {}, after: (_files: Files | undefined) => {}, read: (): Files => ({}),
  /** For what never changes here: done once, not at every start. */
  once: <A extends unknown[], R>(fn: (...of: A) => R) => {
    const said = new Map<string, R>();
    return (...of: A): R => (said.has(JSON.stringify(of)) || said.set(JSON.stringify(of), fn(...of)), said.get(JSON.stringify(of))!);
  },
}));

vi.mock("../../src/backup/index.js", async (load) => ({
  ...(await load<object>()),
  withBackupLease: (_l: unknown, _r: unknown, fn: () => unknown) => fn(),
  latestSnapshots: () => new Map(),
  clonePlaces: () => new Map(),
  currentTips: () => ({}),
  largeFiles: () => [],
  worktreeHead: () => repo.head,
  worktreeBranch: () => repo.branch,
  backupNow: () => {
    repo.before();
    if (repo.broken) throw Object.assign(new Error("Command failed: git add"), { stderr: 'error: open("locked"): Permission denied\n' });
    const files = repo.read();
    const tree = createHash("sha1").update(JSON.stringify(Object.entries(files).sort())).digest("hex");
    repo.trees.set(tree, files);
    repo.after(files);
    return { ref: "refs/snapshots/s1/1", commit: tree, tree, skipped: [], nested: [] };
  },
  snapshotChanges: (_root: string, commit: string) => {
    const files = repo.trees.get(commit)!;
    return [...new Set([...Object.keys(files), ...Object.keys(repo.committed)])].flatMap((p) =>
      files[p] === repo.committed[p] ? [] : [{ path: p, status: files[p] === undefined ? "D" : repo.committed[p] === undefined ? "A" : "M", ...(files[p] === undefined ? {} : { blob: createHash("sha1").update(files[p]!).digest("hex") }) }]);
  },
  treeChanges: (_root: string, a: string, b: string) => differing(repo.trees.get(a)!, repo.trees.get(b)!),
}));
vi.mock("../../src/git/admin.js", async (load) => {
  const real = await load<typeof import("../../src/git/admin.js")>();
  const make = repo.once((..._of: unknown[]) => ({ made: false }));
  return {
    ...real,
    copyOwnerSessionFiles: repo.once(real.copyOwnerSessionFiles),
    ensureOrchestratorPlace: (...of: Parameters<typeof real.ensureOrchestratorPlace>) => {
      const place = make(...of.slice(1));
      if (!place.made) real.ensureOrchestratorPlace(...of);
      place.made = true;
    },
  };
});
vi.mock("../../src/git/gate-read.js", async (load) => {
  const real = await load<typeof import("../../src/git/gate-read.js")>();
  return {
    ...real,
    remoteUrl: repo.once(real.remoteUrl),
    treeFiles: (_root: string, _rev: string, rel: string) => ({ ok: true, out: Object.keys(repo.committed).filter((f) => f === rel) }),
    remoteBranchesWith: () => ({ ok: true, out: [] }),
    commits: () => ({ ok: true, out: [] }),
    commitAt: () => ({ ok: true, out: undefined }),
  };
});

function differing(a: Files, b: Files): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]).sort();
}

// ---- The oracle ----

/** The agent's place, as the owner could look at it. What git ignores is not in it. */
interface World {
  files: Files;
  committed: Files;
  /** The commit, the branch and the tags. */
  history: string;
  broken: boolean;
}
interface Session {
  id: string;
  task: string;
  open: boolean;
  /** What it found as it started, or when Orchid could first see its place. */
  found?: Files;
  /** What Orchid last saw there. */
  seen?: Files;
}
interface Asked {
  id: number;
  line: string;
  by: Session;
  at: World;
  /** How the place should be when the next worker comes: as the last one left it. Undefined: Orchid never saw it. */
  left?: Files;
  answer?: string;
  ran: boolean;
  /** Asked again as another, while it was open or an unused yes: it stands for nothing any more. */
  replaced?: boolean;
}

/** What each line does: the files it deletes ("*": some Orchid can't name), the one it names, whether it acts on history. */
const LINES: Record<string, { deletes?: string; names?: string; history?: boolean; restricted?: boolean }> = {
  "rm junk.txt": { deletes: "junk.txt", names: "junk.txt" },
  "rm  junk.txt": { deletes: "junk.txt", names: "junk.txt" },
  "git clean -f junk.txt": { deletes: "junk.txt", names: "junk.txt" },
  "rm ./*.tmp": { deletes: "*" },
  "node build.js": { names: "build.js", restricted: true },
  "git tag v1": { history: true, restricted: true },
};
const same = (line: string) => line.replace(/\s+/g, " ");

/** The files `line` would lose for good: only what no commit holds. */
function loses(line: string, w: World): string[] {
  const { deletes } = LINES[line]!;
  const work = Object.keys(w.files).filter((f) => w.files[f] !== w.committed[f]);
  // git clean leaves a file a commit holds alone.
  return !deletes ? [] : deletes === "*" ? ["*"] : work.filter((f) => f === deletes && !(line.startsWith("git clean") && f in w.committed));
}

/** Why the owner's yes to `q` is not for this run, in words both texts must hold; empty when it is (A1, A3, A4). */
function unlike(q: Asked, line: string, s: Session, w: World, restricted: boolean): string[] {
  const out: string[] = [];
  if (q.line !== line) out.push("spaces or line breaks");
  const [then, now] = [loses(line, q.at), loses(line, w)];
  if (now[0] === "*") out.push(...(then.length ? differing(q.at.files, w.files) : ["*"]));
  else out.push(...now.filter((f) => !then.includes(f) || q.at.files[f] !== w.files[f]));
  // The asking worker may change what it likes meanwhile; the one that takes over gets what was left to it.
  if (s === q.by || !(restricted || LINES[line]!.history)) return out;
  if (now[0] !== "*") out.push(...(!q.left ? ["could not read its folder"] : differing(q.left, s.found ?? {})));
  const { names, history } = LINES[line]!;
  if (names && q.at.files[names] !== w.files[names]) out.push(names);
  if (history && (q.at.broken || q.at.history !== w.history)) out.push(q.at.broken ? "could not read its commit" : "another commit or branch");
  return [...new Set(out)];
}

// ---- The world ----

class Broken extends Error {}
const LISTS_RM: OrchidConfig = { ...DEFAULT_CONFIG, workerBash: [...DEFAULT_CONFIG.workerBash, "rm"] };
const RESTRICTED: OrchidConfig = { ...LISTS_RM, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: [] } } };
const WORKER_FILES = ["junk.txt", "other.txt", "build.js", "x.tmp", "cache.log"];

function random(seed: number) {
  let a = seed * 0x9e3779b1;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (p: number) => next() < p, of: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
}

/** One random sequence of `steps`; throws Broken with what was promised and what came before. */
async function sequence(root: string, seed: number, steps: number): Promise<void> {
  const r = random(seed);
  const restricted = r.chance(0.5);
  const lines = Object.keys(LINES).filter((l) => restricted || !LINES[l]!.restricted);
  const place = path.join(worktreesRoot(root), "s1");
  const tags = path.join(root, ".git/refs/tags");
  const trace: string[] = [];
  const fail = (what: string): never => {
    throw new Broken(`${what}\nseed ${seed}, ${restricted ? "restricted" : "sandboxed"}:\n  ${trace.join("\n  ")}`);
  };

  rmSync(path.join(root, ".orchid"), { recursive: true, force: true });
  mkdirSync(path.join(root, ".orchid"));
  for (const f of readdirSync(tags)) rmSync(path.join(tags, f));
  for (const f of WORKER_FILES) rmSync(path.join(place, f), { force: true });
  const put = (f: string, text: string) => writeFileSync(path.join(place, f), text);
  Object.assign(repo, { place, head: "c1".padEnd(40, "0"), branch: "orchid/s1", broken: false, before: () => {}, after: () => {} });
  repo.trees.clear();
  repo.read = () => Object.fromEntries(WORKER_FILES.filter((f) => !f.endsWith(".log") && existsSync(path.join(place, f))).map((f) => [f, readFileSync(path.join(place, f), "utf8")]));
  put("build.js", "build 0");
  repo.committed = repo.read();
  for (const f of WORKER_FILES) if (f !== "build.js") put(f, `${f} 0`);
  const world = (): World => ({ files: repo.read(), committed: repo.committed, history: [repo.head, repo.branch, ...readdirSync(tags)].join(" "), broken: repo.broken });

  const runner = new FakeSessionRunner((_m, s) => (s.options.env.ORCHID_ROLE === "worker" ? new Promise<void>(() => {}) : undefined));
  if (restricted) runner.support = { supported: false, missing: ["bwrap"], reason: "the sandbox needs bwrap, which is not installed" };
  // Read at each command: a run waits for the owner, or comes back at once to be tried again.
  let waitMs = 0;
  let project = testProject(root);
  project.ledger.addStream({ id: "s1", display_name: "Parser", branch: "orchid/s1" });
  for (const id of ["T1", "T2"]) project.ledger.addTask({ id, title: id, status: "running", stream_id: "s1" });
  const make = async () => {
    const options = { project, config: restricted ? RESTRICTED : LISTS_RM, runner, idleCheckMs: 60_000, approvalWaitMs: 0, approvalPollMs: 1, pluginDir: path.resolve("plugin") };
    Object.defineProperty(options, "approvalWaitMs", { get: () => waitMs });
    const s = testSupervisor(options);
    await s.start();
    return s;
  };
  let supervisor = await make();

  const asked: Asked[] = [];
  let me: Session | undefined;
  let workers = 0;
  /** The one Orchid's stop cut off, which may be started again. */
  let stopped: Session | undefined;
  let seen = world();
  const text = (id: number) => project.ledger.getQuestion(id)!.text;
  const session = (s: Session) => runner.sessions.filter((x) => x.options.env.ORCHID_AGENT_ID === s.id).at(-1)!;
  const standing = (line: string, task: string) => asked.filter((q) => same(q.line) === same(line) && q.by.task === task && !q.replaced);
  /** The question whose answer counts for this run: the last one about the line as it is now, or else the last one. */
  const counts = (line: string, s: Session, among = standing(line, s.task)) => among.filter((q) => !unlike(q, line, s, world(), restricted).length).at(-1) ?? among.at(-1);
  /** Take note of what was asked since, about the place as it was last seen. */
  const note = () => {
    if (!project.ledger.isOpen) return;
    for (const e of project.ledger.eventsSince(0, "approval.asked").slice(asked.length)) {
      const line = String(e.payload.command);
      for (const q of standing(line, me!.task)) q.replaced = !q.ran && (!q.answer || q.answer === "Allow");
      asked.push({ id: Number(e.payload.question), line, by: me!, at: seen, ...(seen.broken ? {} : { left: seen.files }), ran: false });
    }
  };
  let atLook: ((look: number) => void) | undefined;
  let looks = 0;
  repo.before = () => {
    note();
    atLook?.(++looks);
    seen = world();
  };
  repo.after = (files) => {
    if (!me?.open) return;
    me.found ??= files;
    me.seen = files;
  };

  const answer = (a: string, q = r.of(asked)) => {
    const now = project.ledger.getQuestion(q.id)!;
    if (now.status === "open") project.ledger.answerQuestion(q.id, a, OWNER);
    else if (now.status === "answered") project.ledger.changeAnswer(q.id, a, 3_600_000, OWNER);
    else return;
    trace.push(`the owner answers #${q.id}: ${a}`);
    q.answer = a;
  };
  const edit = (f = r.of(WORKER_FILES)) => {
    const v = r.of([0, 1, 2]);
    put(f, `${f} ${v}`);
    trace.push(`${f} becomes ${v}`);
  };
  /** The session's end, for any reason Orchid lives through: how it leaves the place, or how Orchid last saw it, is the next worker's to find. */
  const closing = () => {
    const s = me!;
    const now = repo.broken ? s.seen : repo.read();
    if (!now) return;
    for (const q of asked) if (q.by.task === s.task && !q.replaced && !q.ran && (q.by === s || (s.found && q.left && !differing(s.found, q.left).length))) q.left = now;
  };
  const kill = () => {
    trace.push("Orchid is killed");
    note();
    if (me) me.open = false;
    project.close();
  };
  const restart = async () => {
    project = testProject(root);
    forgetAllSessions(project.ledger);
    supervisor = await make();
    me = undefined;
  };

  /** Judge one run's outcome against the promises, at the moment it was decided. */
  const judge = (line: string, s: Session, outcome: { allow: boolean; message?: string }, q: Asked | undefined, others: { allow: boolean }[] = [], waited = false, due = true) => {
    const w = world();
    const message = outcome.message ?? "";
    const lost = loses(line, w);
    const free = !restricted && !lost.length && !w.broken;
    const why = q ? unlike(q, line, s, w, restricted) : [];
    const covered = !!q && q.answer === "Allow" && !q.ran && s.open && !why.length;
    if (outcome.allow && !free) {
      if (w.broken && LINES[line]!.deletes) fail(`A5: "${line}" ran while Orchid could not tell what it loses`);
      if (!covered) fail(`A1: "${line}" ran, but ${!s.open ? "its session had ended" : !q ? "the owner was never asked" : q.ran ? `the yes #${q.id} was used` : q.answer !== "Allow" ? `the owner said ${q.answer ?? "nothing"} to #${q.id}` : `the owner saw another state (#${q.id}): ${why.join(", ")}`}`);
      q!.ran = true;
    }
    // It lost nothing any more once it ran, on a yes it had already.
    if (outcome.allow && free && q) q.ran ||= project.ledger.eventsSince(0, "approval.used").some((e) => e.payload.question === q.id);
    if (!outcome.allow && !w.broken && s.open) {
      if (free && !waited) fail(`A3: "${line}" loses nothing, and was refused: ${message}`);
      if (covered && !others.some((o) => o.allow)) fail(`A3: the owner's yes #${q!.id} is for "${line}", and it was refused: ${message}`);
      if (!standing(line, s.task).length) fail(`A3: "${line}" was refused, and the owner was never asked: ${message}`);
      // A yes nobody used that no longer fits: both read why.
      if (q?.answer === "Allow" && !q.ran && why.length && !others.length && due) {
        const next = standing(line, s.task).at(-1)!;
        for (const [who, said] of [["the agent", message], ...(next === q ? [] : [["the owner", text(next.id)]])] as const) for (const x of why) if (!said.includes(x === "*" ? "whatever" : x)) fail(`A4: ${who} is not told that ${x} differs from what #${q.id} was asked about: ${said}`);
      }
    }
    if (asked.some((x) => x.at.broken && LINES[x.line]!.deletes)) fail(`A5: the owner was asked about a delete while Orchid could not tell what it loses`);
  };
  /** What the owner reads about each request is what happened (A2). */
  const records = () => {
    for (const q of asked) {
      const { state } = approvalRecord(project.ledger, project.ledger.getQuestion(q.id)!);
      if (/ran once/.test(state) !== q.ran) fail(`A2: #${q.id} ${q.ran ? "ran" : "never ran"}, and the owner reads: ${state}`);
      const about = /Your earlier Allow \(#(\d+)\) covered one run, and it was used/.exec(text(q.id));
      if (about && !asked.find((x) => x.id === Number(about[1]))!.ran) fail(`A2: #${about[1]} never ran, and #${q.id} says it was used`);
    }
  };
  /** What an allowed line does. */
  const effect = (line: string) => {
    for (const f of LINES[line]!.deletes === "*" ? ["x.tmp"] : LINES[line]!.deletes && !(line.startsWith("git clean") && "junk.txt" in repo.committed) ? ["junk.txt"] : []) rmSync(path.join(place, f), { force: true });
    if (line === "git tag v1") writeFileSync(path.join(tags, "v1"), `${repo.head}\n`);
  };

  interface Waiting {
    line: string;
    s: Session;
    q: Asked | undefined;
    done?: { allow: boolean; message?: string };
  }
  let waiting: Waiting | undefined;
  const start = (line: string): Waiting => {
    const w: Waiting = { line, s: me!, q: undefined };
    session(me!).options.canUseTool!("Bash", { command: line }, {}).then((p) => (w.done = p.allow ? { allow: true } : { allow: false, message: p.message }), (err: Error) => (w.done = { allow: false, message: `failed: ${err.message}` }));
    return w;
  };
  const turn = () => new Promise<void>((next) => setImmediate(next));
  /** The run that waits comes to its end once its question is answered. */
  const settle = async () => {
    const w = waiting;
    if (!w) return;
    // Its session over, it may end at once or linger: only an answer can make it run.
    if (!w.s.open) for (let i = 0; i < 50 && !w.done; i++) await turn();
    if (!w.done && project.ledger.isOpen && project.ledger.getQuestion(w.q!.id)!.status === "open") return;
    // Another run of the line took the answer first: this one asks anew, and waits on.
    for (let i = 0; i < 50 && !w.done; i++) await turn();
    note();
    const next = standing(w.line, w.s.task).at(-1);
    if (!w.done && next && next !== w.q && project.ledger.isOpen && project.ledger.getQuestion(next.id)!.status === "open") return void (w.q = next);
    waiting = undefined;
    await vi.waitFor(() => w.done ?? fail(`"${w.line}" still waits on #${w.q!.id}`), { interval: 1, timeout: 5000 });
    trace.push(`the waiting "${w.line}" of ${w.s.id} ${w.done!.allow ? "runs" : `is refused: ${w.done!.message}`}`);
    if (!project.ledger.isOpen) return;
    note();
    judge(w.line, w.s, w.done!, w.q, [], true);
    if (w.done!.allow) effect(w.line);
  };

  const run = async (times: number, wait: boolean) => {
    const line = r.of(lines);
    const s = me!;
    const all = standing(line, s.task);
    const allowed = all.at(-1)?.answer === "Allow";
    looks = 0;
    const at = r.chance(0.3) ? r.of([1, 2, 3]) : 0;
    const what = r.of(["kill", "answer", "edit"] as const);
    // Of two runs, one may be decided before an edit and one after, so they get none. The third look is the undo point's: a file that changes after it changes as the command starts.
    atLook = at ? (look) => {
      if (look !== at || !project.ledger.isOpen) return;
      if (what === "kill") kill();
      else if (what === "answer" && all.length) answer(r.of(["Allow", "Deny"]), all.at(-1));
      else if (what === "edit" && look < 3 && times === 1) edit();
    } : undefined;
    waitMs = wait ? 600_000 : 0;
    trace.push(`${s.id} (${s.task}) runs "${line}"${times > 1 ? " twice at once" : ""}${wait ? ", and waits" : ""}`);
    const runs = Array.from({ length: times }, () => start(line));
    for (let i = 0; i < 2000 && !(runs.every((x) => x.done) || (wait && looks && i > 5)); i++) await turn();
    atLook = undefined;
    if (!project.ledger.isOpen) return restart();
    const before = counts(line, s, all);
    note();
    if (!runs[0]!.done) {
      waiting = { ...runs[0]!, q: counts(line, s)! };
      Object.defineProperty(waiting, "done", { get: () => runs[0]!.done });
      return;
    }
    for (const x of runs) trace.push(x.done!.allow ? "  it runs" : `  refused: ${x.done!.message}`);
    // The one that ran is judged first: the other came too late for the same yes. One of two may have asked before a yes given meanwhile, so it had none to explain.
    const outcomes = runs.map((x) => x.done!).sort((a, b) => Number(b.allow) - Number(a.allow));
    outcomes.forEach((o, i) => judge(line, s, o, before, outcomes.slice(0, i), false, times === 1 || allowed));
    if (outcomes[0]!.allow) effect(line);
  };

  /** The worker does `fn` by a tool of its own: Orchid looks at its place first. */
  const work = async (fn: () => void) => {
    expect(await session(me!).options.canUseTool!("Write", { file_path: path.join(place, "other.txt"), content: "text\n" }, {})).toMatchObject({ allow: true });
    fn();
  };
  const close = async (how: () => unknown) => {
    closing();
    me!.open = false;
    const s = session(me!);
    how();
    await vi.waitFor(() => expect(s.closed).toBe(true), { interval: 1, timeout: 5000 });
    me = undefined;
  };
  let commits = 1;
  const newHead = () => (repo.head = `c${++commits}`.padEnd(40, "0"));

  const steps_: [weight: number, when: () => boolean, name: string, fn: () => unknown][] = [
    [8, () => !!me, "", () => run(1, false)],
    [3, () => !!me && !waiting, "", () => run(1, true)],
    [2, () => !!me && !waiting, "", () => run(2, false)],
    [5, () => !!me, "", () => work(edit)],
    [3, () => !!me, "the worker commits", () => work(() => ((repo.committed = repo.read()), newHead()))],
    [1, () => !!me, "the worker amends its commit", () => work(newHead)],
    [1, () => !!me, "the worker switches the branch", () => work(() => void (repo.branch = repo.branch === "orchid/s1" ? "other" : "orchid/s1"))],
    [2, () => !!me, "the worker ends", () => close(() => session(me!).endTurn())],
    [2, () => !!me, "the worker crashes", () => close(() => session(me!).crash())],
    [9, () => !me, "", async () => {
      const again = r.chance(0.3) ? stopped : undefined;
      stopped = undefined;
      const task = again?.task ?? (r.chance(0.85) ? "T1" : "T2");
      const s: Session = { id: again?.id ?? `w${++workers}`, task, open: true, ...(repo.broken ? {} : { found: repo.read() }) };
      trace.push(`${s.id} starts ${again ? "again " : ""}on ${task}`);
      if (!again) project.ledger.registerAgent({ id: s.id, role: "worker", task_id: task, stream_id: "s1", worktree_path: place, status: "queued" });
      await supervisor.startWorker({ agent: s.id, type: "orchid:implementer", prompt: "Do it." });
      me = s;
      // It is told of each yes that waits for it, and of no other.
      const prompt = session(s).options.systemPromptAppend!;
      for (const line of lines) {
        const q = standing(line, task).at(-1);
        const told = prompt.split("\n").includes(line);
        if (q?.line === line && told !== (!!q.answer && !(q.ran && q.answer === "Allow"))) fail(`A3: ${s.id} is ${told ? "" : "not "}told of #${q.id} (${q.answer ?? "open"}${q.ran ? ", used" : ""})`);
      }
    }],
    [1, () => true, "", () => (me && trace.push("unasked, as Claude Code's own settings let it:"), edit())],
    [9, () => asked.length > 0, "", () => answer(r.chance(0.75) ? "Allow" : "Deny", r.chance(0.7) ? asked.at(-1) : undefined)],
    [1, () => true, "", () => trace.push(`snapshots ${(repo.broken = !repo.broken) ? "fail" : "work again"}`)],
    [3, () => repo.broken, "snapshots work again", () => void (repo.broken = false)],
    [1, () => true, "Orchid is stopped and started", async () => {
      if (me) closing();
      if (me) me.open = false;
      stopped = me;
      await supervisor.stop();
      supervisor = await make();
      me = undefined;
    }],
    [1, () => true, "", async () => (kill(), await restart())],
  ];
  try {
    for (let i = 0; i < steps; i++) {
      const can = steps_.filter(([, when]) => when());
      const [, , name, fn] = r.of(can.flatMap((s) => Array<typeof s>(s[0]).fill(s)));
      if (name) trace.push(name);
      await within(fn, () => fail(`stuck after ${name || trace.at(-1)}`));
      note();
      await settle();
      records();
    }
  } finally {
    // What still waits ends with the ledger.
    await supervisor.stop();
    project.close();
    if (waiting) await vi.waitFor(() => expect(waiting!.done).toBeDefined(), { interval: 1, timeout: 5000 });
  }
}

/** A step that never ends is a finding too. */
async function within(fn: () => unknown, stuck: () => never): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => { try { stuck(); } catch (err) { reject(err as Error); } }, 20_000)));
  await Promise.race([Promise.resolve(fn()), late]).finally(() => clearTimeout(timer));
}

const SEEDS = Number(process.env.APPROVAL_SEEDS ?? 0);
const FROM = Number(process.env.APPROVAL_FROM ?? 1);
/** Each of these broke another promise when this test was written: a delete run unread, an Allow lost, or run for a session that had ended. */
const KEPT = [2, 3, 7, 71, 139, 146, 186, 222];

const SEQUENCES = SEEDS ? Array.from({ length: Math.ceil(SEEDS / 25) }, (_, n) => Array.from({ length: Math.min(25, SEEDS - n * 25) }, (_, i) => FROM + n * 25 + i)) : [KEPT];

it.each(SEQUENCES.map((seeds) => ({ seeds })))("whatever happens around an approval, the promises made to the owner hold ($seeds.0 and on)", { timeout: budget(45_000, "drives real supervisors through 320 random steps, 3 to 4 s alone") }, async ({ seeds }) => {
  const root = tempRepo();
  git(root, "worktree", "add", "-q", "-b", "orchid/s1", path.join(worktreesRoot(root), "s1"));
  vi.spyOn(GitWorktreeSource.prototype, "list").mockReturnValue(new GitWorktreeSource(root).list());
  const broken: string[] = [];
  for (const seed of seeds) await sequence(root, seed, 40).catch((err: Error) => broken.push(err instanceof Broken ? err.message : `seed ${seed}: ${err.stack}`));
  if (broken.length) throw new Error(`${broken.length} sequence(s) broke a promise.\n\n${broken.join("\n\n")}`);
});
