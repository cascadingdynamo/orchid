import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { LINE_BREAK } from "../text/lines.js";
const zero = () => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
function add(into, t) {
    into.input += t.input;
    into.output += t.output;
    into.cacheWrite += t.cacheWrite;
    into.cacheRead += t.cacheRead;
}
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
function usageOf(message) {
    const u = message.usage;
    if (!isObj(u))
        return undefined;
    return { input: num(u.input_tokens), output: num(u.output_tokens), cacheWrite: num(u.cache_creation_input_tokens), cacheRead: num(u.cache_read_input_tokens) };
}
/**
 * Claude Code writes its own lines as user lines: command output and caveats, slash-command
 * records, background-task notifications and the interruption marker. Nobody typed them.
 */
const GENERATED = /^\s*(<(local-command-stdout|local-command-stderr|local-command-caveat|command-name|command-message|command-args|task-notification)>|\[Request interrupted by user)/;
function typedByUser(line) {
    if (line.isMeta === true || line.isCompactSummary === true || line.toolUseResult !== undefined)
        return false;
    const content = isObj(line.message) ? line.message.content : undefined;
    if (typeof content === "string")
        return !GENERATED.test(content);
    if (!Array.isArray(content) || !content.length || content.some((b) => isObj(b) && b.type === "tool_result"))
        return false;
    const first = content.find((b) => isObj(b) && b.type === "text");
    return !(isObj(first) && typeof first.text === "string" && GENERATED.test(first.text));
}
/** A file in a session's `subagents/` folder is subagent work even where its lines do not say so. */
function isSubagentFile(file) {
    return path.dirname(file).split(/[\\/]/).includes("subagents");
}
export function summarizeTranscripts(files) {
    const s = { files: 0, missing: 0, lines: 0, badLines: 0, userTurns: 0, sessions: 0, interventions: 0, compactions: 0, byModel: {}, main: zero(), subagent: zero() };
    // One assistant message is written as one line per content block, each repeating its usage, and
    // a resumed session can repeat earlier lines in a new file: keep the last usage seen for each
    // message id and request id, whatever file it is in, so a message is counted once.
    const messages = new Map();
    const turns = new Map();
    let anonymous = 0;
    for (const file of files) {
        let text;
        try {
            text = readFileSync(file, "utf8");
        }
        catch {
            s.missing++;
            continue;
        }
        s.files++;
        const fileIsSub = isSubagentFile(file);
        for (const raw of text.split(LINE_BREAK)) {
            if (!raw.trim())
                continue;
            s.lines++;
            let line;
            try {
                line = JSON.parse(raw);
            }
            catch {
                s.badLines++;
                continue;
            }
            if (!isObj(line)) {
                s.badLines++;
                continue;
            }
            const ts = typeof line.timestamp === "string" && !Number.isNaN(Date.parse(line.timestamp)) ? line.timestamp : undefined;
            if (ts && (!s.firstTs || ts < s.firstTs))
                s.firstTs = ts;
            if (ts && (!s.lastTs || ts > s.lastTs))
                s.lastTs = ts;
            const sub = fileIsSub || line.isSidechain === true;
            if (line.type === "system" && line.subtype === "compact_boundary")
                s.compactions++;
            else if (line.type === "user" && !sub && typedByUser(line)) {
                s.userTurns++;
                const session = typeof line.sessionId === "string" ? line.sessionId : `\0file:${file}`;
                turns.set(session, (turns.get(session) ?? 0) + 1);
            }
            else if (line.type === "assistant" && isObj(line.message)) {
                const usage = usageOf(line.message);
                if (!usage)
                    continue;
                const model = typeof line.message.model === "string" ? line.message.model : "unknown";
                const request = typeof line.requestId === "string" ? line.requestId : "";
                const id = typeof line.message.id === "string" ? `${line.message.id}\0${request}` : `\0anon${anonymous++}`;
                messages.set(id, { model, sub, usage });
            }
        }
    }
    const byModel = new Map();
    for (const m of messages.values()) {
        if (!byModel.has(m.model))
            byModel.set(m.model, zero());
        add(byModel.get(m.model), m.usage);
        add(m.sub ? s.subagent : s.main, m.usage);
    }
    // A plain object with no prototype: a model named "__proto__" or "constructor" is just a key.
    s.byModel = Object.assign(Object.create(null), Object.fromEntries(byModel));
    s.sessions = turns.size;
    s.interventions = [...turns.values()].reduce((a, n) => a + n - 1, 0);
    return s;
}
/** The folder name Claude Code keeps a working folder's sessions under: every other character becomes "-". */
export function projectSlug(cwd) {
    return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}
const SESSION_ID = /^[A-Za-z0-9_-]+$/;
function jsonl(dir) {
    try {
        return readdirSync(dir)
            .filter((f) => f.endsWith(".jsonl"))
            .map((f) => path.join(dir, f));
    }
    catch {
        return [];
    }
}
/** A session's own file and its subagents' files, if the session is in `dir`. */
function sessionFiles(dir, id) {
    const own = path.join(dir, `${id}.jsonl`);
    return existsSync(own) ? [own, ...jsonl(path.join(dir, id, "subagents"))] : [];
}
/**
 * The transcripts of a run under `projectsDir` (Claude Code's `~/.claude/projects`; tests pass a
 * fixture folder): every session started in one of `cwds`, and the sessions named in `sessionIds`
 * wherever they ran (Orchid's agents work in their own worktrees). Each comes with its subagents.
 */
export function findTranscripts(projectsDir, options) {
    const out = new Set();
    for (const cwd of options.cwds ?? []) {
        const dir = path.join(projectsDir, projectSlug(cwd));
        for (const f of jsonl(dir))
            for (const g of sessionFiles(dir, path.basename(f, ".jsonl")))
                out.add(g);
    }
    const ids = (options.sessionIds ?? []).filter((id) => SESSION_ID.test(id));
    if (ids.length) {
        let dirs = [];
        try {
            dirs = readdirSync(projectsDir)
                .map((d) => path.join(projectsDir, d))
                .filter((d) => statSync(d).isDirectory());
        }
        catch {
            dirs = [];
        }
        for (const dir of dirs)
            for (const id of ids)
                for (const f of sessionFiles(dir, id))
                    out.add(f);
    }
    return [...out].sort();
}
/**
 * Whether any of `files` mentions one of `needles` (the hidden tests' folder or file names): a
 * sign the agent reached the hidden tests. Only the answer comes out, never the line.
 */
export function transcriptsMention(files, needles) {
    const wanted = needles.filter(Boolean);
    for (const file of files) {
        let text;
        try {
            text = readFileSync(file, "utf8");
        }
        catch {
            continue;
        }
        if (wanted.some((n) => text.includes(n)))
            return true;
    }
    return false;
}
