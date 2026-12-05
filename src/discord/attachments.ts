import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import type { ChatAttachment, ChatClient } from "./chat.js";

/**
 * Files the owner attaches in Discord (screenshots, logs, PDFs), saved into the project so the
 * orchestrator can open them. They go to `.orchid/attachments/<message id>/` (local state, never
 * committed) and the relayed message lists each one by absolute path, which survives a restart in
 * the owner queue like the text. Claude Code's Read tool views images, PDFs and text files; other
 * files are saved and named, never unpacked or opened.
 */

/** Largest attachment saved, in bytes. Discord's own upload limit is lower on most servers. */
export const ATTACHMENT_CAP = 20 * 1024 * 1024;
/** Attachment folders older than this move to `.orchid/archive/attachments/`. */
export const ATTACHMENT_DAYS = 30;

export type AttachmentKind = "image" | "pdf" | "text" | "video" | "archive" | "other";

const BY_EXT: Record<string, AttachmentKind> = {
  png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image",
  pdf: "pdf",
  txt: "text", log: "text", json: "text", md: "text", csv: "text", yml: "text", yaml: "text", xml: "text", ts: "text", js: "text", diff: "text", patch: "text",
  mp4: "video", mov: "video", webm: "video", mkv: "video",
  zip: "archive", gz: "archive", tgz: "archive", tar: "archive", "7z": "archive", rar: "archive", xz: "archive", bz2: "archive",
};

/** What a file is, from its name first and its content type second. */
export function attachmentKind(name: string, contentType?: string): AttachmentKind {
  const byExt = BY_EXT[path.extname(name).slice(1).toLowerCase()];
  if (byExt) return byExt;
  const type = (contentType ?? "").toLowerCase();
  if (/^image\/(png|jpe?g|webp|gif)/.test(type)) return "image";
  if (type.startsWith("application/pdf")) return "pdf";
  if (type.startsWith("text/") || type.startsWith("application/json")) return "text";
  if (type.startsWith("video/")) return "video";
  if (/zip|tar|gzip|x-7z|rar/.test(type)) return "archive";
  return "other";
}

/** Whether the orchestrator can look inside it (Claude Code's Read tool). */
export function viewable(kind: AttachmentKind): boolean {
  return kind === "image" || kind === "pdf" || kind === "text";
}

export interface SavedAttachment {
  name: string;
  path: string;
  kind: AttachmentKind;
}

export interface SaveResult {
  saved: SavedAttachment[];
  /** Over ATTACHMENT_CAP: not saved. */
  tooBig: ChatAttachment[];
  /** The download failed. */
  failed: { name: string; error: string }[];
}

/** A file name safe on every OS, unique within its folder. */
function safeName(name: string, used: Set<string>): string {
  const base = path.basename(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "_").slice(0, 120) || "file";
  let out = base;
  for (let n = 2; used.has(out.toLowerCase()); n++) {
    const ext = path.extname(base);
    out = `${base.slice(0, base.length - ext.length)}-${n}${ext}`;
  }
  used.add(out.toLowerCase());
  return out;
}

/**
 * Save a message's attachments under `<orchidDir>/attachments/<message id>/`. One already saved
 * (an edit, a restart) is not downloaded again.
 */
export async function saveAttachments(client: Pick<ChatClient, "downloadAttachment">, orchidDir: string, messageId: string, attachments: ChatAttachment[], cap = ATTACHMENT_CAP): Promise<SaveResult> {
  const result: SaveResult = { saved: [], tooBig: [], failed: [] };
  const dir = path.join(orchidDir, "attachments", messageId.replace(/[^\w-]/g, "_"));
  const used = new Set<string>();
  for (const a of attachments) {
    if (a.size > cap) {
      result.tooBig.push(a);
      continue;
    }
    const file = path.join(dir, safeName(a.name, used));
    try {
      if (!existsSync(file)) {
        if (!client.downloadAttachment) throw new Error("this chat client cannot download files");
        mkdirSync(dir, { recursive: true });
        await client.downloadAttachment(a, file);
      }
      result.saved.push({ name: a.name, path: file, kind: attachmentKind(a.name, a.contentType) });
    } catch (err) {
      result.failed.push({ name: a.name, error: (err as Error).message });
    }
  }
  return result;
}

const KIND_LABEL: Record<AttachmentKind, string> = { image: "image", pdf: "PDF", text: "text", video: "video", archive: "archive", other: "file" };

/** The lines added to the relayed message: each file, its type, and whether the orchestrator can open it. */
export function attachmentLines(saved: SavedAttachment[]): string {
  if (!saved.length) return "";
  const lines = saved.map((s) =>
    viewable(s.kind)
      ? `- ${s.path} (${KIND_LABEL[s.kind]}; open it with the Read tool)`
      : `- ${s.path} (${KIND_LABEL[s.kind]}; you cannot view it, only know it exists. Do not unpack or run it unless the owner asks)`,
  );
  return `The owner attached ${saved.length === 1 ? "a file" : `${saved.length} files`}, saved here:\n${lines.join("\n")}`;
}

/** The owner's words with the attachment lines after them. */
export function withAttachments(text: string, saved: SavedAttachment[]): string {
  const lines = attachmentLines(saved);
  return [text, lines].filter(Boolean).join("\n\n");
}

/** One short reply for files over the cap. */
export function tooBigReply(files: ChatAttachment[], cap = ATTACHMENT_CAP): string {
  const mb = Math.round(cap / (1024 * 1024));
  return `Not saved, over the ${mb} MB limit: ${files.map((f) => f.name).join(", ")}.`;
}

/**
 * Move attachment folders older than `days` to `.orchid/archive/attachments/` (archive, never
 * delete). Returns the folders moved.
 */
export function archiveOldAttachments(orchidDir: string, now = Date.now(), days = ATTACHMENT_DAYS): string[] {
  const root = path.join(orchidDir, "attachments");
  if (!existsSync(root)) return [];
  const archive = path.join(orchidDir, "archive", "attachments");
  const moved: string[] = [];
  for (const name of readdirSync(root)) {
    const from = path.join(root, name);
    try {
      if (now - statSync(from).mtimeMs < days * 86_400_000) continue;
      mkdirSync(archive, { recursive: true });
      let to = path.join(archive, name);
      for (let n = 2; existsSync(to); n++) to = path.join(archive, `${name}-${n}`);
      renameSync(from, to);
      moved.push(name);
    } catch {
      // A folder that cannot move now is tried again next time.
    }
  }
  return moved;
}
