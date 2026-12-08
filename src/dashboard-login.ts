import { ORCHID_HEADER_SVG } from "./dashboard-icon.js";
import { PALETTE_CSS } from "./dashboard-page.js";

/**
 * The sign-in page another device sees before the dashboard (docs/guide/dashboard.md#sharing-it-on-your-network).
 * It names no project and shows no status: until the access key matches, the visitor learns only
 * that an Orchid answers here. One field, one button, and a line under the field kept the same
 * height whether it holds a message or not, so a refusal moves nothing.
 */

/** What the line under the field says after a try. */
export type LoginNotice = "wrong" | "wait" | "ended" | "signed-out" | "bad-request";

export const LOGIN_TEXT = {
  title: "Sign in to Orchid",
  label: "Access key",
  help: "Make one on the computer Orchid runs on with <code>orchid dashboard key</code>.",
  button: "Sign in",
  wrong: "That key doesn't match. Check it and try again.",
  wait: (minutes: number) => `Too many wrong keys. Try again in ${minutes} min.`,
  ended: "Your session ended. Sign in again.",
  "signed-out": "Signed out.",
  "bad-request": "The sign-in didn't come from this page. Reload it and try again.",
} as const;

function noticeText(notice: LoginNotice | undefined, waitMinutes: number): string {
  if (!notice) return "";
  if (notice === "wait") return LOGIN_TEXT.wait(waitMinutes);
  return LOGIN_TEXT[notice];
}

export function renderLoginPage(o: { notice?: LoginNotice; waitMinutes?: number } = {}): string {
  const text = noticeText(o.notice, o.waitMinutes ?? 0);
  const error = o.notice === "wrong" || o.notice === "wait" || o.notice === "bad-request";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Orchid</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${PALETTE_CSS}
*{box-sizing:border-box}html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:400px;margin:0 auto;padding:18vh 24px 32px}
h1{display:flex;align-items:center;gap:12px;font-size:22px;font-weight:650;margin:0 0 28px;letter-spacing:-.01em}
.logo .knockout{stroke:var(--bg)}
label{display:block;font-weight:600;margin-bottom:6px}
input{display:block;width:100%;height:44px;padding:0 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:16px ui-monospace,"SF Mono",Menlo,Consolas,monospace;letter-spacing:.02em}
input:focus-visible{outline:2px solid var(--focus);outline-offset:1px;border-color:var(--focus)}
input[aria-invalid=true]{border-color:var(--crit)}
.help{margin:8px 0 0;color:var(--mut);font-size:13px}
code{font:12.5px ui-monospace,"SF Mono",Menlo,Consolas,monospace;background:var(--surf);padding:1px 5px;border-radius:4px}
.note{min-height:3em;margin:10px 0 6px;font-size:13.5px;color:var(--mut)}
.note.err{color:var(--crit)}
button{height:44px;min-width:120px;padding:0 20px;border:0;border-radius:8px;background:var(--acc);color:var(--accInk);font:600 15px system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer}
button:hover{filter:brightness(1.08)}
button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
</style></head>
<body><main><h1>${ORCHID_HEADER_SVG}<span>${LOGIN_TEXT.title}</span></h1>
<form method="post" action="/login"><label for="key">${LOGIN_TEXT.label}</label>
<input id="key" name="key" type="password" autocomplete="current-password" autocapitalize="none" spellcheck="false" required autofocus aria-describedby="help note"${error ? ' aria-invalid="true"' : ""}>
<p class="help" id="help">${LOGIN_TEXT.help}</p>
<p class="note${error ? " err" : ""}" id="note" role="status">${text}</p>
<button type="submit">${LOGIN_TEXT.button}</button></form></main></body></html>`;
}
