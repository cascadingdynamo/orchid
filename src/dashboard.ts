import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ownerIdle, ownerResume } from "./actors/index.js";
import { withOwnerInteraction } from "./authority/applied.js";
import type { RunningProject } from "./daemon.js";
import { loadConfig } from "./config.js";
import type { JobQueue } from "./jobs/queue.js";
import { buildBoard } from "./streams/board.js";
import { ORCHID_FAVICON_SVG } from "./dashboard-icon.js";
import { renderPage, renderRegions } from "./dashboard-page.js";
import { buildView, type DashboardView } from "./dashboard-view.js";

export interface DashboardOptions {
  /** Stop Orchid: the same sequence as Ctrl+C (stop agents, save, exit). Without it the page offers no Stop. */
  onStop?: () => void;
  /** How long one built view is shared between viewers (default 10 s; the page asks every 15 s). */
  cacheMs?: number;
}

/** The actor label for what the owner does on the page. */
export const DASHBOARD_OWNER_LABEL = "owner (dashboard)";
const ACTIONS = ["idle", "active", "stop"] as const;
type Action = (typeof ACTIONS)[number];
const TEXT = "text/plain; charset=utf-8";

/**
 * The status page (docs/decisions/2026-12-07-dashboard-redesign.md). It binds to 127.0.0.1 by
 * default; to reach it from your phone, put it behind Tailscale (for example `tailscale serve
 * 7420`) rather than binding to a public interface.
 *
 * Its one control is the state button (Idle, Active, Stop). Any website open in the browser can
 * send requests to 127.0.0.1, so an action needs the secret this start embedded in the page, a
 * JSON body (a cross-site form cannot send one), and no foreign Origin. The secret is only put in
 * a page asked for by a loopback name: a page reached by another name (a DNS-rebinding site, or
 * Tailscale) is read-only. Answering questions from the page is #167.
 */
export function startDashboard(projects: RunningProject[], port: number, host = "127.0.0.1", jobs?: JobQueue, options: DashboardOptions = {}): Promise<Server> {
  const token = randomBytes(24).toString("base64url");
  const cacheMs = options.cacheMs ?? 10_000;
  let cached: DashboardView | undefined;
  let interactions = 0;
  const view = (): DashboardView => {
    if (!cached || Date.now() - cached.builtAt >= cacheMs) cached = buildView(projects, jobs);
    return cached;
  };
  const fresh = () => {
    cached = undefined;
    return view();
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = (req.url ?? "/").split("?")[0];
    if (url === "/api/action") return act(req, res);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, TEXT, "Method not allowed");
    if (url === "/api/status") {
      // The raw status, for tools: unchanged in shape, and built fresh.
      const snapshots = projects.map((p) => ({
        name: p.entry.name,
        supervisor: p.supervisor?.status() ?? null,
        snapshot: p.project.snapshot().snapshot,
        board: buildBoard(p.project.ledger, loadConfig(p.project.paths.root)),
      }));
      return send(res, 200, "application/json", JSON.stringify(jobs ? { projects: snapshots, queue: jobs.list() } : snapshots, null, 2));
    }
    if (url === "/api/view") return send(res, 200, "application/json", JSON.stringify(renderRegions(view())));
    if (url === "/favicon.svg" || url === "/favicon.ico") {
      res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "max-age=86400" });
      res.end(ORCHID_FAVICON_SVG);
      return;
    }
    if (url !== "/" && url !== "/index.html") return send(res, 404, TEXT, "Not found");
    const page = renderPage(view(), { token: loopbackHost(req.headers.host) ? token : "", canStop: !!options.onStop });
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // No other site may frame the page and trick a click on the state button.
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    });
    res.end(page);
  }

  async function act(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return send(res, 405, TEXT, "Method not allowed");
    const refused = actionRefusal(req, token);
    if (refused) return send(res, 403, TEXT, refused);
    let body: { project?: unknown; action?: unknown };
    try {
      body = JSON.parse(await readBody(req, 4096)) as typeof body;
    } catch {
      return send(res, 400, TEXT, "The body is not JSON.");
    }
    const action = body.action as Action;
    if (!ACTIONS.includes(action)) return send(res, 400, TEXT, `Unknown action. Use ${ACTIONS.join(", ")}.`);
    const r = projects.find((p) => p.entry.name === body.project);
    if (!r) return send(res, 404, TEXT, "No such project here.");
    if (action === "stop") {
      if (!options.onStop) return send(res, 409, TEXT, "This Orchid was not started with a way to stop it from the page.");
      send(res, 202, "application/json", JSON.stringify({ stopping: true }));
      // Answer first: stopping closes this server.
      setImmediate(options.onStop);
      return;
    }
    const sup = r.supervisor;
    if (!sup) return send(res, 409, TEXT, "No orchestrator runs for this project.");
    const ledger = r.project.ledger;
    // Tied to this request as a Discord press is to its interaction, so the daemon's watch knows the owner did it (src/authority/applied.ts).
    await withOwnerInteraction({ id: `dashboard:${++interactions}`, via: "dashboard" }, async () => {
      if (action === "idle") ownerIdle(ledger, sup, DASHBOARD_OWNER_LABEL);
      else await ownerResume(ledger, sup, DASHBOARD_OWNER_LABEL);
    });
    send(res, 200, "application/json", JSON.stringify(renderRegions(fresh())));
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err: Error) => {
      if (!res.headersSent) send(res, 500, TEXT, `Dashboard error: ${err.message}`);
      else res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

/** Whether a Host header names this machine's loopback: 127.0.0.1, localhost or [::1], with any port. */
export function loopbackHost(host: string | undefined): boolean {
  return !!host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

/** Why an action request is refused, or undefined when it may go ahead. */
export function actionRefusal(req: IncomingMessage, token: string): string | undefined {
  const h = req.headers;
  if (!loopbackHost(h.host)) return "Actions are taken only from this machine, at 127.0.0.1.";
  if (h.origin !== undefined && h.origin !== `http://${h.host}`) return "Refused: the request came from another site.";
  if (h["sec-fetch-site"] !== undefined && h["sec-fetch-site"] !== "same-origin") return "Refused: the request came from another site.";
  if (!String(h["content-type"] ?? "").startsWith("application/json")) return "Refused: actions are sent as JSON.";
  const given = Buffer.from(String(h["x-orchid-token"] ?? ""));
  const want = Buffer.from(token);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return "Refused: the page's secret is missing or stale. Reload the page.";
  return undefined;
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
