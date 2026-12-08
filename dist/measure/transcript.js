import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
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
/** Claude Code's own command output and caveats are written as user lines; nobody typed them. */
const GENERATED = /^\s*<(local-command-stdout|local-command-stderr|local-command-caveat)>/;
function typedByUser(line) {
    if (line.isMeta === true || line.isCompactSummary === true || line.toolUseResult !== undefined)
        return false;
    const content = isObj(line.message) ? line.message.content : undefined;
    if (typeof content === "string")
        return !GENERATED.test(content);
    if (Array.isArray(content))
        return content.length > 0 && !content.some((b) => isObj(b) && b.type === "tool_result");
    return false;
}
/** A file in a session's `subagents/` folder is subagent work even where its lines do not say so. */
function isSubagentFile(file) {
    return path.dirname(file).split(/[\\/]/).includes("subagents");
}
export function summarizeTranscripts(files) {
    const s = { files: 0, missing: 0, lines: 0, badLines: 0, userTurns: 0, compactions: 0, byModel: {}, main: zero(), subagent: zero() };
    // One assistant message is written as one line per content block, each repeating its usage:
    // keep the last line's usage for each message id, so a message is counted once.
    const messages = new Map();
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
        for (const raw of text.split("\n")) {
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
            else if (line.type === "user" && !sub && typedByUser(line))
                s.userTurns++;
            else if (line.type === "assistant" && isObj(line.message)) {
                const usage = usageOf(line.message);
                if (!usage)
                    continue;
                const model = typeof line.message.model === "string" ? line.message.model : "unknown";
                const id = typeof line.message.id === "string" ? `${file}\0${line.message.id}` : `\0anon${anonymous++}`;
                messages.set(id, { model, sub, usage });
            }
        }
    }
    for (const m of messages.values()) {
        add((s.byModel[m.model] ??= zero()), m.usage);
        add(m.sub ? s.subagent : s.main, m.usage);
    }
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
