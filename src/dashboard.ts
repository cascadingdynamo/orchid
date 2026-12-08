import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ownerIdle, ownerResume } from "./actors/index.js";
import { withOwnerInteraction } from "./authority/applied.js";
import type { RunningProject } from "./daemon.js";
import { loadConfig } from "./config.js";
import type { JobQueue } from "./jobs/queue.js";
import { buildBoard } from "./streams/board.js";
import { ORCHID_FAVICON_SVG } from "./dashboard-icon.js";
import { renderPage, renderRegions } from "./dashboard-page.js";
import { buildView, type DashboardView } from "./dashboard-view.js";
import type { LoginKind } from "./supervisor/auth.js";
import { DASHBOARD_PORT_SETTING } from "./hooks/dashboard-guard.js";

export interface DashboardOptions {
  /** Stop Orchid: the same sequence as Ctrl+C (stop agents, save, exit). Without it the page offers no Stop. */
  onStop?: () => void;
  /** How long one built view is shared between viewers (default 10 s; the page asks every 15 s). */
  cacheMs?: number;
  /** Where the one-time links are printed: the owner's terminal running `orchid supervise`. */
  log?: (line: string) => void;
  /** How Claude Code is logged in, for the health badges (src/dashboard-view.ts). */
  login?: LoginKind;
  /** Other names the page may be read by, such as a Tailscale name (`--dashboard-host`). Read-only. */
  allowHosts?: string[];
  /** The clock, for tests. */
  now?: () => number;
}

/** The actor label for what the owner does on the page. */
export const DASHBOARD_OWNER_LABEL = "owner (dashboard)";
const ACTIONS = ["idle", "active", "stop"] as const;
type Action = (typeof ACTIONS)[number];
const TEXT = "text/plain; charset=utf-8";
/** How long a one-time link works. */
export const LINK_MS = 10 * 60_000;
const MAX_BODY = 4096;

/** The dashboard this process runs, for `orchid dashboard --link` run here by the owner's Discord Run. */
let running: { link: () => void } | undefined;

/**
 * Print a fresh one-time link where the running dashboard prints (the owner's terminal), never
 * returning it, so a command whose output reaches the ledger or Discord cannot leak it. False when
 * no dashboard runs in this process.
 */
export function printDashboardLink(): boolean {
  if (!running) return false;
  running.link();
  return true;
}

/**
 * The status page (docs/decisions/2026-12-07-dashboard-redesign.md). It binds to 127.0.0.1 by
 * default; to reach it from your phone, put it behind Tailscale (for example `tailscale serve
 * 7420`) and name it with `--dashboard-host`, rather than binding to a public interface.
 *
 * Its one control is the state button (Idle, Active, Stop). Agents run as the owner's user and can
 * reach 127.0.0.1, so no plain request may act: an action needs the session cookie a one-time link
 * sets. The link is printed in the owner's terminal at start (and by `orchid dashboard --link`,
 * owner-only); it works once, for LINK_MS. Any website open in the browser can send requests to
 * 127.0.0.1 too, so an action also needs a JSON body (a cross-site form cannot send one), no
 * foreign Origin, and this machine's loopback name with no proxy in between. Other names are
 * refused, except the allowed ones, which get the page read-only. Answering questions from the
 * page is #167.
 */
export function startDashboard(projects: RunningProject[], port: number, host = "127.0.0.1", jobs?: JobQueue, options: DashboardOptions = {}): Promise<Server> {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const allowed = new Set((options.allowHosts ?? []).map((h) => h.toLowerCase()));
  const cacheMs = options.cacheMs ?? 10_000;
  /** Unused one-time codes and when each stops working. */
  const codes: { code: Buffer; until: number }[] = [];
  /** Session cookie values handed out by this start. */
  const sessions: Buffer[] = [];
  let cookieName = "orchid_dashboard";
  let address = "";
  let cached: DashboardView | undefined;
  let interactions = 0;
  const view = (): DashboardView => {
    if (!cached || Date.now() - cached.builtAt >= cacheMs) cached = buildView(projects, jobs, undefined, options.login);
    return cached;
  };
  const fresh = () => {
    cached = undefined;
    return view();
  };
  const link = () => {
    const t = now();
    for (let i = codes.length - 1; i >= 0; i--) if (codes[i]!.until <= t) codes.splice(i, 1);
    const code = randomBytes(24).toString("base64url");
    codes.push({ code: Buffer.from(code), until: t + LINK_MS });
    log(`To use the dashboard's state button, open this link once in your browser on this machine (it works once, within ${LINK_MS / 60_000} minutes): ${address}/?t=${code}`);
  };
  /** Whether the request carries a session cookie from this start. */
  const signedIn = (req: IncomingMessage) => {
    const given = cookieValue(req.headers.cookie, cookieName);
    return given !== undefined && sessions.some((s) => sameSecret(given, s));
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const [url, query = ""] = (req.url ?? "/").split("?");
    if (!readableHost(req.headers.host, allowed)) return send(res, 403, TEXT, "This page answers only at 127.0.0.1 on this machine, or at a name it was started with (--dashboard-host).");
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
    const code = new URLSearchParams(query).get("t");
    if (code !== null) {
      // A one-time link: trade the code for a session cookie, then drop the code from the address.
      const headers: Record<string, string> = { location: "/", "cache-control": "no-store", "referrer-policy": "no-referrer" };
      const i = localRequest(req) ? codes.findIndex((c) => c.until > now() && sameSecret(code, c.code)) : -1;
      if (i >= 0) {
        codes.splice(i, 1);
        const session = randomBytes(32).toString("base64url");
        sessions.push(Buffer.from(session));
        headers["set-cookie"] = `${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`;
      }
      res.writeHead(303, headers);
      res.end();
      return;
    }
    const access = !localRequest(req) ? "read-only" : signedIn(req) ? "act" : "needs-link";
    const page = renderPage(view(), { access, canStop: !!options.onStop });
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
    const refused = actionRefusal(req) ?? (signedIn(req) ? undefined : "Refused: open the dashboard link printed in your terminal, then reload the page.");
    if (refused) return send(res, 403, TEXT, refused);
    let text: string;
    try {
      text = await readBody(req, MAX_BODY);
    } catch (err) {
      if (err instanceof TooLarge) return send(res, 413, TEXT, "The body is too large.", { connection: "close" });
      throw err;
    }
    let body: { project?: unknown; action?: unknown };
    try {
      body = JSON.parse(text) as typeof body;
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
  const me = { link };
  // Closed, it mints no more links, even while open connections still drain.
  const close = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    if (running === me) running = undefined;
    return close(cb);
  }) as typeof server.close;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const actual = (server.address() as AddressInfo).port;
      cookieName = `orchid_dashboard_${actual}`;
      address = `http://127.0.0.1:${actual}`;
      // The agents' hook guard denies commands aimed at this port (src/hooks/dashboard-guard.ts).
      for (const p of projects) p.project.ledger.setSetting(DASHBOARD_PORT_SETTING, String(actual));
      running = me;
      link();
      resolve(server);
    });
  });
}

function send(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...extra });
  res.end(body);
}

/** Whether a Host header names this machine's loopback: 127.0.0.1, localhost or [::1], with any port. */
export function loopbackHost(host: string | undefined): boolean {
  return !!host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

/** Whether the page may be read by this Host: a loopback name, or one of the allowed names (any port). */
export function readableHost(host: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (loopbackHost(host)) return true;
  if (!host) return false;
  const name = host.replace(/:\d+$/, "").toLowerCase();
  return allowed.has(name);
}

/**
 * Whether the request comes straight from this machine's browser: a loopback Host and no proxy
 * headers. A proxy (Tailscale serve, or one that rewrites Host to 127.0.0.1) adds them, and what
 * comes through it is never treated as local.
 */
export function localRequest(req: IncomingMessage): boolean {
  const h = req.headers;
  return loopbackHost(h.host) && h["x-forwarded-for"] === undefined && h["x-forwarded-host"] === undefined && h.forwarded === undefined;
}

/** Why an action request is refused before its cookie is checked, or undefined when it may go on. */
export function actionRefusal(req: IncomingMessage): string | undefined {
  const h = req.headers;
  if (!localRequest(req)) return "Actions are taken only from this machine, at 127.0.0.1.";
  if (h.origin !== undefined && h.origin !== `http://${h.host}`) return "Refused: the request came from another site.";
  if (h["sec-fetch-site"] !== undefined && h["sec-fetch-site"] !== "same-origin") return "Refused: the request came from another site.";
  if (!String(h["content-type"] ?? "").startsWith("application/json")) return "Refused: actions are sent as JSON.";
  return undefined;
}

/** A cookie's value from a Cookie header, or undefined. */
function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Compare a given secret with a stored one in constant time. */
function sameSecret(given: string, want: Buffer): boolean {
  const g = Buffer.from(given);
  return g.length === want.length && timingSafeEqual(g, want);
}

class TooLarge extends Error {}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > max) {
      req.resume();
      return reject(new TooLarge());
    }
    let size = 0;
    let over = false;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > max) {
        // Stop keeping it, and answer 413; the rest is read and dropped so the answer gets through.
        over = true;
        reject(new TooLarge());
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}
