import type { ForgeLinks } from "../forge/forge.js";
import { MAX_MESSAGE, type ChatClient } from "./chat.js";

/**
 * Every link Orchid puts in Discord is made here, from the forge's one `ForgeLinks`.
 *
 * Issue and PR numbers in Discord posts become real links to the forge (a bare "#62" means a
 * channel to Discord, and is no help from a phone). Every post goes through the one wrapped
 * client, so task posts, stream threads, questions and alerts all get them, whoever wrote the
 * text. Only numbers a word marks as an issue or a PR are linked: "Question #3" and "run #12"
 * are Orchid's own numbers and stay as they are.
 */

const PULL_WORDS = "PRs?|pull requests?|MRs?|merge requests?";
const ISSUE_WORDS = "issues?|closes|closed|close|fixes|fixed|fix|resolves|resolved|resolve|ADRs?|decision:";
const LIST = "#\\d+(?:(?:\\s*,\\s*|\\s*,?\\s+(?:and|or)\\s+|\\s*\\/\\s*)#\\d+)*";
const REF = new RegExp(`\\b(${PULL_WORDS}|${ISSUE_WORDS})(\\s+)(${LIST})(?![\\w\\]])`, "gi");
const PULL = new RegExp(`^(?:${PULL_WORDS})$`, "i");
/** Code (fenced or inline) and links already written: left exactly as they are. */
const SKIP = /```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|<?https?:\/\/[^\s>]+>?/g;

function linkPlain(text: string, links: ForgeLinks): string {
  return text.replace(REF, (_all, word: string, space: string, list: string) => {
    const url = PULL.test(word) ? links.pull : links.issue;
    return `${word}${space}${list.replace(/#(\d+)/g, (_m, n: string) => `[#${n}](<${url(Number(n))}>)`)}`;
  });
}

/** `text` with each issue and PR reference linked to its page on the forge. */
export function linkRefs(text: string, links: ForgeLinks): string {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(SKIP)) {
    out += linkPlain(text.slice(at, m.index), links) + m[0];
    at = m.index! + m[0].length;
  }
  return out + linkPlain(text.slice(at), links);
}

/** Which argument of each posting method is the message text. Titles and names are left plain. */
const TEXT_ARG: Record<string, number> = {
  send: 1,
  sendAs: 2,
  sendWithButtons: 1,
  editMessage: 2,
  sendFile: 1,
  postFileInThread: 1,
  postFilesInThread: 1,
  sendWithSelect: 1,
  createForumPost: 2,
  createForumPostAs: 3,
  postInThread: 1,
  postInThreadAs: 2,
};

/** The client, with issue and PR references linked in everything it posts. */
export function linkingClient(client: ChatClient, links: ForgeLinks): ChatClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      const at = typeof prop === "string" ? TEXT_ARG[prop] : undefined;
      if (at === undefined) return value.bind(target);
      return (...args: unknown[]) => {
        const text = args[at];
        if (typeof text === "string") {
          const linked = linkRefs(text, links);
          // A link must never push a message over Discord's limit: then it goes out plain.
          args[at] = linked.length > MAX_MESSAGE && text.length <= MAX_MESSAGE ? text : linked;
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/**
 * Links Orchid writes on purpose: jump links to earlier messages and forum threads, and an
 * issue or PR under a label of its own. Without a URL (a client or project that has none) the
 * label stands alone. URLs go in <...> so Discord shows no preview card under them. Plain
 * numbers in text are linked by `linkRefs` instead.
 */
export class Links {
  constructor(
    private readonly client: Pick<ChatClient, "messageUrl">,
    private readonly web?: ForgeLinks,
  ) {}

  private md(label: string, url: string | undefined): string {
    return url ? `[${label}](<${url}>)` : label;
  }

  messageUrl(channelId: string | undefined, messageId: string | null | undefined): string | undefined {
    if (!channelId || !messageId || messageId === "push-fallback") return undefined;
    return this.client.messageUrl?.(channelId, messageId);
  }

  /** A label that jumps to a message. */
  message(label: string, channelId: string | undefined, messageId: string | null | undefined): string {
    return this.md(label, this.messageUrl(channelId, messageId));
  }

  /** A forum thread: its first message has the thread's id. */
  thread(label: string, threadId: string | undefined): string {
    return this.message(label, threadId, threadId);
  }

  issue(n: number, label = `#${n}`): string {
    return this.md(label, this.web?.issue(n));
  }

  pr(n: number, label = `PR #${n}`): string {
    return this.md(label, this.web?.pull(n));
  }

  commitUrl(sha: string): string | undefined {
    return this.web?.commit?.(sha);
  }

  /** `text` with issue and PR numbers linked (see `linkRefs`); unchanged without a forge. */
  refs(text: string): string {
    return this.web ? linkRefs(text, this.web) : text;
  }
}
