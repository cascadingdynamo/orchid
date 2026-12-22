import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ownerIdle, ownerResume } from "./actors/index.js";
import { withOwnerInteraction } from "./authority/applied.js";
import type { RunningProject } from "./daemon.js";
import { configOrDefaults } from "./config.js";
import type { JobQueue } from "./jobs/queue.js";
import { buildBoard } from "./streams/board.js";
import { ORCHID_FAVICON_SVG } from "./dashboard-icon.js";
import { renderPage, renderRegions } from "./dashboard-page.js";
import { buildView, type DashboardView } from "./dashboard-view.js";
import type { LoginKind } from "./supervisor/auth.js";
import { DASHBOARD_PORT_SETTING } from "./hooks/dashboard-guard.js";
import { LINK_MS, linkRequestFile, readLiveLink, removeFile, takeLinkRequest, writeLinkFile } from "./dashboard-link.js";
import { recordDashboard } from "./dashboard-status.js";
import {
  clearedCookie,
  cookieValue,
  keyMatches,
  localRequest,
  loopbackHost,
  overHttps,
  readableHost,
  sameOrigin,
  sameSecret,
  sessionCookie,
  Sessions,
  WrongKeys,
  type Session,
  type StoredKey,
} from "./dashboard-access.js";
import { LOGIN_NOTICES, renderLoginPage, type LoginNotice } from "./dashboard-login.js";
import { loopbackBind, NO_KEY_REFUSAL } from "./dashboard-settings.js";

export { LINK_MS };
export { localRequest, loopbackHost, readableHost } from "./dashboard-access.js";
export { MAX_SESSIONS, SESSION_IDLE_MS, SESSION_MS } from "./dashboard-access.js";

export interface DashboardOptions {
  /** Stop Orchid: the same sequence as Ctrl+C (stop agents, save, exit). Without it the page offers no Stop. */
  onStop?: () => void;
  /** How long one built view is shared between viewers (default 10 s; the page asks every 15 s). */
  cacheMs?: number;
  /** Where the dashboard says it is ready (`orchid supervise`'s output). Never given a link. */
  log?: (line: string) => void;
  /**
   * The file the one-time link is written to (src/dashboard-link.ts; ~/.config/orchid/dashboard-link
   * in `orchid supervise`). Without it no link is written anywhere.
   */
  linkFile?: string;
  /** Started with --dashboard and ignoring the saved setting for this run. */
  oneRun?: boolean;
  /** How long a one-time link works (default LINK_MS). */
  linkMs?: number;
  /** How often the dashboard looks for a request for a new link (default 250 ms). */
  requestPollMs?: number;
  /** How Claude Code is logged in, for the health badges (src/dashboard-view.ts); a function is asked on each build. */
  login?: LoginKind | (() => LoginKind | undefined);
  /** Other names the page may be read by, such as a Tailscale name (`--dashboard-host`, or the setting's hosts). */
  allowHosts?: string[];
  /**
   * The access key's hash (src/dashboard-settings.ts). With it, every request not from this
   * machine's own browser signs in at /login first; without it, Orchid refuses to listen beyond
   * 127.0.0.1.
   */
  accessKey?: StoredKey;
  /** How long the first wrong key waits for its answer (default WRONG_KEY_DELAY_MS; tests pass 0). */
  wrongKeyDelayMs?: number;
  /** The wrong-key record, for tests to watch its holds (default: a new one with wrongKeyDelayMs). */
  wrongKeys?: WrongKeys;
  /** The clock, for tests. */
  now?: () => number;
}

/** The actor label for what the owner does on the page. */
export const DASHBOARD_OWNER_LABEL = "owner (dashboard)";
const ACTIONS = ["idle", "active", "stop"] as const;
type Action = (typeof ACTIONS)[number];
const TEXT = "text/plain; charset=utf-8";
const MAX_BODY = 4096;
const MAX_LOGIN_BODY = 1024;
/** What the owner line says when Orchid supervise starts a dashboard: the link itself is never printed. */
export const LINK_READY = "Dashboard link ready. Run `orchid dashboard --open`.";
const SESSION_ENDED = "Your session ended. Run orchid dashboard --open again.";
const NOT_SIGNED_IN = "Run orchid dashboard --open first, then try again.";

/** The dashboard this process runs, for `orchid dashboard --link` run here by the owner's Discord Run. */
let running: { link: () => void } | undefined;

/**
 * Write a fresh one-time link to the running dashboard's link file, never returning it, so a
 * command whose output reaches the ledger or Discord cannot leak it. False when no dashboard runs
 * in this process.
 */
export function printDashboardLink(): boolean {
  if (!running) return false;
  running.link();
  return true;
}

/**
 * The status page (docs/decisions/2026-12-07-dashboard-redesign.md). It binds to 127.0.0.1 by
 * default. Another device reaches it in one of two ways (docs/guide/dashboard.md#sharing-it-on-your-network):
 * through a proxy on this machine (Tailscale serve, Caddy) at a name given in `allowHosts`, or
 * bound to the network (`host` beyond loopback), which Orchid refuses unless an access key is
 * set. With a key, everything not from this machine's own browser signs in at /login first.
 *
 * Its one control is the state button (Idle, Active, Stop). Agents run as the owner's user and can
 * reach 127.0.0.1, so no plain request may act: an action needs the session cookie a one-time link
 * sets. The link is never printed (a service's output lands in the journal, which agents can
 * read): it is written to the link file only the owner can read, at start, when `orchid dashboard
 * --open` asks for one, and by `orchid dashboard --link` (owner-only). It works once, for LINK_MS,
 * and the file goes when it is used, when it expires and when the server closes. A session lasts
 * SESSION_MS at most, SESSION_IDLE_MS unused. Any website open in the browser can send requests to
 * 127.0.0.1 too, so an action also needs a JSON body (a cross-site form cannot send one), no
 * foreign Origin, and this machine's loopback name with no proxy in between. Other names are
 * refused, except the allowed ones (and, on the network, bare IP addresses), so DNS rebinding
 * cannot read it. A key session reads the page; acting from another device is #167, over the
 * same sessions (src/dashboard-access.ts).
 */
export function startDashboard(projects: RunningProject[], port: number, host = "127.0.0.1", jobs?: JobQueue, options: DashboardOptions = {}): Promise<Server> {
  const network = !loopbackBind(host);
  const accessKey = options.accessKey;
  // Beyond this machine only with a login: without one, anyone on the network could read it.
  if (network && !accessKey) return Promise.reject(new Error(NO_KEY_REFUSAL));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const linkMs = options.linkMs ?? LINK_MS;
  const linkFile = options.linkFile;
  const login = typeof options.login === "function" ? options.login : () => options.login as LoginKind | undefined;
  const allowed = new Set((options.allowHosts ?? []).map((h) => h.toLowerCase()));
  const cacheMs = options.cacheMs ?? 10_000;
  /** The unused one-time code, if any, and when it stops working: one at a time, as the file holds one. */
  let pending: { code: Buffer; until: number; timer: NodeJS.Timeout } | undefined;
  const sessions = new Sessions(now);
  const wrongKeys = options.wrongKeys ?? new WrongKeys(now, options.wrongKeyDelayMs);
  let requestTimer: NodeJS.Timeout | undefined;
  let clearRecord: (() => void) | undefined;
  let cookieName = "orchid_dashboard";
  let address = "";
  let interactions = 0;
  // Built at most once per cacheMs and shared by every viewer; nothing is built while no one asks.
  const view = cachedEvery(cacheMs, () => buildView(projects, jobs, undefined, login()));
  const status = cachedEvery(cacheMs, () => {
    const snapshots = projects.map((p) => {
      let configProblem: string | undefined;
      const config = configOrDefaults(p.project.paths.root, (text) => (configProblem = text));
      return { name: p.entry.name, configProblem, supervisor: p.supervisor?.status() ?? null, snapshot: p.project.snapshot().snapshot, board: buildBoard(p.project.ledger, config) };
    });
    return JSON.stringify(jobs ? { projects: snapshots, queue: jobs.list() } : snapshots, null, 2);
  });
  /** Forget the unused code and delete the link file. */
  const dropLink = () => {
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
    if (linkFile) removeFile(linkFile);
  };
  /** A new one-time code, replacing the last: written to the link file, never printed or returned. */
  const link = () => {
    dropLink();
    const code = randomBytes(24).toString("base64url");
    // Expired, the code goes and so does the file.
    const timer = setTimeout(dropLink, linkMs);
    timer.unref();
    pending = { code: Buffer.from(code), until: now() + linkMs, timer };
    if (linkFile) writeLinkFile(linkFile, `${address}/?t=${code}`);
  };
  /** Only a request in the private folder can cause renewal. No part of the link goes in a log. */
  const answerRequest = () => {
    if (!linkFile) return;
    try {
      const request = takeLinkRequest(linkFile);
      if (request && (request === "new" || !pending || !readLiveLink(linkFile)?.startsWith(`${address}/`))) link();
    } catch {
      log("Orchid could not renew the dashboard link. Check access to its private folder.");
    }
  };
  /** The request's session: a live one, "ended" (its cookie names none now), or "none" (no cookie). */
  const session = (req: IncomingMessage): Session | "ended" | "none" => {
    const given = cookieValue(req.headers.cookie, cookieName);
    return given === undefined ? "none" : sessions.find(given);
  };
  /** Whether this machine's browser holds a session a one-time link opened: only that may act. */
  const signedIn = (req: IncomingMessage) => {
    const s = session(req);
    return typeof s === "object" && s.kind === "link";
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const [url, query = ""] = (req.url ?? "/").split("?");
    if (!readableHost(req.headers.host, allowed, network)) return send(res, 403, TEXT, "This page answers only at 127.0.0.1 on this machine, or at a name it was set up with.");
    if (url === "/favicon.svg" || url === "/favicon.ico") {
      res.writeHead(200, { ...BASE_HEADERS, "content-type": "image/svg+xml", "cache-control": "max-age=86400", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
      res.end(ORCHID_FAVICON_SVG);
      return;
    }
    if (accessKey && (url === "/login" || url === "/logout")) return url === "/login" ? loginRoute(req, res, query) : logout(req, res);
    const local = localRequest(req);
    // With a key, a request from anywhere but this machine's own browser needs a session first.
    let keySession = false;
    if (accessKey && !local) {
      const s = session(req);
      if (typeof s !== "object") {
        if (url === "/" || url === "/index.html") return redirect(res, s === "ended" ? "/login?n=ended" : "/login");
        return send(res, 401, TEXT, "Sign in first, at /login.");
      }
      keySession = true;
    }
    if (url === "/api/action") return act(req, res);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, TEXT, "Method not allowed");
    // The raw status, for tools: unchanged in shape, built at most once per interval like the view.
    if (url === "/api/status") return send(res, 200, "application/json", status());
    if (url === "/api/view") return send(res, 200, "application/json", JSON.stringify(renderRegions(view())));
    if (url !== "/" && url !== "/index.html") return send(res, 404, TEXT, "Not found");
    const code = new URLSearchParams(query).get("t");
    if (code !== null) {
      // A one-time link: trade the code for a session cookie, then drop the code from the address.
      const headers: Record<string, string> = { ...BASE_HEADERS, location: "/", "cache-control": "no-store" };
      if (local && pending && pending.until > now() && sameSecret(code, pending.code)) {
        // Used, the code and its file go.
        dropLink();
        headers["set-cookie"] = sessionCookie(cookieName, sessions.open("link").value, false);
      }
      res.writeHead(303, headers);
      res.end();
      return;
    }
    const access = !local ? "read-only" : signedIn(req) ? "act" : "needs-link";
    const page = renderPage(view(), { access, canStop: !!options.onStop, signOut: keySession });
    res.writeHead(200, {
      ...PAGE_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // No other site may frame the page and trick a click on the state button.
      "content-security-policy": PAGE_CSP,
    });
    res.end(page);
  }

  /** The sign-in page (GET) and the key it posts (POST): a session cookie, or the page again saying why not. */
  async function loginRoute(req: IncomingMessage, res: ServerResponse, query: string): Promise<void> {
    if (req.method === "GET" || req.method === "HEAD") {
      const n = new URLSearchParams(query).get("n") as LoginNotice | null;
      return loginPage(res, n && LOGIN_NOTICES.includes(n) ? n : undefined);
    }
    if (req.method !== "POST") return send(res, 405, TEXT, "Method not allowed");
    // Every answer to a post is a redirect (post/redirect/get): reloading the page never posts the key again.
    if (!sameOrigin(req)) return redirect(res, "/login?n=bad-request");
    let text: string;
    try {
      text = await readBody(req, MAX_LOGIN_BODY);
    } catch (err) {
      if (err instanceof TooLarge) return send(res, 413, TEXT, "The body is too large.", { connection: "close" });
      throw err;
    }
    const typed = new URLSearchParams(text).get("key") ?? "";
    if (!typed || !keyMatches(typed, accessKey!)) {
      // A wrong key waits, longer each time from the same address; a right one never does (src/dashboard-access.ts).
      const hold = wrongKeys.fail(req.socket.remoteAddress ?? "");
      await wrongKeys.hold(hold);
      return redirect(res, "/login?n=wrong");
    }
    // Only a session a one-time link opens may act; a key session reads (#167 adds its actions).
    const opened = sessions.open("key");
    redirect(res, "/", { "set-cookie": sessionCookie(cookieName, opened.value, overHttps(req)) });
  }

  /** Sign out: end the session, clear the cookie, back to the sign-in page. */
  async function logout(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return send(res, 405, TEXT, "Method not allowed");
    if (!sameOrigin(req)) return send(res, 403, TEXT, "Refused: the request came from another site.");
    const given = cookieValue(req.headers.cookie, cookieName);
    if (given !== undefined) sessions.end(given);
    redirect(res, "/login?n=signed-out", { "set-cookie": clearedCookie(cookieName) });
  }

  function loginPage(res: ServerResponse, notice?: LoginNotice): void {
    res.writeHead(200, { ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": LOGIN_CSP });
    res.end(renderLoginPage({ notice }));
  }

  async function act(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") return send(res, 405, TEXT, "Method not allowed");
    const s = session(req);
    const refused = actionRefusal(req) ?? (s === "none" ? NOT_SIGNED_IN : s === "ended" || s.kind !== "link" ? SESSION_ENDED : undefined);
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
      else await ownerResume(ledger, sup, DASHBOARD_OWNER_LABEL, configOrDefaults(r.project.paths.root));
    });
    send(res, 200, "application/json", JSON.stringify(renderRegions(view.fresh())));
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err: Error) => {
      // The reason goes to Orchid's own output, never to whoever asked.
      log(`Dashboard error on ${req.method ?? "?"} ${(req.url ?? "/").split("?")[0]}: ${err.message}`);
      if (!res.headersSent) send(res, 500, TEXT, "The dashboard hit an error. Orchid's output says what went wrong.");
      else res.end();
    });
  });
  const me = { link };
  // Closed, it mints no more links, even while open connections still drain.
  const close = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    if (running === me) running = undefined;
    clearRecord?.();
    clearRecord = undefined;
    clearInterval(requestTimer);
    // Held wrong keys are answered now: a hold never delays stopping Orchid (#261).
    wrongKeys.stop();
    dropLink();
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
      try {
        link();
        if (linkFile) {
          // A request left over from before this start is answered by the link just written.
          removeFile(linkRequestFile(linkFile));
          clearRecord = recordDashboard(linkFile, { port: actual, network, proxy: !!allowed.size, signIn: !!accessKey, oneRun: !!options.oneRun });
          requestTimer = setInterval(answerRequest, options.requestPollMs ?? 250);
          requestTimer.unref();
        }
      } catch (err) {
        server.close();
        reject(err);
        return;
      }
      if (linkFile) {
        running = me;
        log(LINK_READY);
      }
      resolve(server);
    });
  });
}

function send(res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...BASE_HEADERS, "content-type": type, "cache-control": "no-store", ...extra });
  res.end(body);
}

/** Why an action request is refused before its cookie is checked, or undefined when it may go on. */
export function actionRefusal(req: IncomingMessage): string | undefined {
  if (!localRequest(req)) return "Actions are taken only from this machine, at 127.0.0.1.";
  if (!sameOrigin(req)) return "Refused: the request came from another site.";
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return "Refused: actions are sent as JSON.";
  return undefined;
}

/** A value built by `build` at most once per `ms`, shared by every caller in between; `.fresh()` rebuilds now. */
function cachedEvery<T>(ms: number, build: () => T): (() => T) & { fresh: () => T } {
  let value: T | undefined;
  let at = 0;
  const get = () => {
    if (value === undefined || Date.now() - at >= ms) {
      value = build();
      at = Date.now();
    }
    return value;
  };
  return Object.assign(get, {
    fresh: () => {
      value = undefined;
      return get();
    },
  });
}

function redirect(res: ServerResponse, location: string, extra: Record<string, string> = {}): void {
  res.writeHead(303, { ...BASE_HEADERS, location, "cache-control": "no-store", ...extra });
  res.end();
}

/**
 * The page's policy: nothing from outside, its own inline style and script, requests only back
 * to itself, never framed. Forms post only here (the Sign out button).
 */
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
/** The sign-in page runs no script at all. */
const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
/** On every answer, errors and redirects included: nothing is sniffed, framed, or allowed to load anything. */
const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;
/** The pages add their own policy (PAGE_CSP, LOGIN_CSP) and same-origin isolation. */
const PAGE_HEADERS = { ...BASE_HEADERS, "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin" } as const;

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
