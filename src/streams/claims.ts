import type { Ledger, Task } from "../ledger/ledger.js";
import { landingProof, savedPr, workState, type Proof } from "./work-state.js";

/**
 * Claims in the orchestrator's words. Before its text is posted, each sentence that says a known
 * task, issue or PR is fixed, landed, done, merged or shipped is checked against the ledger:
 * - the work has landed: the claim gets its proof (the merged PR or the commit) when it lacks one;
 * - it has not: the claim is rewritten as "built, not landed" (or, for work not built yet, gets a
 *   note saying where it is). The owner's first self-run review: work was called done while it
 *   sat on unmerged branches.
 * Conservative on purpose: a sentence that names nothing Orchid knows, or that is about the
 * future or negated ("once it is merged", "not done yet"), is left alone.
 */

const CLAIM = /\b(fixed|landed|done|merged|shipped|completed|finished|resolved)\b/i;
const HEDGE = /\b(not|never|no longer|once|when|until|after|before|will|would|should|could|can|to be|if|waiting|pending|soon|next)\b|n't\b/i;
const LINK = /https?:\/\/|\]\(/;

export interface ClaimLinks {
  commit?: (sha: string) => string | undefined;
}

export interface ClaimCheck {
  text: string;
  /** Sentences whose claim was rewritten or annotated, before and after. */
  rewritten: { before: string; after: string }[];
}

interface Ref {
  name: string;
  /** The tasks behind it; empty for a PR of a stream Orchid knows. */
  tasks: Task[];
  /** For a PR: whether its stream merged. */
  merged?: boolean;
  proof?: Proof;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function refsIn(ledger: Ledger, sentence: string, tasks: Task[]): Ref[] {
  const out: Ref[] = [];
  const named = new Set<string>();
  for (const m of sentence.matchAll(/\b(?:PR|pull request|pull)\s*#(\d+)/gi)) {
    const n = Number(m[1]);
    const stream = ledger.listStreams().find((s) => savedPr(ledger, s.id)?.number === n);
    if (!stream) continue;
    const pr = savedPr(ledger, stream.id)!;
    out.push({ name: `PR #${n}`, tasks: [], merged: stream.status === "merged", proof: { label: `PR #${n}`, url: pr.url || undefined } });
  }
  for (const m of sentence.matchAll(/(?<!PR\s*|pull request\s*|pull\s*)(?:issue\s*)?#(\d+)\b/gi)) {
    const n = Number(m[1]);
    const mine = tasks.filter((t) => t.issue === n && t.status !== "dropped");
    if (!mine.length) continue;
    out.push({ name: `#${n}`, tasks: mine });
    for (const t of mine) named.add(t.id);
  }
  for (const t of tasks) {
    if (named.has(t.id) || t.status === "dropped" || t.id.length < 2) continue;
    if (new RegExp(`(^|[^\\w-])${escapeRe(t.id)}(?![\\w-])`).test(sentence)) out.push({ name: t.id, tasks: [t] });
  }
  return out;
}

/** Where a reference's work is: landed with its proof, or a short reason it is not. */
function judge(ledger: Ledger, ref: Ref, links: ClaimLinks): { landed: true; proof?: Proof } | { landed: false; built: boolean; why: string } {
  if (!ref.tasks.length) return ref.merged ? { landed: true, proof: ref.proof } : { landed: false, built: true, why: `${ref.name} is not merged` };
  const behind = ref.tasks.map((t) => ({ t, state: workState(ledger, t) })).filter((x) => x.state !== "landed" && x.state !== "verified");
  if (!behind.length) return { landed: true, proof: landingProof(ledger, ref.tasks[0]!, links.commit) };
  const built = behind.every((x) => x.state === "built");
  const where = (t: Task) => {
    const stream = t.stream_id ? ledger.getStream(t.stream_id) : undefined;
    return stream?.branch ? ` on \`${stream.branch}\`` : "";
  };
  const why = behind.map(({ t, state }) => (state === "built" ? `${t.id} is built${where(t)}, not landed` : `${t.id} is ${t.status}`)).join("; ");
  return { landed: false, built, why };
}

const proofText = (p: Proof) => (p.url && !/^PR #/.test(p.label) ? `[${p.label}](<${p.url}>)` : p.label);

function checkSentence(ledger: Ledger, sentence: string, tasks: Task[], links: ClaimLinks): string {
  const claim = CLAIM.exec(sentence);
  if (!claim || HEDGE.test(sentence)) return sentence;
  const refs = refsIn(ledger, sentence, tasks);
  if (!refs.length) return sentence;
  const verdicts = refs.map((r) => ({ r, v: judge(ledger, r, links) }));
  const behind = verdicts.filter((x) => !x.v.landed);
  if (!behind.length) {
    if (LINK.test(sentence) || /\bPR\s*#\d+|\bcommit\s+[0-9a-f]{7,}/i.test(sentence)) return sentence;
    const proofs = [...new Set(verdicts.map((x) => (x.v.landed && x.v.proof ? proofText(x.v.proof) : undefined)).filter((p): p is string => !!p))];
    if (!proofs.length) return sentence;
    const [, body, end] = /^([\s\S]*?)([.!]?\s*)$/.exec(sentence)!;
    return `${body} (${proofs.join(", ")})${end}`;
  }
  const notes = behind.map((x) => (x.v.landed ? "" : x.v.why)).join("; ");
  if (behind.length === verdicts.length && behind.every((x) => !x.v.landed && x.v.built)) {
    const rewritten = sentence.replace(CLAIM, "built, not landed");
    const [, body, end] = /^([\s\S]*?)([.!]?\s*)$/.exec(rewritten)!;
    return `${body} (Orchid: ${notes})${end}`;
  }
  const [, body, end] = /^([\s\S]*?)([.!]?\s*)$/.exec(sentence)!;
  return `${body} (Orchid: ${notes})${end}`;
}

/** Check every claim in `text`; see the module comment. */
export function proveClaims(ledger: Ledger, text: string, links: ClaimLinks = {}): ClaimCheck {
  const tasks = ledger.listTasks();
  const rewritten: ClaimCheck["rewritten"] = [];
  // Sentences end at . ! ? or a line break; code spans are left as they are.
  const out = text.replace(/(?:[^\n.!?]|[.!?](?=[^\s.!?]))+[.!?]*[ \t]*/g, (sentence) => {
    if (sentence.includes("`") && /`[^`]*\b(done|merged)\b[^`]*`/.test(sentence)) return sentence;
    const after = checkSentence(ledger, sentence, tasks, links);
    if (after !== sentence) rewritten.push({ before: sentence.trim(), after: after.trim() });
    return after;
  });
  if (rewritten.length) ledger.logEvent("claim.checked", { rewritten });
  return { text: out, rewritten };
}
