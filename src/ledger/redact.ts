/**
 * Secrets in text Orchid shows or stores (#508). An agent's command line can carry a token (a
 * `curl -H 'Authorization: Bearer …'`, a `GITHUB_TOKEN=… npm publish`, a URL with a password), and
 * Orchid quotes those lines to the owner (alerts in Discord and the terminal, supervise.log, questions,
 * the dashboard) and keeps them in the ledger's events. Every such place passes the text through
 * redactSecrets; test/ledger/redact.test.ts lists them. secretIn, the share check's detector
 * (src/ledger/artifacts.ts), uses the same key prefixes, at the lengths a whole key has.
 */

/** Known key prefixes, at the length a whole key has: the share check refuses a file that holds one. */
export const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, "a private key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "a GitHub token (gh*_)"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub token (github_pat_)"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "an API key (sk-)"],
  [/\b[sr]k_live_[A-Za-z0-9]{20,}/, "an API key (sk_live_)"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token (xox)"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, "a GitLab token (glpat-)"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
];

/** What secret the text holds, if any. */
export function secretIn(text: string): string | undefined {
  return SECRETS.find(([re]) => re.test(text))?.[1];
}

/** What stands in for a secret's value. */
export const REDACTED = "[redacted]";

// The same prefixes with shorter tails: shown text is often cut (a line's first 80 characters), and a cut key is still a secret.
const PREFIXED = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)|\b(?:gh[pousr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,}|sk-[A-Za-z0-9_-]{16,}|[sr]k_live_[A-Za-z0-9]{6,}|xox[abposr]-[A-Za-z0-9-]{6,}|glpat-[A-Za-z0-9_-]{6,}|AKIA[0-9A-Z]{8,})/g;
// A header that carries a credential: its scheme (Bearer, Basic...) stays, the value goes.
const HEADER = /\b((?:Proxy-)?Authorization|X-(?:Api|Auth)-(?:Key|Token)|Private-Token|Cookie)(\s*:\s*)(?:(Bearer|Basic|Token|Bot|Digest|Negotiate)\s+)?([^\s'"]+)/gi;
// A bearer token on its own (`-H "Bearer …"`): a value of 8 or more characters with a non-letter in it, so prose ("Bearer tokens") stays.
const BEARER = /\b(Bearer\s+)(?=[^\s'"]*[^A-Za-z\s'"])([^\s'"]{8,})/g;
// A name that ends in a secret word, then = (env, query string, flag) or, quoted, : (JSON); a colon in prose stays. `--token-file` and `PWD` are not secrets.
const NAME = String.raw`[A-Za-z0-9_.-]*?(?:token|passwd|password|passphrase|secret|api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|credentials?|auth)`;
const ASSIGNED = new RegExp(String.raw`(?<![A-Za-z0-9_.-])("${NAME}"\s*:\s*|${NAME}\s*=\s*)(?![$\s]|\[redacted\])("[^"]*"|'[^']*'|[^\s&'";,}]+)`, "gi");
// A flag that takes the secret as its next word: `--password hunter2`, `--token "$T"` keeps the variable.
const FLAG = new RegExp(String.raw`(?<![A-Za-z0-9_.-])(--${NAME}\s+)(?![$\-]|\[redacted\])("[^"$]*"|'[^']*'|[^\s'"$]+)`, "gi");
// A URL with a password: user:pass@host keeps the user.
const URL_CREDENTIALS = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/@:'"]*:)(?!\[redacted\]@)[^\s/@'"]+@/gi;

// Already redacted, or a variable's name ($TOKEN) rather than its value.
const kept = (value: string) => value.startsWith(REDACTED) || value.startsWith("$") || value.startsWith('"$');

/** The text with every secret's value replaced; `hide` gives what stands in for each value. */
function redact(text: string, hide: (value: string) => string): string {
  const quoted = (_m: string, head: string, value: string) => `${head}${/^["']/.test(value) ? `${value[0]}${hide(value.slice(1, -1))}${value[0]}` : hide(value)}`;
  return text
    .replace(PREFIXED, hide)
    .replace(HEADER, (m, name: string, sep: string, scheme: string | undefined, value: string) => (kept(value) ? m : `${name}${sep}${scheme ? `${scheme} ` : ""}${hide(value)}`))
    .replace(BEARER, (m, head: string, value: string) => (kept(value) ? m : `${head}${hide(value)}`))
    .replace(URL_CREDENTIALS, (m, head: string) => `${head}${hide(m.slice(head.length, -1))}@`)
    .replace(ASSIGNED, quoted)
    .replace(FLAG, quoted);
}

/** The text with every secret's value replaced by [redacted]: for any agent text Orchid shows the owner or stores. */
export function redactSecrets(text: string): string {
  return redact(text, () => REDACTED);
}

/** Every value redactSecrets hides in the text. */
export function hiddenValues(text: string): string[] {
  const values: string[] = [];
  redact(text, (value) => (values.push(value), REDACTED));
  return values;
}

/** Whether redactSecrets hides more than one plain word anywhere: what it hides could then be a command, which the owner would allow unread (#707). */
export const hidesMore = (text: string): boolean => hiddenValues(text).some((value) => /[\s;&|<>()`]/.test(value));

/** Cut only after redacting (a password's trailing @ can be beyond the preview), and a cut is always marked with … (#707). */
export function commandPreview(command: string, limit: number): string {
  const shown = redactSecrets(command);
  return shown.length > limit ? `${shown.slice(0, limit)}…` : shown;
}
