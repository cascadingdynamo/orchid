import type { Ledger, LedgerEvent } from "../ledger/ledger.js";
import type { ChatClient } from "./chat.js";
import { HOURS, ROADMAP_DONE, whoText } from "../actors/index.js";
import { inboxLine, unverifiedList } from "../streams/roadmap-done.js";

export { whoText };

/** The custom id of the notice's one button. */
export const IDLE_RESUME = "idle:resume";

const KEY = "discord.idleMessage";

const at = (iso: string) => `<t:${Math.round(Date.parse(iso) / 1000)}:f>`;

/**
 * One notice per Idle period: posted with a Resume button when Idle begins, and edited (button
 * removed) when it ends, so leaving Idle adds no second message. A working-hours Idle posts
 * nothing, entering or leaving (#415): it comes twice a day, and the status line shows it.
 */
export async function idleNotice(client: ChatClient, ledger: Ledger, channelId: string, e: LedgerEvent): Promise<void> {
  const by = String((e.payload as { by?: unknown }).by ?? e.actor ?? "unknown");
  // Quiet: the schedule's own Idle, and the end of one, whoever ended it (no notice began that period).
  if (e.kind === "idle.entered" ? by === HOURS : (e.payload as { was?: unknown }).was === HOURS) return;
  try {
    if (e.kind === "idle.entered") {
      const asked = (e.payload as { asked?: unknown }).asked;
      const unverified = (e.payload as { unverified?: unknown }).unverified;
      const left = Array.isArray(unverified) && unverified.length ? `merged and reviewed; you closed it anyway with these requirements unverified: ${unverifiedList(unverified as string[])}` : "merged, verified and reviewed";
      const text =
        by === ROADMAP_DONE && Array.isArray(asked)
          ? `**Maintenance** since ${at(e.ts)}: what you asked for is done (${asked.slice(0, 3).join("; ")}${asked.length > 3 ? `; and ${asked.length - 3} more` : ""}), ${left}. ` +
            "Reproduced bug and security fixes still run and open PRs still land. A new request goes to your inbox, and promoting it, Resume, or answering a setup question starts development again." +
            inboxLine(Number((e.payload as { inbox?: unknown }).inbox ?? 0))
          : by === ROADMAP_DONE
          ? `**Maintenance** since ${at(e.ts)}: the roadmap is done, and every ROADMAP task's issue is closed. Reproduced bug and security fixes still run, open PRs still land, ` +
            "and the orchestrator answers chat. New features, planning and upkeep wait; what you ask for goes to the inbox. A new ROADMAP task resumes development."
          : `**Idle** since ${at(e.ts)}, turned on by ${whoText(by)}. The orchestrator keeps its context and answers chat. ` +
            "No new streams, workers, task starts or releases; what you ask for goes to the inbox. Running work finishes.";
      const { id } = await client.sendWithButtons(channelId, text, [{ id: IDLE_RESUME, label: "Resume work", style: "primary" }]);
      ledger.setSetting(KEY, JSON.stringify({ id, text }));
      return;
    }
    const saved = JSON.parse(ledger.getSetting(KEY) ?? "null") as { id: string; text: string } | null;
    const line = `Resumed at ${at(e.ts)} by ${whoText(by)}.`;
    ledger.setSetting(KEY, undefined);
    if (saved) await client.editMessage(channelId, saved.id, `${saved.text.replace(/^\*\*(Idle|Maintenance)\*\*/, "$1")}\n${line}`, []);
    else await client.send(channelId, `Development resumed at ${at(e.ts)}, by ${whoText(by)}.`);
  } catch (err) {
    console.error("posting the Idle notice failed:", (err as Error).message);
  }
}
