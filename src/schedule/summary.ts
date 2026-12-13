import type { OrchidConfig } from "../config.js";
import { ownerWaiting } from "../owner/snapshot.js";
import type { Ledger } from "../ledger/ledger.js";
import { overrideReport } from "../ledger/warnings.js";
import { SENT_EVENTS } from "../measure/ledger.js";

const SINCE_KEY = "summary.last";

/** What happened since `since`: tasks finished and added, questions, runs, overridden warnings. */
/** `where`: the checkout and config, so streams Orchid lands itself through PRs are not counted as waiting on the owner. */
export function workSummary(ledger: Ledger, since: number, now: number, where?: { root: string; config: OrchidConfig }): string {
  // One row per Discord post or push (#285 F7) would crowd out the work in this window.
  const events = ledger.listEvents({ limit: 20_000, exclude: SENT_EVENTS }).filter((e) => {
    const t = Date.parse(e.ts);
    return t > since && t <= now;
  });
  const tasks = new Map(ledger.listTasks().map((t) => [t.id, t]));
  const done = new Set<string>();
  const landed = new Set<string>();
  const added: string[] = [];
  let runs = 0;
  let failed = 0;
  let asked = 0;
  let answered = 0;
  let overridden = 0;
  const releases: string[] = [];
  const held: string[] = [];
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.kind === "task.updated" && (p.to as { status?: string } | undefined)?.status === "done") done.add(String(p.id));
    else if (e.kind === "task.landed") landed.add(String(p.task));
    else if (e.kind === "task.added") added.push(String(p.id ?? (p.task as { id?: string } | undefined)?.id ?? ""));
    else if (e.kind === "run.finished") {
      runs++;
      if (p.exit_code !== 0) failed++;
    } else if (e.kind === "question.asked") asked++;
    else if (e.kind === "question.answered") answered++;
    else if (e.kind === "warning.overridden") overridden++;
    else if (e.kind === "schedule.skipped") held.push(`${p.id} skipped`);
    else if (e.kind === "schedule.deferred") held.push(`${p.id} waited for the usage reset`);
    else if (e.kind === "release.released") releases.push(String(p.note ?? ""));
  }
  const days = Math.max(1, Math.round((now - since) / 86_400_000));
  const lines = [`**Summary of the last ${days} day${days === 1 ? "" : "s"}**`];
  const name = (id: string) => `${id} ${tasks.get(id)?.title ?? ""}`.trim();
  const list = (ids: Set<string>) => `${[...ids].slice(0, 12).map(name).join("; ")}${ids.size > 12 ? "; ..." : ""}`;
  // Built is on a branch; landed is on the default branch. Never one word for both.
  lines.push(done.size ? `Built ${done.size}: ${list(done)}` : "Built nothing.");
  if (landed.size) lines.push(`Landed ${landed.size}: ${list(landed)}`);
  if (added.filter(Boolean).length) lines.push(`New tasks: ${added.filter(Boolean).length}.`);
  const open = [...tasks.values()].filter((t) => !["done", "dropped"].includes(t.status));
  lines.push(`Open tasks: ${open.length} (${["running", "verifying", "ready", "blocked"].map((s) => `${open.filter((t) => t.status === s).length} ${s}`).join(", ")}).`);
  if (runs) lines.push(`Runs: ${runs}, ${failed} failed.`);
  if (asked || answered) lines.push(`Questions: ${asked} asked, ${answered} answered.`);
  // Everything that waits on the owner, counted as every surface counts it (#539): questions, merges, blocked tasks.
  const waiting = ownerWaiting({ ledger, ...where }).length;
  if (waiting) lines.push(`Waiting on you: ${waiting}.`);
  if (overridden) {
    const top = overrideReport(ledger).filter((r) => r.overridden).slice(0, 3);
    lines.push(`Warnings gone past with a reason: ${overridden}${top.length ? ` (most: ${top.map((r) => `${r.rule} ${r.overridden}`).join(", ")})` : ""}.`);
  }
  for (const r of releases.filter(Boolean)) lines.push(r);
  if (held.length) lines.push(`Scheduled jobs held for usage: ${held.join(", ")}.`);
  return lines.join("\n");
}

/** The summary since the last one (or a week), and mark this one as sent. */
export function takeSummary(ledger: Ledger, now: number, where?: { root: string; config: OrchidConfig }): string {
  const raw = ledger.getSetting(SINCE_KEY);
  const since = raw ? Date.parse(raw) : now - 7 * 86_400_000;
  ledger.setSetting(SINCE_KEY, new Date(now).toISOString());
  return workSummary(ledger, since, now, where);
}
