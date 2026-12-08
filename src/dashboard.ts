import { createServer, type Server } from "node:http";
import type { RunningProject } from "./daemon.js";
import { loadConfig } from "./config.js";
import type { JobQueue } from "./jobs/queue.js";
import { renderStateMarkdown } from "./ledger/state.js";
import { recommendationBadges } from "./ledger/questions.js";
import { BOARD_STAGES, STAGE_LABELS, buildBoard, type Board } from "./streams/board.js";
import { reworkLine } from "./streams/rework.js";
import { ORCHID_FAVICON_SVG, ORCHID_HEADER_SVG } from "./dashboard-icon.js";

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * A read-only status page. It binds to 127.0.0.1 by default; to reach it from your
 * phone, put it behind Tailscale (for example `tailscale serve 7420`) rather than
 * binding to a public interface. It has no login and no controls.
 */
export function startDashboard(projects: RunningProject[], port: number, host = "127.0.0.1", jobs?: JobQueue): Promise<Server> {
  const server = createServer((req, res) => {
    const snapshots = projects.map((p) => ({
      name: p.entry.name,
      supervisor: p.supervisor?.status() ?? null,
      snapshot: p.project.snapshot().snapshot,
      board: buildBoard(p.project.ledger, loadConfig(p.project.paths.root)),
    }));
    const queue = jobs?.list() ?? null;
    if (req.url === "/api/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(jobs ? { projects: snapshots, queue } : snapshots, null, 2));
      return;
    }
    if (req.url === "/favicon.svg" || req.url === "/favicon.ico") {
      res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "max-age=86400" });
      res.end(ORCHID_FAVICON_SVG);
      return;
    }
    if (req.url !== "/" && req.url !== "/index.html") {
      res.writeHead(404).end("Not found");
      return;
    }
    const sections = snapshots
      .map((s) => {
        const sup = !s.supervisor
          ? "not supervised"
          : s.supervisor.limit
            ? `waiting for the usage limit, resumes ${s.supervisor.limit.resumeAt.slice(0, 16).replace("T", " ")} UTC`
            : `${s.supervisor.state}, context ${s.supervisor.context ? Math.round(s.supervisor.context.fraction * 100) + "%" : "unknown"}`;
        return `<section><h2>${escape(s.name)}</h2><p>Orchestrator: ${escape(sup)}</p>${renderBoard(s.board)}<details><summary>Full state</summary><pre>${escape(renderStateMarkdown(s.snapshot))}</pre></details></section>`;
      })
      .join("\n");
    const queueHtml = queue
      ? `<section><h2>Test and build queue (this machine)</h2>${
          queue.length
            ? `<table><tr><th></th><th>Pool/kind</th><th>Task</th><th>Command</th><th>Project</th></tr>${queue
                .map((j) => `<tr><td>${j.state === "running" ? "running" : "waiting"}</td><td>${escape(`${j.pool}/${j.kind}`)}</td><td>${escape(j.task_id ?? "")}</td><td><code>${escape(j.command)}</code></td><td>${escape(j.project)}</td></tr>`)
                .join("")}</table>`
            : "<p>Nothing running or waiting.</p>"
        }</section>`
      : "";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15"><title>Orchid</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>:root{color-scheme:light dark;--bg:#faf9fc;--ink:#292039;--muted:#756A83;--surface:#f5eafc;--line:#d7c5ee;--crit:#fee2e2;--focus:#8060b7}
@media (prefers-color-scheme:dark){:root{--bg:#292039;--ink:#F5F1FA;--muted:#C0B5D0;--surface:#3b2853;--line:#563579;--crit:#450a0a;--focus:#a78bd4}}
body{font:14px/1.5 system-ui,sans-serif;margin:16px;max-width:1100px;background:var(--bg);color:var(--ink)}pre{white-space:pre-wrap;background:var(--surface);padding:12px;border-radius:8px;overflow-x:auto}
h1{display:flex;align-items:center;gap:10px}.logo{flex:none;width:32px;height:32px}.logo .knockout{stroke:var(--bg)}
table{border-collapse:collapse;width:100%;margin:8px 0}th,td{border:1px solid var(--line);padding:6px;vertical-align:top;text-align:left}th small{color:var(--muted)}
.card{display:block;margin:2px 0;padding:2px 6px;border-radius:6px;background:var(--surface)}.badge{display:inline-block;margin:0 4px 4px 0;padding:1px 8px;border-radius:999px;background:var(--surface);color:var(--ink);font-size:12px;font-variant-numeric:tabular-nums}.crit{background:var(--crit)}.wrap{overflow-x:auto}
summary{min-height:24px;line-height:24px;cursor:pointer}summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px}</style></head>
<body><h1>${ORCHID_HEADER_SVG}Orchid</h1>${sections}${queueHtml}</body></html>`);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

function renderBoard(board: Board): string {
  const cards = (list: { id: string; title: string; severity: string; status: string; mode: string }[]) =>
    list.map((c) => `<span class="card${c.severity === "critical" ? " crit" : ""}" title="${escape(c.status)}, gates ${escape(c.mode)}">${escape(c.id)} ${escape(c.title)}${c.mode === "strict" || c.mode === "block" ? ` <small>[${escape(c.mode)}]</small>` : ""}</span>`).join("");
  const cap = board.budget.cap !== board.maxStreams ? ` (your cap ${board.maxStreams}; ${escape(board.budget.reason ?? "")})` : "";
  const rows = board.rows
    .map(
      (r) =>
        `<tr><th>${escape(r.display)}<br><small>${escape(r.lane)}, ${escape(r.status)}<br>gates: ${escape(r.gates)}${r.rework?.total ? `<br><span class="badge${r.rework.high ? " crit" : ""}">${escape(reworkLine(r.rework))}</span>` : ""}${r.editor ? `<br>${escape(r.editor.id)} on ${escape(r.editor.task ?? "?")}` : ""}</small></th>${BOARD_STAGES.map((st) => `<td>${cards(r.stages[st])}</td>`).join("")}</tr>`,
    )
    .join("");
  const waiting = `<p>Waiting for a stream: ready ${board.waiting.ready.length}, planned ${board.waiting.planned.length}, inbox ${board.waiting.inbox.length}.</p>`;
  return `<p>Stream slots: ${board.slots} of ${board.budget.cap}${cap}</p>${
    board.rows.length ? `<div class="wrap"><table><tr><th>Stream</th>${BOARD_STAGES.map((s) => `<th>${STAGE_LABELS[s]}</th>`).join("")}</tr>${rows}</table></div>` : ""
  }${waiting}${board.warnings ? `<p>${escape(board.warnings)}</p>` : ""}${board.precision ? `<p><span class="badge" title="Of the tasks Orchid found itself, how many were fixed rather than dropped">${escape(board.precision)}</span></p>` : ""}${renderRecommendations(board)}`;
}

/** "Recommendations taken" with one badge per question kind; nothing before the first answer. */
function renderRecommendations(board: Board): string {
  const badges = recommendationBadges(board.recommendations);
  return badges.length ? `<p>⭐ Recommendations taken: ${badges.map((b) => `<span class="badge">${escape(b)}</span>`).join("")}</p>` : "";
}
