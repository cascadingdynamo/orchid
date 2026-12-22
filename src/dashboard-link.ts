import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ORCHID_ICON_SVG } from "./dashboard-icon.js";
import { orchidUserDir, readPrivateFile, writePrivateFile } from "./setup/env.js";
import { appMenuDir } from "./setup/user-paths.js";
import { windowsProgram } from "./shell/system-program.js";
import { tryProgramPath } from "./fs/program.js";

/**
 * The dashboard's one-time link lives in one file only you can read, never in a terminal or a log
 * (docs/guide/dashboard.md#opening-it): `orchid supervise` may run as a service whose output goes
 * to the journal, which agents can read. The file is under ~/.config/orchid, which the agents'
 * sandbox denies (credentialPaths in src/authority/sandbox.ts, from src/setup/user-paths.ts). The dashboard writes it; `orchid
 * dashboard --open`, run by you, reads it and opens the browser.
 */

/** How long a one-time link works. */
export const LINK_MS = 10 * 60_000;

/**
 * Where the running dashboard keeps its one-time link: ~/.config/orchid/dashboard-link. The owner's
 * commands pass the folder the running Orchid recorded (ownerUserDir), so a shell with another
 * XDG_CONFIG_HOME still meets it there (#188).
 */
export function dashboardLinkFile(env: NodeJS.ProcessEnv = process.env, dir: string = orchidUserDir(env)): string {
  return path.join(dir, "dashboard-link");
}

/** Where `orchid dashboard --open` asks the running dashboard for a new link: the link file's name plus `.request`. */
export function linkRequestFile(linkFile: string): string {
  return `${linkFile}.request`;
}

/** Replace the link file with this link, one line, readable only by you. */
export function writeLinkFile(file: string, link: string): void {
  writePrivateFile(file, `${link}\n`);
}

/** Delete a file if it is there. */
export function removeFile(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** The link in the file, if it is there and young enough to work; a stale one (Orchid died) counts as none. */
export function readLiveLink(file: string, now = Date.now()): string | undefined {
  try {
    if (now - statSync(file).mtimeMs >= LINK_MS) return undefined;
    const read = readPrivateFile(file);
    if (read.state !== "ok") return undefined;
    const link = read.text.trim();
    // Only ever a page on this machine: whatever else the file says is not opened.
    return /^http:\/\/(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]):\d{1,5}\/\?t=[\w-]+$/.test(link) ? link : undefined;
  } catch {
    return undefined;
  }
}

interface RequestOptions {
  /** The link file (default ~/.config/orchid/dashboard-link). */
  file: string;
  /** The port the running dashboard recorded, when known. */
  port?: number;
  /** How long to wait for the running dashboard to write a new link. */
  waitMs?: number;
  pollMs?: number;
}

export interface OpenOptions extends RequestOptions {
  /** Opens a URL in the browser (openInBrowser). */
  openUrl: (url: string) => void | Promise<void>;
}

function currentLink(o: RequestOptions): string | undefined {
  const link = readLiveLink(o.file);
  return o.port && !link?.startsWith(`http://127.0.0.1:${o.port}/`) ? undefined : link;
}

const RENEW = "new link\n";

/** A normal open can share an unused link. An explicit --link asks to replace it. */
export function takeLinkRequest(file: string): "new" | "open" | undefined {
  const request = linkRequestFile(file);
  if (!existsSync(request)) return undefined;
  const read = readPrivateFile(request);
  if (read.state !== "ok" || !read.text.endsWith("\n")) return undefined;
  removeFile(request);
  return read.text.trim() === RENEW.trim() ? "new" : "open";
}

/** Wait for the server to write the private file. A link left before the request is no reply. */
async function requestLink(o: RequestOptions, renew: boolean): Promise<string | undefined> {
  const before = renew ? currentLink(o) : undefined;
  const asked = Date.now();
  writePrivateFile(linkRequestFile(o.file), renew ? RENEW : `${asked}\n`);
  const until = asked + (o.waitMs ?? 5000);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, o.pollMs ?? 100));
    const link = currentLink(o);
    if (link && link !== before) return link;
  }
  removeFile(linkRequestFile(o.file));
  return undefined;
}

/** Only the owner command may request renewal. Its caller never gets the link. */
export async function renewDashboardLink(o: RequestOptions): Promise<boolean> {
  return !!(await requestLink(o, true));
}

/**
 * Open the dashboard with a live one-time link: the one in the file, or a new one the running
 * dashboard writes when asked (it watches for the request file, which only you can write: the
 * folder is outside every agent's reach). The link is never returned or printed. False when no
 * dashboard answered.
 */
export async function openDashboard(o: OpenOptions): Promise<boolean> {
  const link = currentLink(o) ?? await requestLink(o, false);
  if (!link) return false;
  await o.openUrl(link);
  return true;
}

/**
 * The program that opens a file in the default browser, and its arguments: xdg-open, open, or
 * explorer.exe, by its absolute path in the Windows folder (a bare name is looked for in the working
 * folder first, #237). Never cmd.exe's start: cmd reads a `&` in the path (a profile folder named
 * A&B) as a second command (#188).
 */
export function browserCommand(target: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  return platform === "darwin" ? ["open", [target]] : platform === "win32" ? [windowsProgram("explorer.exe", "win32"), [target]] : ["xdg-open", [target]];
}

/** The page `--open` hands the browser: it forwards to the link at once, by meta refresh and by script, with a plain link if a browser blocks both. */
export function redirectPage(url: string): string {
  const attr = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return [
    "<!DOCTYPE html>",
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${attr}">`,
    "<title>Orchid dashboard</title>",
    `<script>location.replace(${JSON.stringify(url).replace(/</g, "\\u003c")})</script>`,
    `<p><a href="${attr}">Open the Orchid dashboard</a></p>`,
    "",
  ].join("\n");
}

export interface BrowserOptions {
  /** Starts the browser on the page (default: browserCommand, detached). */
  launch?: (target: string) => void;
  /** True once the page has done its work (the link was used), so it can go early. */
  until?: () => boolean;
  /** How long the page stays at most. */
  maxMs?: number;
  pollMs?: number;
}

/** How long a forwarding page may stay before a later run sweeps it (a run that was killed). */
const PAGE_MS = 2 * 60_000;

/**
 * Open a URL in the default browser without putting it on a command line, where any program on
 * the machine can read it (/proc/<pid>/cmdline): write a page only you can read into `dir` (Orchid's
 * private folder) that forwards to the URL, open that file, and delete it once `until` says the
 * link was used, or after `maxMs`.
 */
export async function openInBrowser(url: string, dir: string, o: BrowserOptions = {}): Promise<void> {
  sweepPages(dir);
  const page = path.join(dir, `open-${randomBytes(12).toString("hex")}.html`);
  writePrivateFile(page, redirectPage(url));
  try {
    (o.launch ?? launch)(page);
    const until = Date.now() + (o.maxMs ?? 30_000);
    while (Date.now() < until && !o.until?.()) await new Promise((r) => setTimeout(r, o.pollMs ?? 200));
  } finally {
    removeFile(page);
  }
}

function launch(target: string): void {
  const [cmd, args] = browserCommand(target);
  // By its absolute path (src/fs/program.ts): never an opener found in the working folder (#237).
  const program = tryProgramPath(cmd);
  if (!program) return;
  const child = spawn(program, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

/** Delete forwarding pages older than PAGE_MS. */
function sweepPages(dir: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!/^open-[\w-]+\.html$/.test(n)) continue;
    const f = path.join(dir, n);
    try {
      if (Date.now() - statSync(f).mtimeMs > PAGE_MS) removeFile(f);
    } catch {
      // Gone already.
    }
  }
}

/** Where the Linux app-menu entry goes: ~/.local/share/applications/orchid-dashboard.desktop (XDG_DATA_HOME). */
export function launcherFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(appMenuDir(env, home), "orchid-dashboard.desktop");
}

/** The command that runs this Orchid, as absolute paths: node and the checkout's dist/cli/main.js. */
export function orchidCommand(orchidRoot: string): string[] {
  return [process.execPath, path.join(orchidRoot, "dist", "cli", "main.js")];
}

/** One argument of a desktop entry's Exec line, quoted as the freedesktop spec asks; `%` is `%%`, else it reads as a field code. */
function execArg(a: string): string {
  const quoted = /^[\w./:@+=-]+$/.test(a) ? a : `"${a.replace(/(["`$\\])/g, "\\$1")}"`;
  return quoted.replace(/%/g, "%%");
}

export interface LauncherOptions {
  /** The command that runs Orchid, as absolute paths: a desktop session's PATH often lacks node (nvm). */
  command: string[];
  /** The Orchid checkout, for the brand kit's icon. */
  orchidRoot: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** The desktop entry's text: "Orchid dashboard" in the app menu runs `orchid dashboard --open`. */
export function launcherEntry(command: string[], icon: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Orchid dashboard",
    "Comment=Open Orchid's status page, signed in, in your browser",
    `Exec=${[...command, "dashboard", "--open"].map(execArg).join(" ")}`,
    `Icon=${icon}`,
    "Terminal=false",
    "Categories=Development;",
    "",
  ].join("\n");
}

/**
 * Write the Linux app-menu entry. Its icon is the brand kit's PNG when the checkout has it, else
 * the copy of the icon Orchid carries (src/dashboard-icon.ts), written beside the entry. Returns
 * the entry's path.
 */
export function installLauncher(o: LauncherOptions): string {
  const file = launcherFile(o.env, o.home);
  let icon = path.join(o.orchidRoot, "assets", "brand", "orchid-icon-transparent.png");
  if (!existsSync(icon)) {
    icon = path.join(path.dirname(path.dirname(file)), "icons", "orchid-dashboard.svg");
    writePublic(icon, ORCHID_ICON_SVG);
  }
  writePublic(file, launcherEntry(o.command, icon));
  return file;
}

/** The entry and its icon hold nothing secret; the menu reads them like any other app's. */
function writePublic(file: string, body: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}
