import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

/**
 * Who may use the dashboard (docs/guide/dashboard.md#sharing-it-on-your-network): the access key
 * for other devices, the sessions both ways of signing in hand out, the limit on wrong keys, and
 * the request checks (loopback, origin, Host). src/dashboard.ts routes; this decides.
 *
 * Two ways in, one session store:
 * - "link": a one-time link from the owner's own machine (src/dashboard-link.ts). May act.
 * - "key": the access key typed on another device's login page. Read-only until #167, which
 *   adds actions over this same session: each session already carries its own `csrf` secret for
 *   #167's forms, and `sameOrigin` is the origin check those actions need.
 */

/** A session ends 12 hours after it began, or after 2 hours without an action or a page load. */
export const SESSION_MS = 12 * 60 * 60_000;
export const SESSION_IDLE_MS = 2 * 60 * 60_000;
/**
 * The most sessions kept of each kind; one more drops that kind's oldest. Counted per kind, so
 * signing in with the key from many devices never ends the owner's own link session.
 */
export const MAX_SESSIONS = 8;

export type SessionKind = "link" | "key";

export interface Session {
  kind: SessionKind;
  /** The cookie value. */
  value: Buffer;
  /** A second secret for this session only, for #167's actions to send back: never in the cookie. */
  csrf: string;
  started: number;
  used: number;
}

/** The sessions one dashboard start hands out, in memory only: a restart signs everyone out. */
export class Sessions {
  private list: Session[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  /** A new session; its cookie value is returned once, to be set and never logged. */
  open(kind: SessionKind): { value: string; session: Session } {
    const value = randomBytes(32).toString("base64url");
    const t = this.now();
    const session = { kind, value: Buffer.from(value), csrf: randomBytes(24).toString("base64url"), started: t, used: t };
    this.list.push(session);
    const same = this.list.filter((x) => x.kind === kind);
    if (same.length > MAX_SESSIONS) {
      const drop = new Set(same.slice(0, same.length - MAX_SESSIONS));
      this.list = this.list.filter((x) => !drop.has(x));
    }
    return { value, session };
  }

  /** The session a cookie value names, marked used; "ended" when it names none (it had one once, or never). */
  find(given: string): Session | "ended" {
    const t = this.now();
    this.list = this.list.filter((s) => t - s.started < SESSION_MS && t - s.used < SESSION_IDLE_MS);
    const s = this.list.find((x) => sameSecret(given, x.value));
    if (!s) return "ended";
    s.used = t;
    return s;
  }

  /** End the session with this cookie value (sign out). */
  end(given: string): void {
    this.list = this.list.filter((x) => !sameSecret(given, x.value));
  }

  get size(): number {
    return this.list.length;
  }
}

/** Compare a given secret with a stored one in constant time. */
export function sameSecret(given: string, want: Buffer): boolean {
  const g = Buffer.from(given);
  return g.length === want.length && timingSafeEqual(g, want);
}

// ---- The access key ---------------------------------------------------------------------------

/** Letters that can't be mistaken for each other when typed from a phone: no 0/o, 1/l/i. */
const KEY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const KEY_GROUPS = 6;
const KEY_GROUP_LEN = 5;

/**
 * What the settings file keeps of the key: a salted SHA-256 hash, never the key. The key is
 * random with about 147 bits, so a slow hash (scrypt, bcrypt) would add nothing against guessing,
 * which is hopeless at that size; it would only give a flood of sign-ins CPU to burn. Checking a
 * key costs microseconds, so nothing has to be locked out to protect the machine.
 */
export interface StoredKey {
  salt: string;
  hash: string;
  /** When it was made (ISO), for `orchid doctor`. */
  made: string;
}

/** A new access key, about 147 bits: six groups of five, e.g. `k7mzq-...`. Shown once, kept only as a hash. */
export function newAccessKey(now = new Date()): { key: string; stored: StoredKey } {
  const groups: string[] = [];
  for (let g = 0; g < KEY_GROUPS; g++) {
    let s = "";
    for (let i = 0; i < KEY_GROUP_LEN; i++) s += KEY_ALPHABET[randomInt(KEY_ALPHABET.length)];
    groups.push(s);
  }
  const key = groups.join("-");
  const salt = randomBytes(16).toString("base64url");
  return { key, stored: { salt, hash: hashKey(key, salt), made: now.toISOString() } };
}

/** The key as typed, made comparable: case, spaces and dashes don't matter. */
function normalizeKey(typed: string): string {
  return typed.toLowerCase().replace(/[\s-]/g, "");
}

function hashKey(key: string, salt: string): string {
  return createHash("sha256").update(`${salt}:${normalizeKey(key)}`).digest("base64url");
}

/** Whether a typed key is the stored one, compared in constant time. */
export function keyMatches(typed: string, stored: StoredKey): boolean {
  if (typed.length > 200) return false;
  const want = Buffer.from(stored.hash, "base64url");
  const got = Buffer.from(hashKey(typed, stored.salt), "base64url");
  return got.length === want.length && timingSafeEqual(got, want);
}

// ---- Wrong keys -------------------------------------------------------------------------------

/** How long the first wrong key from an address waits for its answer; each more doubles it, up to 16 times that (8 s). */
export const WRONG_KEY_DELAY_MS = 500;
/** The hold stops growing at the fifth wrong key, so only that many times are kept per address. */
export const WRONG_KEY_STEPS = 5;
/** Wrong keys older than this no longer count. */
export const WRONG_KEY_WINDOW_MS = 15 * 60_000;
/** The most addresses remembered; one more forgets the one quiet longest (many addresses, e.g. IPv6, can't grow it). */
export const WRONG_KEY_ADDRESSES = 1000;
/** The most wrong-key answers held at once; past that, a wrong key is answered unheld. */
export const WRONG_KEY_HELD = 32;

/**
 * Slows wrong keys down without ever refusing a right one. A wrong key is answered only after a
 * delay that grows with that address's recent wrong keys; a right key is answered at once,
 * whatever anyone else tried. A lockout would let anyone on the network (or, behind a proxy,
 * anyone at all, since every request then comes from the proxy's address) keep the owner out.
 * X-Forwarded-For is never trusted here.
 *
 * Everything here is bounded, since it runs on the daemon's event loop: WRONG_KEY_STEPS times per
 * address, WRONG_KEY_ADDRESSES addresses, WRONG_KEY_HELD answers held at once. Each call costs
 * the same however many wrong keys came before. A hold never delays stopping Orchid (#261): its
 * timer does not keep the process running, and stop(), called when the page closes, ends every
 * hold at once.
 */
export class WrongKeys {
  /** Address to its recent wrong-key times, oldest first; the map's order is by last wrong key. */
  private fails = new Map<string, number[]>();
  private held = 0;
  /** Ends each hold now running. */
  private waits = new Set<() => void>();
  private stopped = false;
  constructor(
    private readonly now: () => number = Date.now,
    private readonly baseMs = WRONG_KEY_DELAY_MS,
  ) {}

  /**
   * Record a wrong key from this address; returns how long to hold its answer, 0 when it is
   * answered at once (no delay, or WRONG_KEY_HELD already held). A non-zero hold takes a slot:
   * give it back with release() when the answer is sent.
   */
  fail(from: string): number {
    const t = this.now();
    this.prune(t);
    const recent = (this.fails.get(from) ?? []).filter((at) => t - at < WRONG_KEY_WINDOW_MS);
    recent.push(t);
    if (recent.length > WRONG_KEY_STEPS) recent.splice(0, recent.length - WRONG_KEY_STEPS);
    // Re-inserted, it becomes the newest; past the limit the quietest address goes.
    this.fails.delete(from);
    this.fails.set(from, recent);
    if (this.fails.size > WRONG_KEY_ADDRESSES) this.fails.delete(this.fails.keys().next().value!);
    const ms = this.baseMs * 2 ** (recent.length - 1);
    if (ms <= 0 || this.held >= WRONG_KEY_HELD) return 0;
    this.held++;
    return ms;
  }

  /** A held answer was sent. */
  release(): void {
    if (this.held > 0) this.held--;
  }

  /**
   * Wait out a hold fail() gave, then give its slot back. The timer is unref'd, and stop() ends
   * the wait at once; after stop() nothing is held.
   */
  async hold(ms: number): Promise<void> {
    if (ms <= 0) return;
    try {
      if (this.stopped) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waits.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref();
        this.waits.add(done);
      });
    } finally {
      this.release();
    }
  }

  /** The page is closing: end every hold now, and hold nothing from here on. */
  stop(): void {
    this.stopped = true;
    for (const done of [...this.waits]) done();
  }

  /** Drop addresses whose last wrong key is past the window: they sit at the front of the map. */
  private prune(t: number): void {
    for (const [k, v] of this.fails) {
      if (t - v[v.length - 1]! < WRONG_KEY_WINDOW_MS) break;
      this.fails.delete(k);
    }
  }

  /** For tests: addresses remembered, times kept for one, and answers held now. */
  get addresses(): number {
    return this.fails.size;
  }
  timesFor(from: string): number {
    return this.fails.get(from)?.length ?? 0;
  }
  get holding(): number {
    return this.held;
  }
}

// ---- Requests ---------------------------------------------------------------------------------

/** Whether an address is this machine's loopback (127.0.0.0/8, ::1, or 127.x mapped into IPv6). */
export function loopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.replace(/^::ffff:/i, "");
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a) || a.toLowerCase() === "localhost";
}

/** Whether a Host header names this machine's loopback: 127.0.0.1, localhost or [::1], with any port. */
export function loopbackHost(host: string | undefined): boolean {
  return !!host && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

/** A Host header's name, without the port and brackets, lower case. */
export function hostName(host: string): string {
  const h = host.toLowerCase();
  if (h.startsWith("[")) return h.slice(1, h.indexOf("]") > 0 ? h.indexOf("]") : undefined);
  return h.replace(/:\d+$/, "");
}

/**
 * Whether the page may be read by this Host: a loopback name, an allowed name (any port), or, when
 * served on the network, an IP address. A DNS rebinding attack needs a name the attacker owns, so
 * a bare address is safe to answer; any other name is refused.
 */
export function readableHost(host: string | undefined, allowed: ReadonlySet<string>, network = false): boolean {
  if (loopbackHost(host)) return true;
  if (!host) return false;
  const name = hostName(host);
  return allowed.has(name) || (network && isIP(name) !== 0);
}

/**
 * Whether the request comes straight from this machine's browser: from a loopback address, at a
 * loopback Host, and with no proxy headers. A proxy (Tailscale serve, Caddy) adds them, and what
 * comes through it is never treated as local; a device on the network that names 127.0.0.1 as
 * its Host still comes from its own address.
 */
export function localRequest(req: IncomingMessage): boolean {
  const h = req.headers;
  return loopbackAddress(req.socket.remoteAddress) && loopbackHost(h.host) && h["x-forwarded-for"] === undefined && h["x-forwarded-host"] === undefined && h.forwarded === undefined;
}

/** Whether a request is from the page's own origin: no foreign Origin and no cross-site fetch. #167's actions check this too. */
export function sameOrigin(req: IncomingMessage): boolean {
  const h = req.headers;
  if (h["sec-fetch-site"] !== undefined && h["sec-fetch-site"] !== "same-origin") return false;
  if (h.origin === undefined) return true;
  return h.origin === `http://${h.host}` || h.origin === `https://${h.host}`;
}

/** Whether the browser reached the page over HTTPS, as a proxy in front says: then the cookie is Secure. */
export function overHttps(req: IncomingMessage): boolean {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]!.trim().toLowerCase();
  return proto === "https" || /proto=https/i.test(String(req.headers.forwarded ?? ""));
}

/** A cookie's value from a Cookie header, or undefined. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** The Set-Cookie value for a session: HttpOnly, SameSite=Strict, and Secure when reached over HTTPS. */
export function sessionCookie(name: string, value: string, secure: boolean): string {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure ? "; Secure" : ""}`;
}

/** The Set-Cookie value that clears a session cookie. */
export function clearedCookie(name: string): string {
  return `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
