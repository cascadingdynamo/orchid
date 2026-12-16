import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { approvalQuestionText, requestApproval, type ApprovalAsk } from "../../src/authority/approval.js";
import { REDACTED, redactSecrets, secretIn } from "../../src/ledger/redact.js";
import { testProject, tempRepo } from "../helpers.js";

// Fake values only, built so no scanner takes them for real keys.
const GHP = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const PAT = "github_pat_" + "11ABCDEFG0123456789_abcdefghij";
const SK = "sk-" + "proj-abcdefghijklmnop1234";
const XOX = "xoxb-" + "1234567890-abcdefghij";
const AKIA = "AKIA" + "IOSFODNN7EXAMPLE";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";

describe("redactSecrets: each secret form goes, its lookalike stays (#508)", () => {
  const secret: [string, string, string][] = [
    ["Authorization: Bearer header", `curl -H 'Authorization: Bearer ${JWT}' https://api.example.com`, `curl -H 'Authorization: Bearer ${REDACTED}' https://api.example.com`],
    ["Authorization: Basic header", `curl -H "Authorization: Basic dXNlcjpwYXNz" x`, `curl -H "Authorization: Basic ${REDACTED}" x`],
    ["Authorization: token header", `curl -H "Authorization: token ${GHP}" x`, `curl -H "Authorization: token ${REDACTED}" x`],
    ["an API key header", `curl -H 'X-Api-Key: abc123def456' x`, `curl -H 'X-Api-Key: ${REDACTED}' x`],
    ["a bare Bearer value", `http GET x "Bearer ${JWT}"`, `http GET x "Bearer ${REDACTED}"`],
    ["token= in a query string", "curl 'https://x.test/a?access_token=abc123&page=2'", `curl 'https://x.test/a?access_token=${REDACTED}&page=2'`],
    ["password= in a flag", "mysql --password=hunter2 db", `mysql --password=${REDACTED} db`],
    ["a flag taking the secret as its next word", "gh auth login --token abc123def", `gh auth login --token ${REDACTED}`],
    ["an env assignment", "API_KEY=abc123 SECRET='s3 cr3t' npm publish", `API_KEY=${REDACTED} SECRET='${REDACTED}' npm publish`],
    ["a JSON field (a non-Bash tool's input)", `{"url":"https://x","password":"hunter2"}`, `{"url":"https://x","password":"${REDACTED}"}`],
    ["a URL with credentials", "git clone https://bob:hunter2@git.example.com/r.git", `git clone https://bob:${REDACTED}@git.example.com/r.git`],
    ["a GitHub token (ghp_)", `git push https://${GHP}@github.com/o/r`, `git push https://${REDACTED}@github.com/o/r`],
    ["a GitHub token (github_pat_)", `echo ${PAT}`, `echo ${REDACTED}`],
    ["an API key (sk-)", `OPENAI_KEY=${SK} node x.js`, `OPENAI_KEY=${REDACTED} node x.js`],
    ["a Slack token (xox)", `slack-cli ${XOX}`, `slack-cli ${REDACTED}`],
    ["an AWS access key", `aws configure set aws_access_key_id ${AKIA}`, `aws configure set aws_access_key_id ${REDACTED}`],
    ["a key cut short by an 80-character quote", `echo ghp_A1b2C3d4...`, `echo ${REDACTED}...`],
    ["a private key", "printf '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----' > k", `printf '${REDACTED}' > k`],
  ];
  for (const [form, text, shown] of secret) it(`redacts ${form}`, () => expect(redactSecrets(text)).toBe(shown));

  const lookalikes: [string, string][] = [
    ["a --token-file path", "gh auth login --token-file ~/.config/gh/token.txt"],
    ["the word token in prose", "the token is read from the keychain, never typed"],
    ["Bearer in prose", "Bearer tokens expire after an hour"],
    ["a variable reference, not its value", 'curl -H "Authorization: Bearer $TOKEN" x && gh auth login --token "$GH_TOKEN"'],
    ["an env reference by name", "GITHUB_TOKEN=$GITHUB_TOKEN npm publish"],
    ["PWD and an --author", 'cd "$PWD" && PWD=/tmp git commit --author "A <a@b.c>" -m x'],
    ["an ssh remote", "git clone git@github.com:o/r.git && git clone ssh://git@host/r"],
    ["a URL with a user but no password", "curl https://bob@example.com/a"],
    ["ordinary words with key-ish parts", "npm install scikit-learn desk-top task-list skeleton"],
    ["a short gh_ word", "run ghp_ and gho_x"],
    ["a colon after a secret word in prose", "Orchid refused the token: the sandbox hides credentials: ~/.aws"],
  ];
  for (const [what, text] of lookalikes) it(`keeps ${what}`, () => expect(redactSecrets(text)).toBe(text));

  it("scans long dotted names and URL schemes without restarting at every separator", () => {
    const start = performance.now();
    for (const pair of ["a.", "a-", "a+"]) {
      const line = pair.repeat(100_000);
      expect(redactSecrets(line)).toBe(line);
    }
    expect(performance.now() - start).toBeLessThan(1000);
    expect(redactSecrets("config.token=abc")).toBe("config.token=[redacted]");
  });

  it("is idempotent, and the share check's detector still knows the prefixes", () => {
    for (const [, text] of secret) expect(redactSecrets(redactSecrets(text))).toBe(redactSecrets(text));
    expect(secretIn(`token=${GHP}`)).toContain("GitHub");
    expect(secretIn("the token is short")).toBeUndefined();
  });
});

describe("an approval quotes the command without its secret; the agent's own line is unchanged", () => {
  const ask = (command: string): ApprovalAsk => ({ kind: "destructive", command, cwd: "/w", agent: "w1", risk: "deletes files", what: "deletes the build folder", recommend: "Deny", why: "x" });

  it("redacts URL passwords before either approval preview can cut off the @", () => {
    const p = testProject(tempRepo());
    for (const limit of [80, 1500]) {
      const prefix = "git push https://";
      const line = prefix + "a".repeat(limit - prefix.length - 9) + ":sensitivevalue@host/repo";
      const { question } = requestApproval(p.ledger, ask(line));
      expect(JSON.stringify(p.ledger.getQuestion(question.id))).not.toContain("sensitiv");
    }
    p.close();
  });

  it("the question and the approval.asked event hold [redacted]; a line without a secret is quoted whole", () => {
    const p = testProject(tempRepo());
    const withSecret = ask(`rm -rf build && curl -H 'Authorization: Bearer ${JWT}' https://x.test`);
    const plain = ask("rm -rf build");
    expect(approvalQuestionText(withSecret)).not.toContain(JWT);
    expect(approvalQuestionText(withSecret)).toContain(`Bearer ${REDACTED}`);
    expect(approvalQuestionText(plain)).toContain("rm -rf build");
    const a = requestApproval(p.ledger, withSecret);
    expect(a.status).toBe("pending");
    expect(JSON.stringify(p.ledger.getQuestion(a.question.id))).not.toContain(JWT);
    expect(JSON.stringify(p.ledger.eventsSince(0, "approval.asked"))).not.toContain(JWT);
    // The same exact line still finds its own question: matching uses the line, not the shown text.
    expect(requestApproval(p.ledger, withSecret).question.id).toBe(a.question.id);
    p.close();
  });
});

/**
 * Guard: every place that shows or stores an agent's command text passes it through redactSecrets.
 * The listed sites are checked by name; the scan finds any ledger event (or gate event) with a
 * `command:` or `input:` field that does not, so a new one can't skip the redactor.
 */
describe("guard: agent command text reaches the owner and the ledger only through redactSecrets", () => {
  const SRC = path.join(__dirname, "../../src");
  const read = (rel: string) => readFileSync(path.join(SRC, rel), "utf8");
  const SITES: [string, RegExp, string][] = [
    ["streams/heal.ts", /redactSecrets\(run\.command\)/, "repeated failure question"],
    ["github/record.ts", /redactSecrets\(evidence\.command\)/, "landing comment"],
    ["ledger/selfcheck.ts", /redactSecrets\(run\.command\)/, "sync proof"],
    ["ledger/evidence-command.ts", /redactSecrets\(r\.command\)/, "evidence gate"],
    ["cli/app.ts", /command: redactSecrets\(r\.command\)/, "task runs in text and JSON"],
    ["cli/app.ts", /command: redactSecrets\(j\.command\)/, "queue in text and JSON"],
    ["supervisor/supervisor.ts", /this\.emit\("alert", redactSecrets\(text\), \{ \.\.\.o, \.\.\.\(o\.brief \? \{ brief: redactSecrets\(o\.brief\) \}/, "every supervisor alert (Discord, the terminal, supervise.log)"],
    ["supervisor/supervisor.ts", /"permission\.denied", \{ tool, input: redactSecrets\(summarizeInput\(input\)\), agent: who, reason: redactSecrets\(d\.reason\)/, "permission.denied: the command and the reason that quotes it"],
    ["ledger/questions.ts", /\[QUOTED\]: redactSecrets\(command\)/, "a command quoted in a question (approvals, Discord, the dashboard, orchid status)"],
    ["hooks/handlers.ts", /rule: "shell_authority", command: redactSecrets\(summarizeInput\(input\)\), reason: redactSecrets\(problem\)/, "the hook's shell refusal"],
    ["hooks/handlers.ts", /message: `\\`\$\{redactSecrets\(command\)/, "the unwrapped-run warning"],
  ];
  for (const [file, re, what] of SITES) it(`${what} (${file})`, () => expect(read(file)).toMatch(re));

  it("every ledger event with a command or input field redacts it", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(SRC);
    const bad: string[] = [];
    let seen = 0;
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/(?:logEvent|this\.event)\(|satisfies GateEventPayload/g)) {
        // The event's payload: up to the call's closing parenthesis, or the object literal before `satisfies`.
        let text: string;
        if (m[0].endsWith("(")) {
          let depth = 1;
          let i = m.index + m[0].length;
          for (; i < src.length && depth; i++) depth += src[i] === "(" ? 1 : src[i] === ")" ? -1 : 0;
          text = src.slice(m.index, i);
        } else text = src.slice(src.lastIndexOf("{", src.lastIndexOf("= {", m.index) + 2), m.index);
        for (const field of text.matchAll(/\b(command|input):\s*([^,}]*)/g)) {
          seen++;
          if (!field[2]!.startsWith("redactSecrets(")) bad.push(`${path.relative(SRC, f)}: ${field[1]}: ${field[2]!.trim()}`);
        }
      }
    }
    expect(seen).toBeGreaterThanOrEqual(10);
    expect(bad).toEqual([]);
  });
});
