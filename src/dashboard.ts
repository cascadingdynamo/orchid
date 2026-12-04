import { createServer, type Server } from "node:http";
import type { RunningProject } from "./daemon.js";
import { renderStateMarkdown } from "./ledger/state.js";

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * A read-only status page. It binds to 127.0.0.1 by default; to reach it from your
 * phone, put it behind Tailscale (for example `tailscale serve 7420`) rather than
 * binding to a public interface. It has no login and no controls.
 */
export function startDashboard(projects: RunningProject[], port: number, host = "127.0.0.1"): Promise<Server> {
  const server = createServer((req, res) => {
    const snapshots = projects.map((p) => ({
      name: p.entry.name,
      supervisor: p.supervisor?.status() ?? null,
      snapshot: p.project.snapshot().snapshot,
    }));
    if (req.url === "/api/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(snapshots, null, 2));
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
        return `<section><h2>${escape(s.name)}</h2><p>Orchestrator: ${escape(sup)}</p><pre>${escape(renderStateMarkdown(s.snapshot))}</pre></section>`;
      })
      .join("\n");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15"><title>Orchid</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:16px;max-width:1100px}pre{white-space:pre-wrap;background:#f4f4f5;padding:12px;border-radius:8px;overflow-x:auto}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}pre{background:#1d1d20}}</style></head>
<body><h1>Orchid</h1>${sections}</body></html>`);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
