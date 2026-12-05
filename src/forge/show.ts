import type { IssueComment, IssueSource } from "../github/issues.js";
import type { PullRequests } from "./pulls.js";

/**
 * `orchid issues show` and `orchid pr show`: one issue or pull request as plain text, read
 * through the forge layer, so agents never need gh, glab or tea (the first real run refused
 * `gh issue view` and left agents unable to read an issue at all). Read-only.
 */

/** Long bodies and comments are cut, with a pointer to the page, so one read stays small. */
const BODY_MAX = 6000;
const COMMENT_MAX = 2000;

const cut = (text: string, max: number, url?: string) =>
  text.length <= max ? text : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters${url ? ` at ${url}` : ""}]`;

interface Thread {
  heading: string;
  state: string;
  labels: string[];
  url?: string;
  extra?: string;
  body: string;
  comments: IssueComment[];
}

function formatThread(t: Thread): string {
  const out = [t.heading, `State: ${t.state}${t.labels.length ? ` · Labels: ${t.labels.join(", ")}` : ""}`];
  if (t.extra) out.push(t.extra);
  if (t.url) out.push(t.url);
  out.push("", t.body.trim() ? cut(t.body.trim(), BODY_MAX, t.url) : "(no description)");
  out.push("", t.comments.length ? `Last ${t.comments.length} comment${t.comments.length === 1 ? "" : "s"}:` : "No comments.");
  for (const c of t.comments) out.push("", `${c.author}${c.at ? `, ${c.at.slice(0, 16).replace("T", " ")}` : ""}:`, cut(c.body.trim(), COMMENT_MAX, t.url));
  return out.join("\n");
}

export async function showIssue(source: IssueSource, number: number, comments = 5): Promise<string> {
  const issue = await source.get(number);
  if (!issue) throw new Error(`No issue #${number} (or this login cannot read it).`);
  return formatThread({
    heading: `#${issue.number} ${issue.title}`,
    state: issue.state === "closed" && issue.stateReason ? `closed (${issue.stateReason.replace("_", " ")})` : issue.state,
    labels: issue.labels,
    url: issue.url,
    extra: issue.milestone ? `Milestone: ${issue.milestone}` : undefined,
    body: issue.body ?? "",
    comments: comments > 0 ? await source.comments(number, comments) : [],
  });
}

export async function showPull(pulls: PullRequests, number: number, comments = 5): Promise<string> {
  const pr = await pulls.get(number);
  if (!pr) throw new Error(`No pull request #${number} (or this login cannot read it).`);
  return formatThread({
    heading: `PR #${pr.number} ${pr.title}`,
    state: pr.merged ? "merged" : pr.state,
    labels: pr.labels ?? [],
    url: pr.url,
    extra: `${pr.head} → ${pr.base}${pr.headSha ? ` at ${pr.headSha.slice(0, 10)}` : ""}`,
    body: pr.body,
    comments: comments > 0 ? await pulls.comments(number, comments) : [],
  });
}
