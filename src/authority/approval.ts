import { commandPreview, hiddenValues, hidesMore, REDACTED, redactSecrets } from "../ledger/redact.js";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { consumeAnswer } from "../ledger/answers.js";
import type { Ledger, Question } from "../ledger/ledger.js";
import { own, quotedCommand, renderQuestionText, visible, type QuestionPart } from "../ledger/questions.js";
import { commandName, isOrchid } from "../shell/command-name.js";
import { mayExpand } from "../shell/glob.js";
import { namesText, UNKNOWN, walkCommands } from "../shell/walk.js";
import { placeChanges, unnamedLoss, UNTOLD, type PlaceState } from "./destructive.js";
import { sessionOpen } from "./session-record.js";
import { ownerAnswered } from "./tags.js";

/**
 * One owner question per command that needs their yes: a destructive command (destructive.ts) in
 * any mode, or, in restricted mode, any command past the read-only list (src/supervisor/restricted.ts).
 * No blanket approvals: the question shows the exact command, where it runs and who runs it, and
 * a yes covers that one invocation (the same text, folder and agent). Running it again later asks
 * again. The owner had approval fatigue before, so only these two classes ask at all.
 */

export const ALLOW = "Allow";
export const DENY = "Deny";
/** How long an agent's command waits for the answer before it is refused with the question's number. */
export const APPROVAL_WAIT_MS = 10 * 60_000;
/** The longest command the owner is asked to review, in characters (#707): a longer one is refused, so the agent splits it. */
export const MAX_REVIEW_COMMAND = 10_000;
/** How many of the things a command loses its question names; `orchid question show` lists them all. */
const LOST_SHOWN = 15;
/** A file's name as a sentence shows it: a line break in one would read as Orchid's next line. */
const oneLineName = (name: string) => visible(name).replace(/\n/g, "<U+000A>");
/** The same for a name an agent picked, quoted where it holds a space, so it never reads as Orchid's own words. */
const quotedName = (name: string) => (/\s/.test(name) ? `"${oneLineName(name).replaceAll('"', '\\"')}"` : oneLineName(name));
/** The file a loss starts with, and what Orchid says of it (destructive.ts lossOf). */
const lostName = (l: string) => l.replace(/^(.*?)( \((?:never committed|uncommitted changes)[^()]*\))?$/s, (_, name: string, how?: string) => (how ? quotedName(name) + how : oneLineName(name)));

export interface ApprovalAsk {
  /** `unseen`: the command may read what Orchid cannot see (tar reading an archive, #226 round 10). */
  kind: "destructive" | "restricted" | "unseen";
  command: string;
  cwd: string;
  /** The ledger agent, or "orchestrator". */
  agent: string;
  stream?: string;
  /** What the command does, in one line. */
  what: string;
  /** Why it needs the owner. */
  risk: string;
  /** What would be lost: files, commits. */
  lost?: string[];
  /** What the files it would lose hold now (contentOf): a yes is for that work, not for whatever has the same names later. */
  content?: string[];
  /** The session whose command it is: once it has ended, nothing of it runs or asks any more. */
  session?: string;
  /**
   * What the whole place holds (placeOf; null: Orchid couldn't read it), for a delete whose files Orchid
   * can't name, or a command that runs the agent's code past no sandbox. A worker that takes over gets
   * the yes for the second only if it found the place (`found`) as the last one left it, and the files
   * the command names (namedFiles) as they were when it was asked. `fresh`: Orchid makes the place anew
   * for each worker, so the next one finds it as this one did.
   */
  code?: { now: PlaceState | null; found?: PlaceState | null; named?: [name: string, id: string][]; fresh?: boolean };
  /** Names the files that differ between two of its trees (treeChanges). */
  between?: (then: string, now: string) => string[] | undefined;
  /** The commit, branch and tags a line that acts on history finds (historyOf): a worker that takes over gets the yes only for the same. Null: Orchid couldn't read them. */
  history?: string | null;
  /** Why the place could not be snapshotted, so a delete there can't be undone (WorkState.unsaved). */
  unsaved?: string;
  recommend: typeof ALLOW | typeof DENY;
  why: string;
  /** The latest snapshot of the agent's place (src/backup), named so the owner knows what can come back. */
  snapshot?: string;
  /** A reviewing or verifying agent's delete (#709): its result never waits for the answer. */
  optional?: boolean;
}

export const normalizeCommand = (c: string) => c.trim().replace(/\s+/g, " ");

/** The tag a request's question carries: one per exact command, folder and agent. */
export function approvalTag(a: Pick<ApprovalAsk, "command" | "cwd" | "agent">): string {
  return `approval:${createHash("sha256").update(`${normalizeCommand(a.command)}\0${a.cwd}\0${a.agent}`).digest("hex").slice(0, 16)}`;
}

/**
 * The owner's question for one command (round 11: it must read as plain sentences for every kind).
 * Its first line is "<who> asks to run a command that <risk>.", so every `risk` is what the command
 * does, said of it: a verb phrase ("rewrites or deletes git history", "may copy files from anywhere
 * on this computer ..."), never a sentence with its own subject. test/authority/approval-text.test.ts
 * renders each kind's question and checks it.
 */
export function approvalQuestionText(a: ApprovalAsk): string {
  return renderQuestionText(approvalQuestionParts(a));
}

/**
 * The question in parts (#503): the command is shown in Orchid's own fence as the thing to Allow or
 * Deny; every other field (who, where, what it does, what it loses) is a plain part, checked on its
 * own, so none of it can ask the owner to run a command.
 */
export function approvalQuestionParts(a: ApprovalAsk): QuestionPart[] {
  const more = (a.lost?.length ?? 0) - LOST_SHOWN;
  return [
    ...(a.agent === "orchestrator" ? [own`The orchestrator`] : [own`Agent `, a.agent]),
    ...(a.stream ? [own` (stream `, a.stream, own`)`] : []),
    own` asks to run a command that `,
    a.risk,
    own`.\n\n`,
    quotedCommand(a.command),
    own`\nIn: `,
    redactSecrets(a.cwd),
    own`\nIt: `,
    redactSecrets(oneLineName(a.what)),
    ...(a.lost?.length ? [own`\nWould lose: `, redactSecrets(a.lost.slice(0, LOST_SHOWN).map(lostName).join(", "))] : []),
    ...(more > 0 ? [own`, and ${more} more (\`orchid question show\` with this question's number lists them all)`] : []),
    ...(unnamedLoss(a.lost) ? [own`\nOrchid can't tell which files that is, so if anything in its folder changes before it runs, you are asked again. The agent was told to name the files instead.`] : []),
    ...(a.kind === "destructive" ? [own`\nOn Allow, Orchid saves an undo point before it runs: \`orchid undo\` with this question's number puts things back.`] : []),
    ...(a.snapshot ? [own`\nLatest snapshot: `, a.snapshot] : []),
    ...(a.optional ? [own`\nThe review does not wait for this: without your Allow the command does not run, and the review is recorded as it is.`] : []),
    own`\nAllow covers this one run only.`,
  ];
}

export interface ApprovalState {
  /** withdrawn, ended: the question was taken back, or its session ended, while the command waited (awaitApproval only). changing: not asked again, since its files outran two yeses and still change. unknown: allowed, but Orchid can't read the place to tell whether that still fits. */
  status: "approved" | "denied" | "pending" | "withdrawn" | "ended" | "changing" | "unknown";
  question: Question;
  /** Why the owner's last yes, which no run has used, does not cover this one. */
  since?: string;
  /** What it would lose is among that. */
  moved?: boolean;
}

/** The most of a command v0.7.0 showed, with nothing to say it was cut. */
const SHOWN_BEFORE = 1500;

/** What v0.7.0 kept of a request, for a yes it got that is still unused. It cut a longer command short, so no yes to one counts. */
const oldDigest = (a: ApprovalAsk) => (a.command.length > SHOWN_BEFORE ? "" : createHash("sha256").update(JSON.stringify([a.kind, a.command, a.cwd, a.stream ?? null, a.what, a.risk, a.lost ?? []])).digest("hex"));

/** The exact command: the question's tag makes no difference between a space and a line break. */
const exactly = (a: ApprovalAsk) => createHash("sha256").update(a.command).digest("hex");

/**
 * What a worker was started to do, by the supervisor's own worker.started record: never the agents'
 * rows, which agents can change. A checking agent's work is the commit it checks, so it has a head.
 */
export interface WorkerWork {
  agent: string;
  task?: string;
  type: string;
  place: string;
  head?: string;
}

/** Whether two workers were started for the very same work. With neither a task nor a commit to tell, only the same agent's is. */
export const sameWork = (a: WorkerWork, b: WorkerWork) => a.type === b.type && a.place === b.place && a.task === b.task && a.head === b.head && (!!(a.task ?? a.head) || a.agent === b.agent);

/** The sessions before `me` of its type in its place that Orchid no longer has open, its own agent's too. */
function endedBefore(ledger: Ledger, me: WorkerWork): WorkerWork[] {
  return ledger
    .eventsSince(0, "worker.started")
    .map((e) => e.payload as unknown as WorkerWork & { session: string })
    .filter((w) => w.place === me.place && w.type === me.type && !sessionOpen(ledger, String(w.session)));
}

/** The questions whose yes a run used: Orchid recorded that it let the command run, or v0.7.0's hook the undo point it ran after. Nothing else says so (#708). */
export const usedYeses = (ledger: Ledger) => new Set([...ledger.eventsSince(0, "approval.used").map((e) => Number(e.payload.question)), ...ledger.eventsSince(0, "undo.saved").map((e) => Number(e.payload.id))]);

/** What each thing the command would lose holds, as its request records it: enough to tell later which changed. */
const marksOf = (a: ApprovalAsk) => (a.content ?? []).map((c) => createHash("sha256").update(c).digest("hex").slice(0, 16));

/** A few names, then a count, for a message. */
const some = (names: string[]) => redactSecrets(names.slice(0, 5).map((n) => (n === UNTOLD ? n : quotedName(n))).join(", ")) + (names.length > 5 ? ` and ${names.length - 5} more` : "");

/** The files the command names, as its request records them. */
const namesOf = (a: ApprovalAsk) => (a.code?.named ?? []).map(([name, id]) => [redactSecrets(name), id] as [string, string]);

/** What an approval.asked event keeps of its request. */
interface Request {
  about: string;
  content?: string[];
  /** Null: Orchid could not read the place. */
  files?: PlaceState | null;
  /** How the worker that asked found its place, where Orchid makes that afresh for the next one. */
  found?: PlaceState;
  named?: [name: string, id: string][];
  history?: string;
}

interface Difference {
  /** What is not as it was then, for the owner; undefined when an answer to it covers this run. */
  differs?: QuestionPart[];
  /** Something the command would lose is among that. */
  moved?: boolean;
  /** Nothing differs that Orchid can tell, but it can't read the place now. */
  unknown?: boolean;
}

/**
 * What of `ask` is not as its request `p` was. A run that would lose less than the owner saw, and
 * nothing else, is covered: the rest was committed meanwhile, say. For one a worker takes over, what
 * the command runs or acts on is compared too: `left` is each way the place may be with no one having
 * touched it since (requestsOf).
 */
function difference(ask: ApprovalAsk, p: Request, same: boolean, left?: PlaceState[]): Difference {
  if (!p.content) return same && p.about === oldDigest(ask) ? {} : { differs: [own`an older Orchid asked it, and kept less about it`] };
  const then = new Set(p.content);
  const lost = marksOf(ask).flatMap((m, i) => (then.has(m) ? [] : [ask.content![i]!.split("\0")[0]!]));
  const why: QuestionPart[][] = [];
  if (!same) why.push([own`it was asked for other work`]);
  if (p.about !== exactly(ask)) why.push([own`its spaces or line breaks are not the same`]);
  if (lost.length) why.push([own`what it would lose changed since: `, some(lost)]);
  // For files Orchid can't name, any change in the place counts, whoever made it.
  const [was, now] = unnamedLoss(ask.lost) ? [[p.files ?? NOWHERE], ask.code?.now ?? null] : left && ask.code ? [left, ask.code.found ?? null] : [[]];
  const files = now ? changedSince(was, now, ask.between) : [];
  if (was[0] === NOWHERE && was.length === 1 && now) why.push([own`Orchid could not read its folder when it was asked`]);
  if (files.length) why.push([own`files in its folder changed since: `, some(files)]);
  const moved = lost.length > 0 || (files.length > 0 && unnamedLoss(ask.lost));
  if (left && ask.code) {
    // One that was not there then counts too: the owner never saw what is written in it.
    const [was, is] = [new Map(p.named), new Map(namesOf(ask))];
    const named = p.named ? [...new Set([...was.keys(), ...is.keys()])].filter((name) => was.get(name) !== is.get(name)) : [];
    if (named.length) why.push([own`a file it names changed since: `, some(named)]);
  }
  if (left && ask.history && ask.history !== p.history) why.push(p.history ? [own`it runs git, and its folder is at another commit or branch, or has other tags, than then`] : [own`Orchid could not read its commit, branch and tags when it was asked`]);
  if (why.length) return { differs: why.flatMap((w, i) => (i ? [own`; `, ...w] : w)), moved };
  return now === null || (left && ask.history === null) ? { unknown: true } : {};
}

/** What differs from the likest of these looks at a place: none where one is the same. */
const changedSince = (then: PlaceState[], now: PlaceState, between: ApprovalAsk["between"]) =>
  then.filter((t) => t.tree).map((t) => placeChanges(t, now, between ?? (() => undefined))).sort((a, b) => a.length - b.length)[0] ?? [];

interface Asked extends Difference {
  q: Question;
  /** Asked for this same work: by this agent, or by one it took over from (#615, #708). */
  same: boolean;
}

/**
 * Every request made in this agent's place by it, or by an ended worker of its type, oldest first,
 * with whether it was for the same work and, when this session took it over, how the place may be with
 * no one having touched it since: as the last worker whose session closed with it unused left it, or
 * else as it was when it was asked; or, made afresh, as the one that asked found it.
 */
function requestsOf(ledger: Ledger, agent: string): { q: Question; agent: string; p: Request; same: boolean; left?: PlaceState[] }[] {
  const starts = ledger.eventsSince(0, "worker.started").map((e) => ({ at: e.id, work: e.payload as unknown as WorkerWork }));
  const last = starts.filter((s) => s.work.agent === agent).at(-1);
  const me = last?.work;
  const others = new Set((me ? endedBefore(ledger, me) : []).map((w) => w.agent));
  const lefts = ledger.eventsSince(0, "approval.left");
  return ledger.eventsSince(0, "approval.asked").flatMap((e) => {
    const by = String(e.payload.agent);
    const q = by === agent || others.has(by) ? ledger.getQuestion(Number(e.payload.question)) : undefined;
    if (!q) return [];
    const p = e.payload as unknown as Request;
    const asker = starts.filter((s) => s.work.agent === by && s.at < e.id).at(-1);
    const takenOver = !!asker && !!last && asker.at !== last.at;
    const closed = lefts.filter((l) => (l.payload.questions as number[]).includes(q.id)).at(-1)?.payload.files as PlaceState | undefined;
    const left = takenOver ? [closed ?? p.files ?? NOWHERE, ...(p.found ? [p.found] : [])] : undefined;
    return [{ q, agent: by, p, same: !takenOver || sameWork(asker.work, me!), ...(left ? { left } : {}) }];
  });
}

/** A place Orchid could not read: no other is like it. */
const NOWHERE: PlaceState = { tree: "", large: [], nested: [] };

/**
 * Every time this same command was asked about in this folder, oldest first. The question's tag holds
 * the whole line, secrets included, so no text kept shortened or redacted is ever compared.
 */
const askedBefore = (ledger: Ledger, ask: ApprovalAsk): Asked[] =>
  requestsOf(ledger, ask.agent)
    .filter((r) => r.q.agent_id === approvalTag({ ...ask, agent: r.agent }))
    .map(({ q, p, same, left }) => ({ q, same, ...difference(ask, p, same, left) }));

/** Whether this is the owner's Allow, and no run has used it. */
const unusedYes = (used: Set<number>, q: Question) => ownerAnswered(q) && q.answer === ALLOW && !used.has(q.id);

/**
 * The requests a worker's closing session leaves to the next one: not run, whatever the answer so far,
 * and asked by it or taken over with the place as `found`. How it leaves the place is then what the
 * next worker's is compared with (approval.left), so its own work loses no yes (#708).
 */
export function leftOver(ledger: Ledger, agent: string, found: PlaceState | null | undefined, between: ApprovalAsk["between"]): number[] {
  const alive = usable(ledger);
  return requestsOf(ledger, agent)
    .filter(({ q, p, same, left }) => same && p.files !== undefined && alive(q) && (!left || (!!found && left[0] !== NOWHERE && !changedSince(left, found, between).length)))
    .map(({ q }) => q.id);
}

/** Whether a worker about to start takes over a request that may still get, or has, a yes no run used. */
export function takesOver(ledger: Ledger, me: WorkerWork): boolean {
  const before = new Set(endedBefore(ledger, me).filter((w) => sameWork(w, me)).map((w) => w.agent));
  const alive = usable(ledger);
  return before.size > 0 && ledger.eventsSince(0, "approval.asked").some((e) => before.has(String(e.payload.agent)) && alive(ledger.getQuestion(Number(e.payload.question))));
}

/** Tells the questions whose yes, given or still to come, a run may use. */
function usable(ledger: Ledger): (q: Question | undefined) => boolean {
  const [replaced, used] = [replacedBy(ledger), usedYeses(ledger)];
  return (q) => !!q && !replaced.has(q.id) && !used.has(q.id) && q.status !== "cancelled";
}

/** Questions asked again as another, by its number: an answer to them covers nothing any more. */
const replacedBy = (ledger: Ledger) => new Map(ledger.eventsSince(0, "approval.asked").flatMap((e) => ((e.payload.replaces as number[] | undefined) ?? []).map((id) => [id, Number(e.payload.question)] as const)));

/** Why the owner is asked about a command they were asked about before. */
function askedAgain(used: Set<number>, last: Asked | undefined): QuestionPart[] {
  if (!last) return [];
  const { q } = last;
  const why = last.differs ? [own` It is asked again because `, ...last.differs, own`.`] : [];
  if (q.status === "open") return !last.same ? [] : [own`\nThis replaces your open request (#${q.id}).`, ...why];
  if (!ownerAnswered(q)) return [];
  if (q.answer !== ALLOW) return [own`\nYou denied this before (#${q.id}).`, ...why];
  return used.has(q.id) ? [own`\nYour earlier Allow (#${q.id}) covered one run, and it was used.`] : [own`\nYou allowed this before (#${q.id}) and it never ran.`, ...why];
}

/**
 * What the owner decided about commands of the workers `me` takes over from (#617, #708): a restart
 * ends the worker that asked, and its replacement writes its own line, which no answer can match.
 * Told to the replacement, so it can run an allowed line once, exactly, and leaves a denied one. A
 * line kept without its secret is in neither list: it is asked about again (#508).
 */
export function carriedDecisions(ledger: Ledger, me: WorkerWork): { question: number; command: string; cwd: string; allowed: boolean }[] {
  const ended = new Set(endedBefore(ledger, me).filter((w) => sameWork(w, me)).map((w) => w.agent));
  const [replaced, used] = [replacedBy(ledger), usedYeses(ledger)];
  const out = new Map<string, { question: number; command: string; cwd: string; allowed: boolean }>();
  for (const e of ended.size ? ledger.eventsSince(0, "approval.asked") : []) {
    const p = e.payload as { question?: number; command?: string; cwd?: string; agent?: string };
    if (!ended.has(String(p.agent)) || typeof p.command !== "string") continue;
    const q = ledger.getQuestion(Number(p.question));
    const cwd = String(p.cwd);
    if (q?.agent_id !== approvalTag({ command: p.command, cwd, agent: String(p.agent) })) continue;
    // Only the last word on each line counts.
    const line = JSON.stringify([p.command, cwd]);
    out.delete(line);
    if (!ownerAnswered(q) || replaced.has(q.id) || (q.answer === ALLOW && used.has(q.id))) continue;
    out.set(line, { question: q.id, command: p.command, cwd, allowed: q.answer === ALLOW });
  }
  return [...out.values()];
}

/** The `orchid` commands that record what a check found. */
const RESULTS = new Set(["review done", "review finding", "task review", "task verify", "task repro"]);

/** The result a line records beside its other commands, such as `orchid review done`; none when it does nothing else. A line Orchid cannot read records none: its question shows it whole. */
function recordsResult(command: string, cwd: string): string | undefined {
  let result: string | undefined;
  let more = false;
  walkCommands(
    command,
    cwd,
    (words) => {
      const at = isOrchid(words[0]!) ? 1 : commandName(words[0]!) === "node" && isOrchid(words[1] ?? "") ? 2 : undefined;
      const sub = at && words.slice(at, at + 2).join(" ");
      if (sub && RESULTS.has(sub)) result ??= `orchid ${sub}`;
      else more = true;
      return undefined;
    },
    () => undefined,
  );
  return more ? result : undefined;
}

/** Whether a redaction hides the program this line runs, or a file or folder that is there: the owner would decide on `[redacted]` (#707). */
function hidesName(command: string, cwd: string): boolean {
  const parts = hiddenValues(command).flatMap((v) => [v, namesText(v), namesText(v).split("/")[0]!]).filter(Boolean);
  if (!parts.length) return false;
  const holds = (text: string) => parts.some((v) => text.includes(v));
  const words = (text: string) => namesText(text).split(/[\s;&|<>()`]+/);
  const [raw, shown] = [words(command), words(redactSecrets(command).split(REDACTED).join("\0"))];
  const times = (all: string[], word: string) => all.filter((w) => w === word).length;
  // Hidden where the owner sees the word fewer times than the line has it, so one shown elsewhere is no excuse.
  const hidden = (word: string) => (raw.includes(word) ? times(raw, word) > times(shown, word) : holds(word) || redactSecrets(word) !== word);
  /** Whether `name`, or a folder on the way to it whose name is hidden too, is there. */
  const there = (dir: string, name: string) => {
    for (let at = name; at !== path.dirname(at) && (at === name || holds(at)); at = path.dirname(at)) {
      try {
        if (lstatSync(path.resolve(dir === UNKNOWN ? cwd : dir, at), { throwIfNoEntry: false })) return true;
      } catch {
        // No file has such a name.
      }
    }
    return false;
  };
  // A word may also name a file after a sign (`--file=x`, `@x`), or quote its name in code.
  const names = (dir: string, word: string, source = "") => !!word && hidden(word) && (mayExpand(source) || [word, ...[...word.matchAll(/[=@:,]/g)].map((m) => word.slice(m.index + 1)).filter(holds), ...parts.filter((v) => word.includes(v))].some((name) => there(dir, name)));
  if (raw.some((word) => names(cwd, word))) return true;
  return !!walkCommands<true>(
    command,
    cwd,
    (all, at, _depth, _dynamic, _patterns, sources) => hidden(all[0]!) || all.some((w, i) => names(at.dir, w, sources[i])) || Object.entries(at.env).some(([k, v]) => names(at.dir, `${k}=${v}`)) || undefined,
    () => undefined as unknown as true,
    0,
    (r, at) => names(at.dir, r.target.text, r.target.source) || undefined,
  );
}

/**
 * Why the owner is not asked about this command at all, or undefined. Both ways to ask check it
 * first. They could not review it, since it is too long or a redaction would cover part of it (#707),
 * it would hold a check's result until they answer (#709), or it is a delete Orchid could not undo.
 * The agent is told what to do instead.
 */
export function askProblem(ask: Pick<ApprovalAsk, "kind" | "command" | "cwd" | "unsaved">): string | undefined {
  if (ask.kind === "destructive" && ask.unsaved) return `Orchid could not save a snapshot of the files here first (${ask.unsaved}), so it could not undo this command. Nothing was asked, nothing ran, and a yes the owner already gave for it is still unused. If that names a file, let Orchid read it or move it out of this folder. Then run the same command again.`;
  const result = recordsResult(ask.command, ask.cwd);
  if (result) return `This line needs the owner's yes, and it also records a check's result (\`${result}\`), which must not wait for them. Nothing was asked and nothing ran. Record the result on its own first; then run the rest on its own, only if it is still needed.`;
  if (hidesMore(ask.command)) return "This command needs the owner's yes, but hiding the secret in it would hide part of this command from them too (the hidden text has a space, a line break or shell syntax in it), so nothing was asked and nothing ran. Take the secret from an environment variable or a file, so the command shows only its name, and run it again.";
  if (ask.command.length > MAX_REVIEW_COMMAND) return `This command needs the owner's yes, but at ${ask.command.length} characters it is too long for the owner to review (at most ${MAX_REVIEW_COMMAND}), so nothing was asked and nothing ran. Split it into smaller commands and run each on its own; only the ones that need the owner's yes ask for it.`;
  if (hidesName(ask.command, ask.cwd)) return "This command needs the owner's yes, but part of it looks like a secret, so they would see only [redacted] where it names the program it runs, or a file or folder that is here. Nothing was asked and nothing ran. Refer to it another way: by a pattern that leaves that part out, or rename it first. If it is a secret, take it from an environment variable or a file.";
  return undefined;
}

/** What an approval question's owner may want to know past its text (`orchid question show`): everything it would lose, and what came of it. */
export function approvalRecord(ledger: Ledger, q: Question): { lost: string[]; state: string } {
  const about = (kind: string) => ledger.eventsSince(0, kind).filter((e) => Number(e.payload.question ?? e.payload.id) === q.id).at(-1)?.payload;
  const asked = about("approval.asked");
  const why = about("question.cancelled")?.why;
  const by = replacedBy(ledger).get(q.id);
  const state =
    q.status === "open" ? "Waiting for your answer."
    : q.status === "cancelled" ? `Withdrawn${why ? `: ${String(why)}` : ""}${by ? ` (question #${by})` : ""}.`
    : !asked ? `Answered: ${q.answer ?? ""}`
    : usedYeses(ledger).has(q.id) ? (q.answer === ALLOW ? "Allowed, and it ran once. That yes is used." : `It ran once, before you changed your answer to ${q.answer ?? ""}.`)
    : q.answer !== ALLOW ? `Answered: ${q.answer ?? ""}. The command did not run.`
    : by ? `Allowed, but it never ran: question #${by} replaced it.` : "Allowed; it has not run yet.";
  return { lost: Array.isArray(asked?.lost) ? asked.lost.map((l) => renderQuestionText([String(l)])) : [], state };
}

/**
 * Where this exact invocation stands: an owner answer not used yet (approved or denied), an open
 * question (pending), or a new question when there is neither. An answer covers one thing only: the
 * same line, in the same folder, for the same work, losing nothing the owner did not see. It is found
 * by those, so it holds for the worker that takes over (askedBefore) and for no other; anything that
 * differs asks again and says why. A yes is used by useApproval, not here. The callers check
 * askProblem first. One transaction, so two processes never ask twice; the comparison may run git,
 * which none may hold up, so it comes first, and again if another process asked meanwhile.
 */
export function requestApproval(ledger: Ledger, ask: ApprovalAsk): ApprovalState {
  const newest = () => ledger.eventsSince(0, "approval.asked").at(-1)?.id;
  for (;;) {
    const last = newest();
    const before = askedBefore(ledger, ask);
    const state = ledger.transaction(() => (newest() === last ? request(ledger, ask, before.map((b) => ({ ...b, q: ledger.getQuestion(b.q.id)! }))) : undefined));
    if (state) return state;
  }
}

function request(ledger: Ledger, ask: ApprovalAsk, before: Asked[]): ApprovalState {
  const tag = approvalTag(ask);
  const [replaced, used] = [replacedBy(ledger), usedYeses(ledger)];
  const live = before.filter((b) => !b.differs && !replaced.has(b.q.id)).at(-1);
  if (live?.q.status === "open") return { status: "pending", question: live.q };
  if (live && unusedYes(used, live.q)) return { status: live.unknown ? "unknown" : "approved", question: live.q };
  if (live && ownerAnswered(live.q) && live.q.answer !== ALLOW) {
    // Each worker is told of a No once, even one an earlier worker was told of; asking for it again on purpose reaches the owner.
    const told = ledger.eventsSince(0, "approval.denied").some((e) => e.payload.question === live.q.id && e.payload.agent === ask.agent);
    if (!live.q.acted_at || !told) {
      ledger.logEvent("approval.denied", { question: live.q.id, agent: ask.agent }, "supervisor");
      return { status: "denied", question: consumeAnswer(ledger, live.q)! };
    }
  }
  // This work's own requests first: what differs from another's is no news to the owner.
  const mine = before.filter((b) => b.same);
  const last = mine.at(-1) ?? before.at(-1);
  const lost = last?.differs && unusedYes(used, last.q) ? { since: renderQuestionText(last.differs), moved: !!last.moved } : undefined;
  const kept: Request = { about: exactly(ask), content: marksOf(ask), ...(ask.code ? { files: ask.code.now, ...(ask.code.fresh && ask.code.found ? { found: ask.code.found } : {}) } : {}), ...(ask.code?.named ? { named: namesOf(ask) } : {}), ...(ask.history ? { history: ask.history } : {}) };
  // Files that something keeps writing outrun every yes: after two, the owner is asked again only once two tries in a row find them the same.
  const outrun = (b: Asked | undefined) => !!b?.moved && unusedYes(used, b.q);
  if (outrun(mine.at(-1)) && outrun(mine.at(-2))) {
    const held = ledger.eventsSince(0, "approval.held").filter((e) => e.payload.question === last!.q.id).at(-1)?.payload as unknown as Request | undefined;
    if (!held || difference({ ...ask, between: undefined }, held, true).differs) {
      ledger.logEvent("approval.held", { question: last!.q.id, agent: ask.agent, ...kept }, "supervisor");
      return { status: "changing", question: last!.q, ...lost };
    }
  }
  const again = askedAgain(used, last);
  // What this request takes the place of: an open question is withdrawn, and a yes nobody used covers nothing any more.
  const replaces = before.filter((b) => b.same && !replaced.has(b.q.id) && (b.q.status === "open" || unusedYes(used, b.q))).map((b) => b.q.id);
  for (const b of before) if (b.same && b.q.status === "open") ledger.cancelQuestion(b.q.id, "the command, or what it would lose, changed, so it was asked again");
  const question = ledger.askQuestion({
    agent_id: tag,
    subject: tag,
    text: [...approvalQuestionParts(ask), ...again],
    options: [ALLOW, DENY],
    recommend: ask.recommend,
    why: ask.why,
    unblocks: [ask.agent, own`'s command: `, quotedCommand(commandPreview(normalizeCommand(ask.command), 80), true)],
  });
  ledger.logEvent("approval.asked", { question: question.id, kind: ask.kind, command: redactSecrets(ask.command), cwd: ask.cwd, agent: ask.agent, ...kept, ...(ask.optional ? { optional: true } : {}), lost: (ask.lost ?? []).map((l) => redactSecrets(oneLineName(l))), ...(replaces.length ? { replaces } : {}) }, "supervisor");
  return { status: "pending", question, ...lost };
}

/** Whether the session whose command this is has ended: the owner's answer is then for the next worker (#708). */
export const sessionGone = (ledger: Ledger, ask: Pick<ApprovalAsk, "session">) => ask.session !== undefined && !sessionOpen(ledger, ask.session);

/** Wait for the owner's answer to this invocation, up to `waitMs`. */
export async function awaitApproval(ledger: Ledger, ask: ApprovalAsk, options: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<ApprovalState> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = now() + (options.waitMs ?? APPROVAL_WAIT_MS);
  let state = requestApproval(ledger, ask);
  while (state.status === "pending" && now() < until) {
    await sleep(options.pollMs ?? 1000);
    // Only an answer is worth asking about again: a question withdrawn meanwhile is not asked a second time by the run it was withdrawn from.
    const q = ledger.getQuestion(state.question.id);
    if (sessionGone(ledger, ask)) state = { status: "ended", question: state.question };
    else if (q?.status === "cancelled") state = { status: "withdrawn", question: q };
    else if (q?.status !== "open") state = requestApproval(ledger, ask);
  }
  return state;
}

/** How an agent gets past files that change after each yes. */
const HOLD_STILL = "Stop what writes there first, or name files that stay as they are.";

/** What the agent is told when the yes to `question` does not cover its command as `ask` finds it just before the run; undefined when it does. */
export function changedMessage(ledger: Ledger, ask: ApprovalAsk, question: number): string | undefined {
  const was = askedBefore(ledger, ask).find((b) => b.q.id === question);
  if (was?.unknown) return approvalMessage(ask, { status: "unknown", question: was.q });
  return was?.differs && `This command changed after the owner was asked, because ${renderQuestionText(was.differs)}, so it did not run and their yes was not used.${was.moved ? ` ${HOLD_STILL}` : ""} Look at what changed. If you still need the command, run exactly the same line again: the owner is asked about it as it is now.`;
}

/** What is said for a command whose session ended before it ran. */
export const ENDED = "The session this command came from has ended, so it did not run. If the owner allows it, their yes stays unused for the next worker.";

/** What the agent is told about a command that may not run now; undefined when it is approved. */
export function approvalMessage(ask: ApprovalAsk, { status, question: q, since, moved }: ApprovalState): string | undefined {
  const line = commandPreview(normalizeCommand(ask.command), 200);
  if (status === "approved") return undefined;
  if (status === "denied") return `The owner denied this command (question #${q.id}): ${line}. Do not run it again; find another way, or ask why with orchid question ask.`;
  if (status === "ended") return ENDED;
  if (status === "unknown") return `The owner allowed this command (question #${q.id}), but Orchid could not read the files here to tell whether they are as they were then (${ask.unsaved ?? "git could not read this folder's commit, branch or tags"}), so it did not run and the yes is still unused: ${line}. If that names a file, let Orchid read it or move it out of this folder. Then run exactly the same command again.`;
  if (status === "withdrawn") return `The owner was not asked to the end about this command (question #${q.id} was withdrawn), so it did not run: ${line}. Run it again if you still need it; that asks anew.`;
  if (status === "changing") return `The owner allowed this command twice, and what it would lose changed each time before it ran (now: ${since}), so they were not asked again and it did not run: ${line}. ${HOLD_STILL} Then run it twice: once two tries in a row find the same files, the owner is asked.`;
  const more = [
    ...(since ? [` Their last yes no longer covers it, because ${since}.${moved ? ` ${HOLD_STILL}` : ""}`] : []),
    ...(unnamedLoss(ask.lost) ? [" Orchid can't tell which files this deletes, so any change in this folder before it runs asks them again: name the files instead."] : []),
  ].join("");
  if (ask.optional) return `Asked the owner to approve: ${line} (question #${q.id}). It has not run.${more} Your review does not wait for this: leave the files where they are, record your findings and verdict now, and finish. If a check really needs it, run exactly the same command again later; it runs only once they chose Allow.`;
  return `Waiting for the owner to approve: ${line} (question #${q.id}).${more} Run exactly the same command again once they answer; it runs only if they chose Allow, and only that once. Meanwhile work on something else.`;
}
