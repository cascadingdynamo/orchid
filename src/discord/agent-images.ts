import { IMAGE_MAX_BYTES } from "../ledger/images.js";
import type { SeenImage } from "../ledger/agent-images.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import type { ChatClient } from "./chat.js";
import { report } from "../output/report.js";

/**
 * The pictures agents look at, posted silently in their stream's thread (#91). Pictures one agent
 * looks at within a minute share one post (Discord takes up to 10 files a message), and a stream
 * shows at most `perHour` pictures an hour, then one line saying the rest are not shown. The
 * pictures are recorded by the PostToolUse hook (src/ledger/agent-images.ts); this only posts.
 */

export const FILES_PER_POST = 10;

export interface AgentImageOptions {
  /** How long the first picture waits for others to join its post. */
  windowMs?: number;
  /** Pictures a stream shows per hour. */
  perHour?: number;
  now?: () => number;
}

export interface AgentImageDeps {
  ledger: Ledger;
  client: ChatClient;
  /** The stream's forum thread, created on first use. */
  thread: (stream: string) => Promise<string | undefined>;
  /** Whether the project shows agent images now (`discord.showAgentImages`). */
  enabled: () => boolean;
  /** A task by name, for people. */
  taskName: (task: Task) => string;
}

/** What a post showed, by message id, so a reply to it reaches its agent. */
export interface ImagePostRef {
  agent: string;
  stream: string;
  names: string[];
  /** When it was posted (ms), so old ones can be forgotten (pruneAgentImages). */
  at: number;
}

const HOUR = 3_600_000;

export function imagePostRef(ledger: Ledger, messageId: string): ImagePostRef | undefined {
  const raw = ledger.getSetting(`image.post:${messageId}`);
  return raw ? (JSON.parse(raw) as ImagePostRef) : undefined;
}

export class AgentImagePosts {
  private readonly groups = new Map<string, { first: number; images: SeenImage[] }>();

  constructor(
    private readonly deps: AgentImageDeps,
    private readonly o: AgentImageOptions = {},
  ) {}

  add(image: SeenImage): void {
    const key = `${image.stream}\n${image.agent}`;
    const group = this.groups.get(key) ?? { first: this.now(), images: [] };
    group.images.push(image);
    this.groups.set(key, group);
  }

  get waiting(): number {
    return [...this.groups.values()].reduce((n, g) => n + g.images.length, 0);
  }

  /** Post the groups whose minute is up or that are full; `force` posts all (on stop). */
  async flush(force = false): Promise<void> {
    const now = this.now();
    for (const [key, group] of [...this.groups]) {
      if (!force && now - group.first < (this.o.windowMs ?? 60_000) && group.images.length < FILES_PER_POST) continue;
      this.groups.delete(key);
      if (!this.deps.enabled() || !this.deps.client.postFilesInThread) continue;
      try {
        await this.post(group.images, now);
      } catch (err) {
        // The pictures stay in .orchid/images and the ledger; Discord is only the view.
        report("diagnostic", `posting an agent's pictures failed: ${(err as Error).message}`, { severity: "error" });
      }
    }
  }

  private async post(images: SeenImage[], now: number): Promise<void> {
    const { ledger, client } = this.deps;
    const { stream, agent } = images[0]!;
    const thread = await this.deps.thread(stream);
    if (!thread) return;
    const perHour = this.o.perHour ?? 20;
    const rateKey = `image.rate:${stream}`;
    let rate = JSON.parse(ledger.getSetting(rateKey) ?? "null") as { since: number; shown: number; said: boolean } | null;
    if (!rate || now - rate.since >= HOUR) rate = { since: now, shown: 0, said: false };
    const shown = images.slice(0, Math.max(0, perHour - rate.shown));
    for (const chunk of chunks(shown)) {
      const hintKey = `image.hint:${stream}`;
      const hint = ledger.getSetting(hintKey) ? "" : `\nReply to a picture to send ${agent} a note.`;
      const { id } = await client.postFilesInThread!(thread, this.text(chunk) + hint, chunk.map((i) => ({ path: i.file, name: i.name })), { silent: true });
      if (hint) ledger.setSetting(hintKey, "1");
      ledger.setSetting(`image.post:${id}`, JSON.stringify({ agent, stream, names: chunk.map((i) => i.name), at: now } satisfies ImagePostRef));
      rate.shown += chunk.length;
      // Counted per post, so a later post failing does not hand back what was already shown.
      ledger.setSetting(rateKey, JSON.stringify(rate));
    }
    if (shown.length < images.length && !rate.said) {
      rate.said = true;
      const until = Math.round((rate.since + HOUR) / 1000);
      await client.postFilesInThread!(thread, `Not showing more pictures from this stream until <t:${until}:t>: the limit is ${perHour} an hour.`, [], { silent: true });
    }
    ledger.setSetting(rateKey, JSON.stringify(rate));
  }

  /** One line of context: who looked, at what, for which task. */
  private text(images: SeenImage[]): string {
    const { agent, task: taskId } = images[0]!;
    const task = taskId ? this.deps.ledger.getTask(taskId) : undefined;
    const names = images.map((i) => `\`${i.name}\``);
    const what = names.length === 1 ? names[0] : `${names.length} pictures`;
    const working = task ? ` while working on ${this.deps.taskName(task)}` : "";
    return `${agent} looked at ${what}${working}${names.length > 1 ? `: ${names.join(", ")}` : ""}.`;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }
}

/** Posts of at most 10 files and at most the upload size between them. */
function chunks(images: SeenImage[]): SeenImage[][] {
  const out: SeenImage[][] = [];
  let cur: SeenImage[] = [];
  let bytes = 0;
  for (const img of images) {
    if (cur.length && (cur.length >= FILES_PER_POST || bytes + img.bytes > IMAGE_MAX_BYTES)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(img);
    bytes += img.bytes;
  }
  if (cur.length) out.push(cur);
  return out;
}
