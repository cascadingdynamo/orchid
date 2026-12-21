import { ORCHID_HEADER_SVG } from "./dashboard-icon.js";
import type { Badge, ControlState, DashboardView, ProjectView, StreamRow, StreamTask, WaitingRow } from "./dashboard-view.js";
import { BOARD_STAGES } from "./streams/board.js";
import { sentence } from "./text/sentence.js";

/**
 * The dashboard page (docs/decisions/2026-12-07-dashboard-redesign.md): drawn on the server from
 * the view model, once whole and then region by region for the in-place updates, so there is one
 * renderer. The page's own script only swaps regions, keeps opened streams open and sends the
 * state button's actions.
 */

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** "waiting 12 min", "waiting 2 h 5 min", "waiting 2 days". */
export function waitedFor(minutes: number): string {
  if (minutes < 1) return "waiting under a minute";
  if (minutes < 60) return `waiting ${minutes} min`;
  if (minutes < 48 * 60) return `waiting ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `waiting ${Math.floor(minutes / 1440)} days`;
}

const badge = (b: Badge) => `<span class="b ${b.tone}${b.kind ? ` ${b.kind}` : ""}"${b.title ? ` title="${escape(b.title)}"` : ""}>${escape(b.text)}</span>`;
const critBadge = (t: StreamTask) => `${t.critical ? ' <span class="b crit">critical</span>' : ""}${t.blocked ? ' <span class="b warn">blocked</span>' : ""}`;

function healthHtml(p: ProjectView): string {
  return p.health.map(badge).join("");
}

function waitingItem(w: WaitingRow): string {
  const kind = w.kind === "blocked" ? "Blocked" : "Question";
  const label = w.critical ? `${kind}, critical` : kind;
  const meta = `${w.critical ? '<span class="cw">critical</span> · ' : ""}from ${escape(w.from)} · ${waitedFor(w.minutes)}`;
  return (
    `<div class="it" data-key="${escape(w.key)}"><span class="mk${w.kind === "blocked" ? " crit" : ""}" role="img" title="${kind}" aria-label="${label}">${w.kind === "blocked" ? "!" : "?"}</span>` +
    `<span class="t"><b title="${escape(w.title)}">${escape(w.title)}</b><span class="meta">${meta}</span></span>` +
    `<span class="act"><code title="${escape(w.commandTitle)}">${escape(w.command)}</code></span></div>`
  );
}

function waitingHtml(p: ProjectView): string {
  // The owner's state line, the same the supervise window and `orchid status` print (#539).
  const head = `<p class="ostate" role="status">${escape(p.owner)}</p><h2>Waiting on you${p.waiting.length ? ` <span class="b">${p.waiting.length}</span>` : ""}</h2>`;
  if (!p.waiting.length) return `${head}<div class="calm"><span class="mk ok" aria-hidden="true">✓</span>Nothing needs you.</div>`;
  return `${head}<div class="need">${p.waiting.map(waitingItem).join("")}</div>`;
}

const CHEVRON = '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function streamRow(s: StreamRow, id: string): string {
  const track = BOARD_STAGES.map((_, i) => `<i${i <= s.stage ? ' class="on"' : ""}></i>`).join("");
  const task = s.task ? `<b>${escape(s.task.id)}</b>${escape(s.task.title)}` : '<span class="none">No tasks yet</span>';
  const crit = s.task?.critical ? ' <span class="b crit">critical</span>' : "";
  const stageTone = s.stageLabel === "blocked" ? " warn" : "";
  const row =
    `<div class="st" role="button" tabindex="0" aria-expanded="false" aria-controls="${id}" data-stream="${escape(s.key)}">` +
    `<span class="sn">${CHEVRON}<span title="${escape(`${s.name} (${s.lane})`)}">${escape(s.name)}<small>${escape(s.lane)}</small></span></span>` +
    `<span class="task"${s.task ? ` title="${escape(`${s.task.id} ${s.task.title}`)}"` : ""}>${task}</span>${crit ? `<span class="tc">${crit}</span>` : '<span class="tc"></span>'}` +
    // The model's cell is always there, so a badge coming or going moves nothing (#256).
    `<span class="mdl">${s.model ? `<span class="b" aria-label="${escape(`Model ${s.model.text}`)}"><span>${escape(s.model.text)}</span></span>` : ""}</span>` +
    `<span class="trk" aria-label="Stage ${s.stage + 1} of ${BOARD_STAGES.length}">${track}<span class="b sb-stage${stageTone}">${escape(s.stageLabel)}</span></span></div>`;
  const cells = s.stages
    .map((st) => `<div><div class="h">${escape(st.label)} <span class="b">${st.tasks.length}</span></div>${st.tasks.map((t) => `<span class="c" title="${escape(`${t.id} ${t.title}`)}"><b>${escape(t.id)}</b> ${escape(t.title)}${critBadge(t)}</span>`).join("")}</div>`)
    .join("");
  // Why the stream runs on its model, in plain words, where a tap shows it: no hover needed on a phone.
  // The line is always there (empty without a reason), so an open panel doesn't move when the model changes.
  const why = `<p class="mwhy">${s.model?.why ? `Why ${escape(s.model.text)}: ${escape(sentence(s.model.why))}` : ""}</p>`;
  return `${row}<div class="tasks" id="${id}" hidden>${why}${cells}</div>`;
}

function streamsHtml(p: ProjectView, index: number): string {
  if (!p.streams.length) return '<p class="empty">No streams open.</p>';
  return p.streams.map((s, i) => streamRow(s, `tasks-${index}-${i}`)).join("");
}

const CARET = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const STATE_TEXT: Record<Exclude<ControlState, null>, { text: string; label: string }> = {
  active: { text: "Active", label: "Active: switch to Idle" },
  idle: { text: "Idle", label: "Idle: switch to Active" },
  maintenance: { text: "Maintenance", label: "Maintenance: switch to Active" },
  paused: { text: "Paused", label: "Paused: resume" },
};

/**
 * Who may use the page's state button. "act": this machine's browser with the session cookie a
 * one-time link set. "needs-link": this machine, no live session. "read-only": reached through
 * another name or a proxy.
 */
export type PageAccess = "act" | "needs-link" | "read-only";

const DISABLED_TITLE: Record<Exclude<PageAccess, "act">, string> = {
  "needs-link": "Run orchid dashboard --open on this computer to change this",
  "read-only": "Change this on the computer Orchid runs on",
};

/**
 * The state button. Read-only it still shows the state, disabled. The reason (#415: "Idle outside
 * working hours; work starts again Mon 09:00.") is part of its accessible label; the next change
 * shows as the last badge of the health row (dashboard-view.ts hoursBadge), so it is visible on
 * any screen and updates on read-only pages too.
 */
function controlHtml(p: ProjectView, canStop: boolean, access: PageAccess): string {
  if (!p.control) return "";
  const s = STATE_TEXT[p.control];
  const reason = p.reason ? escape(p.reason) : "";
  if (access !== "act") {
    return `<div class="ctl"><div class="sb"><button class="state" type="button" data-state="${p.control}" disabled title="${DISABLED_TITLE[access]}"><span class="lamp"></span><span class="lbl">${s.text}</span></button></div></div>`;
  }
  const menu = canStop
    ? `<button class="car" type="button" aria-label="More actions" aria-haspopup="menu" aria-expanded="false">${CARET}</button></div>` +
      '<div class="menu" role="menu" hidden><button role="menuitem" type="button" data-action="stop">Stop Orchid…<small>Stops agents, saves their work, and exits. Asks first.</small></button></div>'
    : "</div>";
  // The notice for a refused action lies over the page under the button, so showing it moves nothing.
  return `<div class="ctl"><div class="sb"><button class="state" type="button" data-state="${p.control}" aria-label="${s.label}${reason ? `. ${reason}` : ""}"><span class="lamp"></span><span class="lbl">${s.text}</span></button>${menu}<p class="note" role="status" hidden></p></div>`;
}

/** What one update swaps in: the regions, as HTML, plus what the page sets itself. */
export interface Regions {
  title: string;
  queue: string | null;
  projects: { key: string; control: ControlState; reason: string | null; health: string; waiting: string; streams: string }[];
}

export function renderRegions(view: DashboardView): Regions {
  return {
    title: view.title,
    queue: view.queue,
    projects: view.projects.map((p, i) => ({ key: p.key, control: p.control, reason: p.reason, health: healthHtml(p), waiting: waitingHtml(p), streams: streamsHtml(p, i) })),
  };
}

function projectHtml(p: ProjectView, i: number, canStop: boolean, access: PageAccess): string {
  return (
    `<section class="proj" data-project="${escape(p.key)}"><header><h1 class="name">${ORCHID_HEADER_SVG}<span>${escape(p.name)}</span></h1>` +
    `${controlHtml(p, canStop, access)}<div class="health" data-region="health">${healthHtml(p)}</div></header>` +
    `<div data-region="waiting">${waitingHtml(p)}</div><h2>Streams</h2><div class="streams" data-region="streams">${streamsHtml(p, i)}</div></section>`
  );
}

/** The whole page. It carries no secret: actions are allowed by the session cookie (src/dashboard.ts). */
export function renderPage(view: DashboardView, opts: { access: PageAccess; canStop: boolean; signOut?: boolean }): string {
  const canStop = opts.access === "act" && opts.canStop;
  const watching = view.projects.every((p) => !p.control);
  const hint = watching ? '<span class="ro">Watching only. This run does not start agents.</span>'
    : opts.access === "needs-link" ? `<span class="ro">${READ_ONLY_HINT}</span>` : "";
  const foot = `<footer class="foot">${hint}${view.queue !== null ? `<span data-region="queue">${escape(view.queue)}</span>` : ""}<a href="/api/status">Raw status (JSON)</a><span class="upd" id="upd" aria-live="off">Updated 0 s ago</span>${opts.signOut ? SIGN_OUT : ""}</footer>`;
  const confirm = canStop
    ? '<dialog id="confirm" aria-labelledby="confirm-h"><p><strong id="confirm-h">Stop Orchid?</strong> Running agents stop, their work is saved, and Orchid exits. Start it again with <code>orchid supervise</code>.</p><div class="row"><button class="btn" type="button" value="cancel" autofocus>Cancel</button><button class="btn stop" type="button" value="stop">Stop</button></div></dialog>'
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(view.title)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${CSS}</style></head>
<body><main class="d">${view.projects.map((p, i) => projectHtml(p, i, canStop, opts.access)).join("")}${foot}</main>${confirm}
<script>${PAGE_SCRIPT}</script></body></html>`;
}

/** Signed in with the access key from another device: end that session here (src/dashboard.ts /logout). */
const SIGN_OUT = '<form class="out" method="post" action="/logout"><button class="btn" type="submit">Sign out</button></form>';

/** The line a read-only page opened on this machine shows: how to get the button working. */
const READ_ONLY_HINT = "Read-only. Sign in with <code>orchid dashboard --open</code> on this computer.";

/** The page's colours, light and dark: the login page (src/dashboard-login.ts) uses the same. */
export const PALETTE_CSS = `:root{color-scheme:light dark;--bg:#faf9fc;--ink:#292039;--mut:#6b5f7a;--surf:#f5eafc;--line:#e2d6f2;--acc:#8060b7;--accInk:#fff;--ok:#1f7a4d;--okbg:#e3f4ea;--crit:#a3122a;--critbg:#fde4e7;--warn:#8a5a00;--warnbg:#fbefd5;--track:#e2d6f2;--okL:#1f9d5c;--idleL:#d99a0b;--focus:#8060b7}
@media (prefers-color-scheme:dark){:root{--bg:#292039;--ink:#F5F1FA;--mut:#C0B5D0;--surf:#35294a;--line:#46365f;--acc:#a78bd4;--accInk:#1d1629;--ok:#8fe0b4;--okbg:#1f3a2d;--crit:#ffb3be;--critbg:#4a1621;--warn:#f3cf7a;--warnbg:#43341a;--track:#4b3b66;--okL:#4fd18b;--idleL:#f3c04a;--focus:#a78bd4}}`;

const CSS = `${PALETTE_CSS}
*{box-sizing:border-box;min-width:0}html{scrollbar-gutter:stable;background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.d{max-width:1100px;margin:0 auto;padding:18px 20px 16px}
.proj+.proj{margin-top:28px}
header{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:10px 16px;padding-bottom:14px;border-bottom:1px solid var(--line)}
.name{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:650;margin:0}.name>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.logo{flex:none;width:32px;height:32px}.logo .knockout{stroke:var(--bg)}
.health{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:6px;min-height:24px}
.ctl{position:relative}
.sb{display:flex;height:32px;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--bg)}
.sb button{border:0;background:none;color:var(--ink);font:600 13px system-ui,sans-serif;cursor:pointer;display:flex;align-items:center;gap:7px;padding:0 12px}
.sb .state{width:136px}.sb button:hover{background:var(--surf)}.sb button:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}.sb button[aria-busy=true]{cursor:progress}.sb button:disabled{cursor:default;background:none}
.sb .car{border-left:1px solid var(--line);padding:0;width:32px;justify-content:center;color:var(--mut)}
.lamp{flex:none;width:10px;height:10px;border-radius:50%;background:var(--okL);box-shadow:0 0 0 3px color-mix(in srgb,var(--okL) 25%,transparent)}
[data-state=idle] .lamp,[data-state=maintenance] .lamp,[data-state=paused] .lamp{background:var(--idleL);box-shadow:0 0 0 3px color-mix(in srgb,var(--idleL) 25%,transparent)}
.menu{position:absolute;right:0;top:38px;width:270px;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:6px;box-shadow:0 8px 28px rgb(0 0 0 / .18);z-index:3}
.menu button{width:100%;text-align:left;border:0;background:none;border-radius:6px;padding:8px 10px;min-height:44px;cursor:pointer;color:var(--crit);font:600 13px system-ui,sans-serif}
.menu button small{display:block;font-weight:400;color:var(--mut);font-size:12px}.menu button:hover,.menu button:focus-visible{background:var(--critbg);outline:none}
.b{display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:999px;background:var(--surf);color:var(--ink);font-size:12.5px;font-weight:550;white-space:nowrap;font-variant-numeric:tabular-nums;vertical-align:middle}
.b.mode{min-width:10em;justify-content:center}.b.hours{min-width:13em;justify-content:center}.b.ok{background:var(--okbg);color:var(--ok)}.b.crit{background:var(--critbg);color:var(--crit)}.b.warn{background:var(--warnbg);color:var(--warn)}
h2{font-size:13px;font-weight:650;margin:16px 0 8px;display:flex;align-items:center;gap:8px;height:24px}
.need{background:var(--surf);border-radius:12px;padding:4px 14px}
.it{display:grid;grid-template-columns:22px minmax(0,1fr) auto;gap:4px 12px;align-items:center;min-height:64px;padding:10px 0;border-bottom:1px solid var(--line)}.it:last-child{border-bottom:0}
.mk{cursor:default;width:22px;height:22px;border-radius:6px;background:var(--acc);color:var(--accInk);display:grid;place-items:center;font:700 13px/1 system-ui,sans-serif;align-self:start;margin-top:2px}
.mk.crit{background:var(--crit);color:var(--bg)}.mk.ok{background:var(--ok);color:var(--bg);margin:0}
.t b{display:block;font-size:15px;font-weight:650;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{display:block;margin-top:2px;color:var(--mut);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.cw{color:var(--crit);font-weight:650}
.act{display:flex;justify-content:flex-end;max-width:420px}
.act code{display:block;max-width:100%;white-space:pre-wrap;overflow-wrap:anywhere;padding:4px 8px;border-radius:6px;background:var(--bg);border:1px solid var(--line);font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;user-select:all}
.ostate{margin:0 0 6px;color:var(--mut)}.calm{background:var(--surf);border-radius:12px;padding:0 14px;height:52px;color:var(--mut);display:flex;align-items:center;gap:12px}.calm .mk{align-self:center}
.st{display:grid;grid-template-columns:200px minmax(0,1fr) auto 96px 180px;gap:12px;align-items:center;height:44px;padding:0 6px;border-bottom:1px solid var(--line);cursor:pointer;border-radius:6px}
.streams>.st:nth-last-child(2):has(+.tasks[hidden]),.streams>.tasks:last-child{border-bottom:0}.st:hover{background:var(--surf)}.st:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.sn{display:flex;align-items:center;gap:6px;font-weight:600}.sn>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sn small{font-weight:400;color:var(--mut);font-size:12px;margin-left:6px}
.chev{width:16px;height:16px;flex:none;color:var(--mut);transition:transform .15s}.st[aria-expanded=true] .chev{transform:rotate(90deg)}
.task{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.task b{font-weight:600;font-variant-numeric:tabular-nums;margin-right:6px}.none{color:var(--mut)}
.mdl{display:flex;min-height:24px;min-width:0}.mwhy{grid-column:1/-1;margin:0;min-height:1.4em;color:var(--mut);font-size:13px;line-height:1.4}.mdl .b{width:100%;max-width:100%;min-width:0;justify-content:center}.mdl .b>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.trk{display:grid;grid-template-columns:repeat(6,1fr) 84px;gap:3px;align-items:center}
.trk i{height:6px;border-radius:3px;background:var(--track)}.trk i.on{background:var(--acc)}
.trk .b{margin-left:8px;justify-content:center}
.tasks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 14px;padding:8px 10px 12px 28px;border-bottom:1px solid var(--line)}
.tasks[hidden]{display:none}.tasks .h{color:var(--mut);margin-bottom:2px;font-size:12.5px}.tasks .h .b{height:20px;font-size:11.5px;padding:0 7px}
.tasks .c{display:block;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:22px}.tasks .c b{font-weight:600}.tasks .c .b{height:18px;font-size:11px;padding:0 6px}
.empty{color:var(--mut);margin:0;height:44px;display:flex;align-items:center;padding:0 6px}
.foot{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;margin-top:12px;padding-top:12px;border-top:1px solid var(--line);color:var(--mut);font-size:13px}
.foot a{color:var(--mut);min-height:24px;display:inline-flex;align-items:center}.foot a:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
.foot .out{margin:0}
.upd{margin-left:auto;font-variant-numeric:tabular-nums;min-width:36ch;text-align:right}.upd.late{color:var(--warn)}
dialog{inset:64px 16px auto auto;margin:0;width:min(320px,calc(100vw - 32px));background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:14px;box-shadow:0 8px 28px rgb(0 0 0 / .18)}
dialog::backdrop{background:rgb(0 0 0 / .15)}dialog p{margin:0 0 12px;font-size:13.5px}dialog .row{display:flex;justify-content:flex-end;gap:6px}
.btn{height:32px;min-width:64px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font:550 13px system-ui,sans-serif;cursor:pointer}
.btn:hover{background:var(--surf)}.btn:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.btn.stop{color:var(--crit);border-color:color-mix(in srgb,var(--crit) 45%,var(--line))}
.note{position:absolute;right:0;top:38px;margin:0;height:32px;display:flex;align-items:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:calc(100vw - 32px);box-sizing:border-box;padding:0 10px;border-radius:8px;background:var(--warnbg);color:var(--warn);font-size:13px;box-shadow:0 8px 28px rgb(0 0 0 / .18);z-index:3}.note[hidden]{display:none}
.ro code{font:12.5px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.gone{background:var(--surf);border-radius:12px;padding:14px;margin-top:16px}
/* A stream row's fixed cells take about 580px, so below 900px it stacks and its task keeps a readable width. */
@media (max-width:900px){.st{grid-template-columns:minmax(0,1fr) 96px;height:auto;min-height:44px;padding:8px 6px;gap:4px 8px}.st .sn{grid-row:1;grid-column:1}.st .mdl{grid-row:1;grid-column:2;justify-content:flex-end}.st .tc{display:none}.st .task{grid-column:1/-1;padding-left:22px}.st .trk{grid-column:1/-1;padding-left:22px;grid-template-columns:repeat(6,minmax(0,1fr)) 84px}}
@media (max-width:700px){.d{padding:14px}.note{white-space:normal;width:max-content;height:auto;min-height:32px;padding:6px 10px;line-height:1.35}
.it{grid-template-columns:22px minmax(0,1fr)}.t b{white-space:normal}.act{grid-column:2;justify-content:flex-start;max-width:100%}.tasks{grid-template-columns:minmax(0,1fr);padding-left:28px}}
@media (prefers-reduced-motion:reduce){.chev{transition:none}}`;

// The page's script: plain browser JavaScript, no template placeholders inside.
export const PAGE_SCRIPT = String.raw`(()=>{
const EVERY=15000;const opened=new Set();let last=Date.now(),failed=false,timer=null,stopped=false,gen=0,noteTimer=null;
const upd=document.getElementById('upd');
const keyOf=r=>r.closest('.proj').dataset.project+'/'+r.dataset.stream;
function setOpen(r,open){r.setAttribute('aria-expanded',String(open));const p=document.getElementById(r.getAttribute('aria-controls'));if(p)p.hidden=!open}
function toggle(r){const open=r.getAttribute('aria-expanded')!=='true';setOpen(r,open);if(open)opened.add(keyOf(r));else opened.delete(keyOf(r))}
document.addEventListener('click',e=>{
  const r=e.target.closest('.st');if(r){toggle(r);return}
  const car=e.target.closest('.car');if(car){menu(car,car.getAttribute('aria-expanded')!=='true');return}
  const st=e.target.closest('.state');if(st){act(st.closest('.proj').dataset.project,st.dataset.state==='active'?'idle':'active',st);return}
  const stop=e.target.closest('[data-action=stop]');if(stop){menu(null,false);const d=document.getElementById('confirm');d.dataset.project=stop.closest('.proj').dataset.project;d.showModal();return}
  if(!e.target.closest('.menu'))menu(null,false);
});
document.addEventListener('keydown',e=>{
  const r=e.target.closest&&e.target.closest('.st');
  if(r&&(e.key==='Enter'||e.key===' ')){e.preventDefault();toggle(r)}
  if(e.key==='Escape'){const open=document.querySelector('.car[aria-expanded=true]');menu(null,false);if(open)open.focus()}
});
function menu(car,open){document.querySelectorAll('.car').forEach(c=>{const on=open&&c===car;c.setAttribute('aria-expanded',String(on));const m=c.closest('.ctl').querySelector('.menu');if(m)m.hidden=!on;if(on)m.querySelector('button').focus()})}
const dlg=document.getElementById('confirm');
if(dlg)dlg.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;dlg.close();if(b.value==='stop')act(dlg.dataset.project,'stop')});
async function act(project,action,btn){
  if(btn)btn.setAttribute('aria-busy','true');
  note(project,'');
  try{
    const res=await fetch('/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({project,action})});
    if(!res.ok){let why='';if(res.status===403){try{why=(await res.text()).trim()}catch(e){}}note(project,why&&why.length<=120&&!why.includes('<')?why:'That did not go through. Reload the page.');return}
    if(action==='stop'){stopped=true;clearTimeout(timer);document.querySelector('main').innerHTML='<p class="gone">Orchid stopped: agents stopped and their work is saved. Start it again with <code>orchid supervise</code>.</p>';document.title='orchid (stopped)';return}
    apply(await res.json());
  }catch(e){note(project,'That did not go through. Reload the page.')}finally{if(btn)btn.removeAttribute('aria-busy')}
}
function note(project,text){
  const sec=[...document.querySelectorAll('.proj')].find(s=>s.dataset.project===project);const n=sec&&sec.querySelector('.note');if(!n)return;
  clearTimeout(noteTimer);n.textContent=text;n.hidden=!text;if(text)noteTimer=setTimeout(()=>{n.hidden=true},10000);
}
const STATE={active:['Active','Active: switch to Idle'],idle:['Idle','Idle: switch to Active'],maintenance:['Maintenance','Maintenance: switch to Active'],paused:['Paused','Paused: resume']};
function swap(el,html){if(el&&el.innerHTML!==html)el.innerHTML=html}
function apply(v){
  last=Date.now();failed=false;tick();
  document.title=v.title;
  const focused=document.activeElement&&document.activeElement.closest&&document.activeElement.closest('.st');
  const refocus=focused?keyOf(focused):null;
  for(const p of v.projects){
    const sec=[...document.querySelectorAll('.proj')].find(s=>s.dataset.project===p.key);if(!sec)continue;
    swap(sec.querySelector('[data-region=health]'),p.health);
    swap(sec.querySelector('[data-region=waiting]'),p.waiting);
    swap(sec.querySelector('[data-region=streams]'),p.streams);
    const st=sec.querySelector('.state');
    const label=p.control?STATE[p.control][1]+(p.reason?'. '+p.reason:''):'';
    if(st&&p.control&&(st.dataset.state!==p.control||(!st.disabled&&st.getAttribute('aria-label')!==label))){st.dataset.state=p.control;st.querySelector('.lbl').textContent=STATE[p.control][0];if(!st.disabled)st.setAttribute('aria-label',label)}
  }
  const q=document.querySelector('[data-region=queue]');if(q&&v.queue!==null&&q.textContent!==v.queue)q.textContent=v.queue;
  document.querySelectorAll('.st').forEach(r=>{const k=keyOf(r);if(opened.has(k))setOpen(r,true);if(k===refocus&&document.activeElement!==r)r.focus()});
}
function tick(){if(stopped)return;const s=Math.round((Date.now()-last)/1000);upd.textContent=(failed?'Not answering, last update ':'Updated ')+s+' s ago';upd.classList.toggle('late',failed)}
async function poll(){
  clearTimeout(timer);if(stopped||document.hidden)return;
  // One chain at a time: a hide and show while a request is out starts a new one, and the old one ends here.
  const g=++gen;
  try{const res=await fetch('/api/view',{cache:'no-store'});if(!res.ok)throw new Error(String(res.status));const v=await res.json();if(g!==gen)return;apply(v)}catch(e){if(g!==gen)return;failed=true;tick()}
  timer=setTimeout(poll,EVERY);
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll();else{gen++;clearTimeout(timer)}});
setInterval(tick,1000);timer=setTimeout(poll,EVERY);
})();`;
