import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ORCHID_ICON_SVG } from "./dashboard-icon.js";
import { orchidUserDir, writePrivateFile } from "./setup/env.js";
import { appMenuDir } from "./setup/user-paths.js";

/**
 * The dashboard's one-time link lives in one file only you can read, never in a terminal or a log
 * (docs/guide/dashboard.md#opening-it): `orchid supervise` may run as a service whose output goes
 * to the journal, which agents can read. The file is under ~/.config/orchid, which the agents'
 * sandbox denies (credentialPaths in src/authority/sandbox.ts, from src/setup/user-paths.ts). The dashboard writes it; `orchid
 * dashboard --open`, run by you, reads it and opens the browser.
 */

/** How long a one-time link works. */
export const LINK_MS = 10 * 60_000;

/** Where the running dashboard keeps its one-time link: ~/.config/orchid/dashboard-link. */
export function dashboardLinkFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(orchidUserDir(env), "dashboard-link");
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
    const link = readFileSync(file, "utf8").trim();
    // Only ever a page on this machine: whatever else the file says is not opened.
    return /^http:\/\/(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]):\d{1,5}\/\?t=[\w-]+$/.test(link) ? link : undefined;
  } catch {
    return undefined;
  }
}

export interface OpenOptions {
  /** The link file (default ~/.config/orchid/dashboard-link). */
  file: string;
  /** Opens a URL in the browser. */
  openUrl: (url: string) => void;
  /** How long to wait for the running dashboard to write a new link. */
  waitMs?: number;
  pollMs?: number;
}

/**
 * Open the dashboard with a live one-time link: the one in the file, or a new one the running
 * dashboard writes when asked (it watches for the request file, which only you can write: the
 * folder is outside every agent's reach). The link is never returned or printed. False when no
 * dashboard answered.
 */
export async function openDashboard(o: OpenOptions): Promise<boolean> {
  let link = readLiveLink(o.file);
  if (!link) {
    const asked = Date.now();
    writePrivateFile(linkRequestFile(o.file), `${asked}\n`);
    const until = asked + (o.waitMs ?? 5000);
    while (!link && Date.now() < until) {
      await new Promise((r) => setTimeout(r, o.pollMs ?? 100));
      link = readLiveLink(o.file);
    }
    if (!link) removeFile(linkRequestFile(o.file));
  }
  if (!link) return false;
  o.openUrl(link);
  return true;
}

/** Open a URL in the default browser: xdg-open, open, or start. The process is left to run on its own. */
export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

/** Where the Linux app-menu entry goes: ~/.local/share/applications/orchid-dashboard.desktop (XDG_DATA_HOME). */
export function launcherFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(appMenuDir(env, home), "orchid-dashboard.desktop");
}

/** The command that runs this Orchid, as absolute paths: node and the checkout's dist/cli/main.js. */
export function orchidCommand(orchidRoot: string): string[] {
  return [process.execPath, path.join(orchidRoot, "dist", "cli", "main.js")];
}

/** One argument of a desktop entry's Exec line, quoted as the freedesktop spec asks. */
function execArg(a: string): string {
  return /^[\w./:@+=-]+$/.test(a) ? a : `"${a.replace(/(["`$\\])/g, "\\$1")}"`;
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
