/**
 * URLs to a local path for git tests, the same on every OS (#317, class 4). Never build one by
 * pasting a path after `scheme://host`: on Windows that makes `ssh://127.0.0.1C:\Users\...`, which
 * is no URL at all. A path here is in URL form, with `/` and a leading `/` before a drive
 * (`/C:/Users/x`); nothing is percent-encoded, as git takes a path in a URL as written.
 * test/git/local-url.test.ts keeps the git tests on these.
 */
export function urlPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const slashed = platform === "win32" ? p.replaceAll("\\", "/") : p;
  return slashed.startsWith("/") ? slashed : `/${slashed}`;
}

/** `file:///...` for a local path. */
export const fileUrl = (p: string, platform: NodeJS.Platform = process.platform) => `file://${urlPath(p, platform)}`;

/** `<scheme>://<host>/...` for a local path on `host` (a loopback host in the tests). */
export const hostUrl = (scheme: string, host: string, p: string, platform: NodeJS.Platform = process.platform) => `${scheme}://${host}${urlPath(p, platform)}`;

/** ssh's scp-like `<host>:/...` for a local path. */
export const scpUrl = (host: string, p: string, platform: NodeJS.Platform = process.platform) => `${host}:${urlPath(p, platform)}`;

