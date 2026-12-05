/** Remote URLs and the forge a host runs. No imports, so both setup and forge code can use it. */
/** The host and owner/name of a remote URL (https or ssh). */
export function parseRemote(url) {
    const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/.exec(url.trim());
    return m ? { host: m[1], repo: m[2], url: url.trim() } : undefined;
}
/** The kind of forge a hostname is, when it can be told from the name. */
export function kindOfHost(host) {
    const h = host.toLowerCase();
    if (h === "github.com" || h.endsWith(".ghe.com") || /(^|\.)github\./.test(h))
        return "github";
    if (h === "gitlab.com" || /(^|\.)gitlab\./.test(h))
        return "gitlab";
    if (["codeberg.org", "gitea.com"].includes(h) || /(^|\.)(gitea|forgejo)\./.test(h))
        return "gitea";
    return undefined;
}
