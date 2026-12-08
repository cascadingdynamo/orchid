import type { Ledger, LedgerEvent } from "../ledger/ledger.js";
import type { ChatClient } from "./chat.js";
import { ROADMAP_DONE } from "../actors/index.js";

/** The custom id of the notice's one button. */
export const IDLE_RESUME = "idle:resume";

const KEY = "discord.idleMessage";

/** Who did it, as the owner reads it. */
export function whoText(by: string): string {
  if (by === "owner") return "you";
  if (by === "owner (Discord)") return "you, on Discord";
  if (by === ROADMAP_DONE) return "Orchid, because the roadmap is done";
  const after = /^idle\.after \((.+)\)$/.exec(by);
  if (after) return `idle.after, once ${after[1]} existed`;
  return by;
}

const at = (iso: string) => `<t:${Math.round(Date.parse(iso) / 1000)}:f>`;

/**
 * One notice per Idle period: posted with a Resume button when Idle begins, and edited (button
 * removed) when it ends, so leaving Idle adds no second message.
 */
export async function idleNotice(client: ChatClient, ledger: Ledger, channelId: string, e: LedgerEvent): Promise<void> {
  const by = String((e.payload as { by?: unknown }).by ?? e.actor ?? "unknown");
  try {
    if (e.kind === "idle.entered") {
      const text =
        by === ROADMAP_DONE
          ? `**Idle** since ${at(e.ts)}: the roadmap is done, and every ROADMAP task's issue is closed. Bug and security fixes still run, open PRs still land, ` +
            "and the orchestrator answers chat. New features, planning and upkeep wait; what you ask for goes to the inbox. A new ROADMAP task resumes work."
          : `**Idle** since ${at(e.ts)}, turned on by ${whoText(by)}. The orchestrator keeps its context and answers chat. ` +
            "No new streams, workers, task starts or releases; what you ask for goes to the inbox. Running work finishes.";
      const { id } = await client.sendWithButtons(channelId, text, [{ id: IDLE_RESUME, label: "Resume work", style: "primary" }]);
      ledger.setSetting(KEY, JSON.stringify({ id, text }));
      return;
    }
    const saved = JSON.parse(ledger.getSetting(KEY) ?? "null") as { id: string; text: string } | null;
    const line = `Resumed at ${at(e.ts)} by ${whoText(by)}.`;
    ledger.setSetting(KEY, undefined);
    if (saved) await client.editMessage(channelId, saved.id, `${saved.text.replace(/^\*\*Idle\*\*/, "Idle")}\n${line}`, []);
    else await client.send(channelId, `Development resumed at ${at(e.ts)}, by ${whoText(by)}.`);
  } catch (err) {
    console.error("posting the Idle notice failed:", (err as Error).message);
  }
}
