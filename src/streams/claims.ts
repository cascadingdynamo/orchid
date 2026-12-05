import type { Ledger, Task } from "../ledger/ledger.js";
import { landingProof, savedPr, workState, type Proof } from "./work-state.js";

/**
 * Claims in the orchestrator's words. Before its text is posted, each clause that names a known
 * task, issue or PR together with a claim verb (fixed, landed, done, merged, shipped, completed,
 * finished, resolved, closed, wrapped up) is checked against the ledger:
 * - the work has landed: the clause gets its proof (the merged PR or the commit) when it lacks one;
 * - it has not: the clause gets a short note saying where the work is, "(#12: built, not landed
 *   yet)". The owner's first self-run review: work was called done while it sat on unmerged
 *   branches.
 * The orchestrator's words are never changed, only added to: swapping the verb once turned "I'm
 * done reading the docs for #13" into "I'm built, not landed reading ...". A clause is a claim only
 * when its subject and claim verb are in it, and a hedge ("not", "once", "will") counts only before
 * that verb in the same clause, so "Done with #12 when CI went green" is a claim and "Once PR #40
 * is merged, #12 closes" is not. A clause with a claim and no name of its own takes the names of
 * the clause before it when it opens with a pronoun ("Checked #12; it is complete.") or follows a
 * label ("#12: done."). A name the claim is not about ("the duplicate of #12") and a merge into a
 * working branch ("into the stream branch", "into orchid/parser") are no landing claims.
 * Questions, and names Orchid does not know, are left alone.
 */

const CLAIM = /\b(fixed|landed|done|merged|shipped|completed|complete|finished|resolved|closed|wrapped up)\b(?!\s+\w+ing\b)/i;
const HEDGE = /\b(not|never|no longer|once|when|until|after|before|will|would|should|could|can|to be|if|unless|waiting|pending|soon|next)\b|n't\b/i;
/** Where a clause ends: a comma or semicolon, or before a word that starts a new one. */
const CLAUSE_BREAK = /[,;:]\s*|\s+(?=(?:when|once|until|after|before|if|unless|while|because|since|so|but|then)\b)/gi;
const LINK = /https?:\/\/|\]\(/;
/** A clause whose subject is a pronoun for what the clause before it named: "Checked #12; it is complete." */
const PRONOUN_SUBJECT = /^\s*(?:it|it's|this|that|they|they're|both|all of them|each)\b/i;
/** A name that is not what the claim is about: "the duplicate of #12", "related to #12". */
const NOT_THE_SUBJECT = /\b(?:duplicates?|dupes?|dups?|copy|copies|clones?)\s+of\s+(?:issue\s*|PR\s*)?#\d+|\b(?:related|similar)\s+to\s+(?:issue\s*|PR\s*)?#\d+/gi;
/** A merge into a working branch, not onto the default one: not a landing. */
const INTERNAL_MERGE = /\binto\s+(?:the\s+|its\s+|their\s+|my\s+|our\s+)?(?:stream|feature|worker|worktree|topic|work)(?:'s)?\s+branch\b|\binto\s+(?:the\s+|its\s+)?worktree\b/i;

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

/** Where a reference's work is: landed with its proof, or a short note on where it is. */
function judge(ledger: Ledger, ref: Ref, links: ClaimLinks): { landed: true; proof?: Proof } | { landed: false; note: string } {
  if (!ref.tasks.length) return ref.merged ? { landed: true, proof: ref.proof } : { landed: false, note: `${ref.name}: not merged yet` };
  const behind = ref.tasks.map((t) => ({ t, state: workState(ledger, t) })).filter((x) => x.state !== "landed" && x.state !== "verified");
  if (!behind.length) return { landed: true, proof: landingProof(ledger, ref.tasks[0]!, links.commit) };
  const { t, state } = behind[0]!;
  if (state !== "built") return { landed: false, note: `${ref.name}: ${t.status}, not built yet` };
  const stream = t.stream_id ? ledger.getStream(t.stream_id) : undefined;
  return { landed: false, note: `${ref.name}: built${stream?.branch ? ` on \`${stream.branch}\`` : ""}, not landed yet` };
}

const proofText = (p: Proof) => (p.url && !/^PR #/.test(p.label) ? `[${p.label}](<${p.url}>)` : p.label);

/** Whether the clause merges into a working branch (a stream's, by name or by kind) rather than landing. */
function mergesInto(ledger: Ledger, clause: string): boolean {
  if (INTERNAL_MERGE.test(clause)) return true;
  const into = /\binto\s+`?([\w./-]+)`?/i.exec(clause)?.[1];
  return !!into && ledger.listStreams().some((st) => st.branch === into);
}

/** The names in a clause that its claim is about. */
const subjectsIn = (ledger: Ledger, clause: string, tasks: Task[]) => refsIn(ledger, clause.replace(NOT_THE_SUBJECT, ""), tasks);

/**
 * The clause with its proof or note added at its end, or undefined when it makes no claim.
 * `before` is what the clause before it named, for a claim whose subject is a pronoun or a label
 * ("#12: done.").
 */
function checkClause(ledger: Ledger, clause: string, sentence: string, tasks: Task[], links: ClaimLinks, before?: Ref[]): string | undefined {
  const claim = CLAIM.exec(clause);
  if (!claim) return undefined;
  if (HEDGE.test(clause.slice(0, claim.index))) return undefined;
  if (mergesInto(ledger, clause)) return undefined;
  let refs = subjectsIn(ledger, clause, tasks);
  if (!refs.length && before?.length) refs = before;
  if (!refs.length) return undefined;
  const verdicts = refs.map((r) => judge(ledger, r, links));
  const notes = verdicts.flatMap((v) => (v.landed ? [] : [v.note]));
  let add: string;
  if (notes.length) add = notes.join("; ");
  else {
    if (LINK.test(sentence) || /\bPR\s*#\d+|\bcommit\s+[0-9a-f]{7,}/i.test(sentence)) return undefined;
    const proofs = [...new Set(verdicts.map((v) => (v.landed && v.proof ? proofText(v.proof) : undefined)).filter((p): p is string => !!p))];
    if (!proofs.length) return undefined;
    add = proofs.join(", ");
  }
  const [, body, end] = /^([\s\S]*?)([.!]?\s*)$/.exec(clause)!;
  return `${body} (${add})${end}`;
}

function checkSentence(ledger: Ledger, sentence: string, tasks: Task[], links: ClaimLinks): string {
  if (/\?\s*$/.test(sentence) || !CLAIM.test(sentence)) return sentence;
  // Split into clauses, keeping each break with the clause before it, then check each alone.
  const parts: string[] = [];
  let at = 0;
  for (const m of sentence.matchAll(CLAUSE_BREAK)) {
    if (m.index! === 0) continue;
    parts.push(sentence.slice(at, m.index!), m[0]);
    at = m.index! + m[0].length;
  }
  parts.push(sentence.slice(at));
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    // A claim with no name of its own is about the clause before it when it opens with a pronoun ("it is
    // complete") or follows a label and a colon ("#12: done").
    const prev = i >= 2 ? subjectsIn(ledger, parts[i - 2]!, tasks) : undefined;
    const carries = i >= 2 && (PRONOUN_SUBJECT.test(parts[i]!) || /^:/.test(parts[i - 1]!.trim()));
    const after = checkClause(ledger, parts[i]!, sentence, tasks, links, carries ? prev : undefined);
    if (after !== undefined) {
      parts[i] = after;
      changed = true;
    }
  }
  return changed ? parts.join("") : sentence;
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
