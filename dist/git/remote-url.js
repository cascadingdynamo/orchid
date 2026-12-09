import { hostname, networkInterfaces } from "node:os";
import { GIT_OUTPUT } from "../text/lines.js";
/**
 * The one judge of a remote's URL (PR #283 round 6; #317, classes 1 and 5). Every URL Orchid
 * decides something about goes through here, whether it read the URL raw (config, `-c`, a
 * `--null` value) or as git printed it after insteadOf (`remote get-url`, `ls-remote --get-url`).
 *
 * Git prints a rewritten URL raw, and a config file can hold an LF as `\n`, so a URL an agent
 * shaped could print as two lines that each name something harmless while git uses the one URL.
 * No real remote needs a control character, so a URL with any (C0, NUL, CR, LF, tab, DEL) is
 * refused rather than read. And only a URL that is provably on another machine counts as remote:
 * anything else, a path, `file:`, a remote helper (`x::y`) or a scheme Orchid does not know, is
 * treated as on this machine, so it is checked against the agents' areas and hardened, never
 * run plain.
 */
/** A control character: C0 (NUL, tab, LF, CR, ESC ...) or DEL. */
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Schemes git reaches another machine with. */
const NETWORK = /^(?:ssh|git\+ssh|ssh\+git|git|https?|ftps?):\/\/[^/\\]/i;
/**
 * ssh's `[user@]host:path`: git reads it so when a colon comes before any slash, the host is a
 * plain name or a bracketed address, and it is neither a `scheme://` URL (`file://`, NETWORK's
 * are checked above) nor an `x::y` remote helper. A one-letter host is a Windows drive, read here
 * as a path.
 */
const SCP = /^(?:[^@/\\:]+@)?(?:[A-Za-z0-9._-]{2,}|\[[^\]/\\]+\]):(?!:|\/\/)/;
/** Throws when `u` has a control character. */
function refuseControl(u, what) {
    if (CONTROL.test(u))
        throw new Error(`Orchid uses no ${what} with a control character in it (${JSON.stringify(u)}): no real remote needs one, and git prints it so that it can read as something else (#317).`);
}
/**
 * The host a network URL or an scp-like address names, lower case, without brackets, user or port;
 * undefined when its authority does not read as `[user@]host[:port]` (#317, class 4): a backslash,
 * a port that is not digits (`ssh://127.0.0.1C:\\Users\\x`), a host that is no host name or
 * bracketed address. judgeUrl then judges it local, so it fails closed.
 */
export function hostOf(u) {
    const net = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)/i.exec(u);
    const scp = net ? undefined : /^(?:[^@/\\:]+@)?(\[[^\]/\\]+\]|[^@/\\:]+):/.exec(u);
    let host;
    if (net) {
        const authority = net[1];
        if (/[\\\s?#]/.test(authority))
            return undefined;
        const hostPort = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d*)?$/i.exec(authority.slice(authority.lastIndexOf("@") + 1));
        if (!hostPort)
            return undefined;
        host = hostPort[1];
    }
    else if (scp)
        host = scp[1];
    else
        return undefined;
    host = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    // A name of letters, digits, dots and dashes, or an IPv6 address: anything else is not judged.
    return /^[a-z0-9._-]+$/.test(host) || /^[0-9a-f:.]+$/.test(host) ? host : undefined;
}
/**
 * An IPv4 address in any form `inet_aton` reads (what ssh and git resolve a host with): one to four
 * parts, each decimal, octal (leading 0) or hex (0x), the last filling the remaining bytes. As a
 * number, or undefined when `h` is not one.
 */
function ipv4(h) {
    const parts = h.split(".");
    if (parts.length > 4 || parts.some((p) => !/^(0x[0-9a-f]*|0[0-7]*|[1-9][0-9]*)$/i.test(p)))
        return undefined;
    const nums = parts.map((p) => (/^0x/i.test(p) ? parseInt(p.slice(2) || "0", 16) : /^0./.test(p) ? parseInt(p, 8) : Number(p)));
    let out = 0;
    for (let i = 0; i < nums.length - 1; i++) {
        if (nums[i] > 255)
            return undefined;
        out = out * 256 + nums[i];
    }
    const rest = 4 - (nums.length - 1);
    const last = nums.at(-1);
    if (last >= 256 ** rest)
        return undefined;
    return out * 256 ** rest + last;
}
/** This machine's own names and addresses: its host name (and its first label) and every interface's address. */
function ownNames() {
    const out = new Set();
    const name = hostname().toLowerCase().replace(/\.$/, "");
    if (name)
        out.add(name).add(name.split(".")[0]);
    for (const list of Object.values(networkInterfaces()))
        for (const a of list ?? [])
            out.add(a.address.toLowerCase().replace(/%.*$/, ""));
    return out;
}
/**
 * Whether `host` is this machine (#341): `localhost` and `*.localhost`, this machine's own name, a
 * loopback or unspecified address (127/8 in every inet_aton form, 0.0.0.0, `::1`, `::`, their
 * IPv4-mapped forms), and the address of any of its interfaces. A name that only DNS or the hosts
 * file maps here is not caught: that needs a lookup (docs/decisions, "The daemon never acts
 * through what agents control").
 */
export function isThisMachine(host) {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "").replace(/\.$/, "");
    if (h === "localhost" || h.endsWith(".localhost"))
        return true;
    const mapped = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)?.[1] ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(h)?.[1];
    const v4 = ipv4(mapped ?? h);
    if (v4 !== undefined && (v4 >>> 24 === 127 || v4 === 0))
        return true;
    if (/^[0:]*:0*1?$/.test(h) && h.includes(":"))
        return true;
    return ownNames().has(h) || (v4 !== undefined && ownNames().has([v4 >>> 24, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255].join(".")));
}
/** Whether `u` uses a network transport (`scheme://host`, or ssh's `host:path`), whichever machine it reaches. */
export function overNetwork(u) {
    return NETWORK.test(u) || SCP.test(u);
}
/**
 * Whether `u` is provably on another machine ("remote") or not ("local": on this machine, or
 * not known to be elsewhere). A network URL whose host is this machine is local (#341): its other
 * side runs here. Throws for a URL with a control character.
 */
export function judgeUrl(u) {
    refuseControl(u, "remote URL");
    if (!overNetwork(u))
        return "local";
    const host = hostOf(u);
    return host === undefined || host === "" || isThisMachine(host) ? "local" : "remote";
}
/** Whether judgeUrl accepts `u`: for code that answers "not that remote" rather than throwing. */
export function urlAccepted(u) {
    return !CONTROL.test(u);
}
/** A rewrite rule's base or prefix (`url.<base>.insteadOf=<prefix>`), judged as a URL is: git splices them into one. */
export function judgeRewrite(part) {
    refuseControl(part, "url.<base>.insteadOf rule");
    return part;
}
/** A remote's name, as `git remote` lists it: one with a control character is refused, as its URL would be. */
export function judgeRemoteName(name) {
    refuseControl(name, "remote name");
    return name;
}
/**
 * The URL in what git printed for a query about one URL (`ls-remote --get-url`, `remote get-url`
 * without `--all`): exactly one line, ended by git's LF. More than one line is refused, not split.
 */
export function oneUrl(out) {
    const u = out.endsWith(GIT_OUTPUT) ? out.slice(0, -GIT_OUTPUT.length) : out;
    if (u.includes(GIT_OUTPUT))
        throw new Error(`Orchid uses no remote whose URL git prints as more than one line (${JSON.stringify(u)}) (#317).`);
    judgeUrl(u);
    return u;
}
/**
 * The URLs in what git printed for a query about several (`remote get-url --all`): one a line,
 * each judged. Sound only beside the raw values judged: a raw URL and every rewrite rule with no
 * control character cannot make a printed URL with an LF in it.
 */
export function urlLines(out) {
    const urls = out.split(GIT_OUTPUT).filter(Boolean);
    for (const u of urls)
        judgeUrl(u);
    return urls;
}
