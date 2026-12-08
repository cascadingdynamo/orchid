import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ORCHID_ICON_SVG } from "./dashboard-icon.js";
import { orchidUserDir, writePrivateFile } from "./setup/env.js";
/**
 * The dashboard's one-time link lives in one file only you can read, never in a terminal or a log
 * (docs/guide/dashboard.md#opening-it): `orchid supervise` may run as a service whose output goes
 * to the journal, which agents can read. The file is under ~/.config/orchid, which the agents'
 * sandbox denies (CREDENTIAL_PATHS in src/authority/sandbox.ts). The dashboard writes it; `orchid
 * dashboard --open`, run by you, reads it and opens the browser.
 */
/** How long a one-time link works. */
export const LINK_MS = 10 * 60_000;
/** Where the running dashboard keeps its one-time link: ~/.config/orchid/dashboard-link. */
export function dashboardLinkFile(env = process.env) {
    return path.join(orchidUserDir(env), "dashboard-link");
}
/** Where `orchid dashboard --open` asks the running dashboard for a new link: the link file's name plus `.request`. */
export function linkRequestFile(linkFile) {
    return `${linkFile}.request`;
}
/** Replace the link file with this link, one line, readable only by you. */
export function writeLinkFile(file, link) {
    writePrivateFile(file, `${link}\n`);
}
/** Delete a file if it is there. */
export function removeFile(file) {
    try {
        unlinkSync(file);
    }
    catch {
        // Already gone.
    }
}
/** The link in the file, if it is there and young enough to work; a stale one (Orchid died) counts as none. */
export function readLiveLink(file, now = Date.now()) {
    try {
        if (now - statSync(file).mtimeMs >= LINK_MS)
            return undefined;
        const link = readFileSync(file, "utf8").trim();
        // Only ever a page on this machine: whatever else the file says is not opened.
        return /^http:\/\/(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\]):\d{1,5}\/\?t=[\w-]+$/.test(link) ? link : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Open the dashboard with a live one-time link: the one in the file, or a new one the running
 * dashboard writes when asked (it watches for the request file, which only you can write: the
 * folder is outside every agent's reach). The link is never returned or printed. False when no
 * dashboard answered.
 */
export async function openDashboard(o) {
    let link = readLiveLink(o.file);
    if (!link) {
        const asked = Date.now();
        writePrivateFile(linkRequestFile(o.file), `${asked}\n`);
        const until = asked + (o.waitMs ?? 5000);
        while (!link && Date.now() < until) {
            await new Promise((r) => setTimeout(r, o.pollMs ?? 100));
            link = readLiveLink(o.file);
        }
        if (!link)
            removeFile(linkRequestFile(o.file));
    }
    if (!link)
        return false;
    o.openUrl(link);
    return true;
}
/** Open a URL in the default browser: xdg-open, open, or start. The process is left to run on its own. */
export function openInBrowser(url) {
    const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => { });
    child.unref();
}
/** Where the Linux app-menu entry goes: ~/.local/share/applications/orchid-dashboard.desktop (XDG_DATA_HOME). */
export function launcherFile(env = process.env, home = os.homedir()) {
    return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "applications", "orchid-dashboard.desktop");
}
/** The command that runs this Orchid, as absolute paths: node and the checkout's dist/cli/main.js. */
export function orchidCommand(orchidRoot) {
    return [process.execPath, path.join(orchidRoot, "dist", "cli", "main.js")];
}
/** One argument of a desktop entry's Exec line, quoted as the freedesktop spec asks. */
function execArg(a) {
    return /^[\w./:@+=-]+$/.test(a) ? a : `"${a.replace(/(["`$\\])/g, "\\$1")}"`;
}
/** The desktop entry's text: "Orchid dashboard" in the app menu runs `orchid dashboard --open`. */
export function launcherEntry(command, icon) {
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
export function installLauncher(o) {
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
function writePublic(file, body) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
}
