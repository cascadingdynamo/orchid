import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { DISCORD_OWNER_LABEL, ownerInteraction } from "../authority/applied.js";
import { keepImage, readImage } from "./images.js";
import type { Agent, Ledger, LedgerEvent } from "./ledger.js";

/**
 * The pictures agents open to check their own work, for the owner to see (#91), and the owner's
 * replies to them on the way back. The PostToolUse hook records each picture here and the
 * Discord bot posts it (src/discord/agent-images.ts): the hook process never talks to Discord.
 */

/** A picture an agent looked at, copied into `.orchid/images`. */
export const IMAGE_SEEN = "image.seen";
/** The owner wrote to an agent in its stream's thread; the agent's next tool call delivers it. */
export const OWNER_NOTE = "agent.owner_note";
/** Owner notes handed over: to the agent (the bot marks them ✅) or, when it stopped first, to the orchestrator. */
export const OWNER_NOTE_DELIVERED = "agent.owner_note_delivered";

export interface SeenImage {
  id: number;
  /** The copy under `.orchid/images`. */
  file: string;
  name: string;
  bytes: number;
  stream: string;
  task: string | null;
  agent: string;
}

export interface OwnerNote {
  agent: string;
  text: string;
  channelId: string;
  messageId: string;
  /** The picture the owner replied to, by file name. */
  about?: string;
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
/** Folders that hold keys and tokens: a picture in one is never shown, whatever it is. `s`: a CR in a name is part of it (`.env\rx`, #317 class 5). */
const CREDENTIAL_DIR = /^(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.password-store|\.azure|\.gcloud|secrets?|credentials?|private|keys?|tokens?|\.env.*)$/is;
const CREDENTIAL_NAME = /secret|credential|passw(or)?d|token|api[-_]?key|private[-_]?key/i;

/** Whether a path inside a worktree looks like it holds secrets (a credential folder, or a file named for one). */
export function credentialPath(rel: string): boolean {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  return parts.slice(0, -1).some((p) => CREDENTIAL_DIR.test(p)) || CREDENTIAL_NAME.test(parts.at(-1) ?? "");
}

function inside(file: string, dir: string): string | undefined {
  const rel = path.relative(dir, file);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : undefined;
}

/**
 * Record a picture an agent opened with the Read tool, when it may be shown: the project shows
 * agent images, the agent works in a stream, and the file is an image inside that agent's own
 * worktree, not in a credential path. The same picture (by content) is recorded once per stream.
 */
export function seeAgentImage(ledger: Ledger, orchidDir: string, config: Pick<OrchidConfig, "discord">, agent: Agent, file: string, now = Date.now()): SeenImage | undefined {
  if (!config.discord.showAgentImages || !agent.stream_id || !IMAGE_FILE.test(file)) return undefined;
  const roots = agentPlaces(ledger, agent);
  if (!roots.length) return undefined;
  let image: { real: string; bytes: Buffer };
  try {
    image = readImage(file, roots);
  } catch {
    return undefined;
  }
  const rel = roots.map((r) => inside(image.real, safeReal(r))).find((r) => r !== undefined);
  if (!rel || credentialPath(rel)) return undefined;
  const key = `${SEEN_PREFIX}${agent.stream_id}:${createHash("sha256").update(image.bytes).digest("hex")}`;
  // Claimed in one transaction before copying, so two hooks for the same Read (or two Reads at
  // once) post it once; released when the copy fails, so the next Read tries again.
  const claimed = ledger.db
    .transaction(() => {
      if (ledger.getSetting(key)) return false;
      ledger.setSetting(key, String(now));
      return true;
    })
    .immediate();
  if (!claimed) return undefined;
  let kept: { id: number; name: string; file: string };
  try {
    kept = keepImage(ledger, orchidDir, image.real, image.bytes);
  } catch (err) {
    ledger.setSetting(key, undefined);
    throw err;
  }
  const seen: SeenImage = { ...kept, bytes: image.bytes.length, stream: agent.stream_id, task: agent.task_id, agent: agent.id };
  ledger.logEvent(IMAGE_SEEN, { ...seen }, "hook");
  return seen;
}

/**
 * The agent's own places: its worktree (for a reviewer or verifier, its `<project>-checks/<name>`
 * worktree, src/git/check-worktree.ts) and its stream's. Narrower than the project's places that
 * agents' commands may name (feat/daemon-rpc's src/authority/places.ts): a picture is shown only
 * from where this agent works, never from another stream's worktree or the main checkout.
 */
export function agentPlaces(ledger: Ledger, agent: Agent): string[] {
  const stream = agent.stream_id ? ledger.getStream(agent.stream_id) : undefined;
  return [agent.worktree_path, stream?.worktree].filter((r): r is string => !!r);
}

/** The real path, so a worktree under a symlinked folder still matches the image's real path. */
function safeReal(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Queue the owner's words for an agent, under the label only the daemon writes, and record which
 * Discord message asked for it. A note an agent writes itself is then an owner event the daemon
 * did not make: the watch (src/authority/watch.ts) reports and drops it, and the hook only hands
 * over notes under the owner's label.
 */
export function queueOwnerNote(ledger: Ledger, note: OwnerNote): void {
  ledger.logEvent(OWNER_NOTE, { ...note }, DISCORD_OWNER_LABEL);
  const by = ownerInteraction();
  if (by) ledger.logEvent("authority.owner_applied", { what: `event:${ledger.lastEventId()}`, interaction: by.id, via: by.via }, "supervisor");
}

/** An edit can follow a note before or after the agent has read it. */
export function latestOwnerNote(ledger: Ledger, channelId: string, messageId: string): OwnerNote | undefined {
  const event = ledger.eventsSince(0, OWNER_NOTE).reverse().find((e) =>
    e.actor === DISCORD_OWNER_LABEL && e.payload.channelId === channelId && e.payload.messageId === messageId);
  return event?.payload as unknown as OwnerNote | undefined;
}

/** Notes for `agentId` the owner wrote that are neither handed to it nor passed on yet. */
function pendingNotes(ledger: Ledger, agentId: string): LedgerEvent[] {
  const done = new Set(
    ledger
      .eventsSince(0, OWNER_NOTE_DELIVERED)
      .filter((e) => e.payload.agent === agentId)
      .flatMap((e) => (Array.isArray(e.payload.notes) ? (e.payload.notes as number[]) : [])),
  );
  return ledger.eventsSince(0, OWNER_NOTE).filter((e) => e.payload.agent === agentId && e.actor === DISCORD_OWNER_LABEL && !done.has(e.id));
}

/**
 * The owner's notes for `agentId` not yet handed over, marked handed over: to the agent (the
 * hook; the bot then marks the owner's messages ✅), or to the orchestrator when the agent stopped
 * first (the bot relays them). One transaction, so two callers never both take the same note.
 */
export function takeOwnerNotes(ledger: Ledger, agentId: string, to: "agent" | "orchestrator" = "agent"): OwnerNote[] {
  // Every tool call asks; only one with notes waiting takes the write lock.
  if (!pendingNotes(ledger, agentId).length) return [];
  return ledger.db
    .transaction(() => {
      const events = pendingNotes(ledger, agentId);
      if (!events.length) return [];
      // A pending note and its edits are one message. Mark every version handed over,
      // but give the agent (or the orchestrator on fallback) only the latest words.
      const notes = [...new Map(events.map((e) => {
        const note = e.payload as unknown as OwnerNote;
        return [note.messageId, note] as const;
      })).values()];
      ledger.logEvent(
        OWNER_NOTE_DELIVERED,
        { agent: agentId, to, notes: events.map((e) => e.id), messages: notes.map((n) => ({ channelId: n.channelId, messageId: n.messageId })) },
        to === "agent" ? "hook" : "discord",
      );
      return notes;
    })
    .immediate();
}

const SEEN_PREFIX = "image.seen:";
const POST_PREFIX = "image.post:";
/** How long a picture is not posted again, and a post's reply still reaches its agent. */
export const IMAGE_MEMORY_MS = 30 * 86_400_000;

/** Forget pictures seen and posts made more than `IMAGE_MEMORY_MS` ago, so the settings do not grow for ever. */
export function pruneAgentImages(ledger: Ledger, now = Date.now()): number {
  const rows = [...ledger.settingsWithPrefix(SEEN_PREFIX), ...ledger.settingsWithPrefix(POST_PREFIX)];
  let gone = 0;
  for (const { key, value } of rows) {
    let at = Number(value);
    if (key.startsWith(POST_PREFIX)) {
      try {
        at = Number((JSON.parse(value) as { at?: number }).at);
      } catch {
        at = NaN;
      }
    }
    // Rows from before timestamps were kept count as old.
    if (!(at > now - IMAGE_MEMORY_MS)) {
      ledger.setSetting(key, undefined);
      gone++;
    }
  }
  return gone;
}

/** The notes as the agent reads them: plain statements next to its tool result. */
export function ownerNotesText(notes: OwnerNote[]): string {
  return notes.map((n) => (n.about ? `The owner replied in Discord to your picture ${n.about}: "${n.text}"` : `The owner wrote in your stream's Discord thread: "${n.text}"`)).join("\n");
}
