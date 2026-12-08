/**
 * The one reader for the Bash commands agents run, shared by everything that judges them: the
 * permission policy (supervisor/permissions.ts), the main-landing guard (streams/landing.ts) and
 * the delete guard (archive). Two hand-written readers before it disagreed with bash and with
 * each other, and both failed open on input they misread (ADR: one shell reader).
 *
 * It reads words with bash's quoting, `&&`, `||`, `;`, newlines and `&` between pipelines, `|`
 * within them, `( )` subshells and `{ }` groups, redirects and heredocs, comments, and the
 * expansions: `$VAR`, `${...}`, `$(...)` and backticks (parsed, so callers can look inside),
 * `$((...))`, `$[...]`, `$'...'`, and brace expansion. A word that holds an expansion is marked, because
 * its value is known only when it runs; callers treat it as unknown. Input it cannot read (an
 * unclosed quote, `case ... esac`) is an error, and callers refuse on an error.
 */
class ShellError extends Error {
}
const BREAK = " \t\n;&|()<>";
const isBreak = (c) => c === undefined || BREAK.includes(c);
const newWord = () => ({ text: "", quoted: false, expands: false, braces: false, substitutions: [] });
class Parser {
    s;
    info;
    pos = 0;
    pending = [];
    constructor(s, info) {
        this.s = s;
        this.info = info;
    }
    peek(n = 0) {
        return this.s[this.pos + n];
    }
    fail(msg) {
        throw new ShellError(msg);
    }
    /** Spaces, tabs, comments; not newlines, which separate commands. */
    skipSpace() {
        for (;;) {
            const c = this.peek();
            if (c === " " || c === "\t")
                this.pos++;
            else if (c === "\\" && this.peek(1) === "\n")
                this.pos += 2;
            else if (c === "#")
                while (this.pos < this.s.length && this.peek() !== "\n")
                    this.pos++;
            else
                return;
        }
    }
    /** `}` as a word of its own, which closes a `{ ...; }` group at the start of a command. */
    atClosingBrace() {
        return this.peek() === "}" && isBreak(this.peek(1));
    }
    done() {
        return this.pos >= this.s.length;
    }
    checkFinished() {
        if (this.pending.length)
            this.fail(`a heredoc (<<${this.pending[0].delim}) with no body`);
    }
    parseList(end) {
        const pipelines = [];
        let needCommand = false;
        for (;;) {
            this.skipSpace();
            const c = this.peek();
            if (c === undefined) {
                if (end)
                    this.fail(`no closing ${end}`);
                break;
            }
            if (c === "\n") {
                this.newline();
                continue;
            }
            if ((end === ")" && c === ")") || (end === "}" && this.atClosingBrace()))
                break;
            if (c === ";" || c === "&" || c === "|" || c === ")")
                this.fail(`${c} with no command before it`);
            const pipeline = this.parsePipeline();
            pipelines.push(pipeline);
            needCommand = false;
            this.skipSpace();
            const op = this.s.slice(this.pos, this.pos + 2);
            if (op === "&&" || op === "||") {
                this.pos += 2;
                needCommand = true;
                while (this.skipSpace(), this.peek() === "\n")
                    this.newline();
                if (this.done() || this.peek() === ")" || this.atClosingBrace())
                    this.fail(`${op} with no command after it`);
            }
            else if (op === ";;")
                this.fail(";; (case is not supported)");
            else if (this.peek() === ";")
                this.pos++;
            else if (this.peek() === "&") {
                this.pos++;
                pipeline.background = true;
                this.info.background = true;
            }
            else if (this.peek() === "\n")
                this.newline();
            else if (!this.done() && this.peek() !== ")" && !this.atClosingBrace())
                this.fail(`unexpected ${this.peek()}`);
        }
        if (needCommand)
            this.fail("a command is missing after && or ||");
        return { pipelines };
    }
    /** A newline ends a command; heredoc bodies start on the next line. */
    newline() {
        this.pos++;
        for (const h of this.pending.splice(0)) {
            let body = "";
            let closed = false;
            while (this.pos < this.s.length) {
                const nl = this.s.indexOf("\n", this.pos);
                const line = this.s.slice(this.pos, nl < 0 ? undefined : nl);
                this.pos = nl < 0 ? this.s.length : nl + 1;
                if ((h.dash ? line.replace(/^\t+/, "") : line) === h.delim) {
                    closed = true;
                    break;
                }
                body += `${line}\n`;
            }
            if (!closed)
                this.fail(`a heredoc with no closing ${h.delim}`);
            // An unquoted delimiter means the body expands like double-quoted text, substitutions included.
            if (!h.quoted) {
                const p = new Parser(body, this.info);
                const w = newWord();
                p.readDouble(w, true);
                h.target.substitutions.push(...w.substitutions);
                h.target.expands ||= w.expands;
            }
        }
    }
    parsePipeline() {
        const items = [];
        for (;;) {
            items.push(this.parseItem());
            this.skipSpace();
            if (this.peek() !== "|" || this.peek(1) === "|")
                break;
            if (this.peek(1) === "&") {
                // `a |& b` is `a 2>&1 | b`.
                items.at(-1).redirects.push({ op: ">&", fd: "2", target: { ...newWord(), text: "1" } });
                this.pos += 2;
            }
            else
                this.pos++;
            while (this.skipSpace(), this.peek() === "\n")
                this.newline();
            if (this.done())
                this.fail("a pipe with no command after it");
        }
        return { items, background: false };
    }
    parseItem() {
        this.skipSpace();
        if (this.peek() === "(") {
            this.info.subshells.push("(");
            const start = this.pos++;
            const body = this.parseList(")");
            const arith = this.s[start + 1] === "(" && this.s[this.pos - 1] === ")" ? this.s.slice(start + 2, this.pos - 1) : undefined;
            this.pos++;
            return arith === undefined ? { kind: "subshell", body, redirects: this.trailingRedirects() } : { kind: "subshell", body, redirects: this.trailingRedirects(), arith };
        }
        if (this.peek() === "{" && isBreak(this.peek(1))) {
            this.info.groups = true;
            this.pos++;
            const body = this.parseList("}");
            this.pos++;
            return { kind: "brace", body, redirects: this.trailingRedirects() };
        }
        return this.parseCommand();
    }
    trailingRedirects() {
        const out = [];
        for (;;) {
            this.skipSpace();
            const r = this.tryRedirect();
            if (!r)
                return out;
            out.push(r);
        }
    }
    parseCommand() {
        const words = [];
        const redirects = [];
        for (;;) {
            this.skipSpace();
            const c = this.peek();
            if (c === undefined || c === "\n" || c === ";" || c === "|" || c === ")" || (c === "&" && this.peek(1) !== ">"))
                break;
            if (c === "(")
                this.fail("( inside a command");
            const r = this.tryRedirect();
            if (r) {
                redirects.push(r);
                continue;
            }
            if ((c === "<" || c === ">") && this.peek(1) === "(") {
                this.info.subshells.push(`${c}(`);
                const start = this.pos;
                this.pos += 2;
                const body = this.parseList(")");
                this.pos++;
                words.push({ ...newWord(), text: this.s.slice(start, this.pos), expands: true, substitutions: [body] });
                continue;
            }
            words.push(this.readWord());
        }
        if (!words.length && !redirects.length)
            this.fail("an empty command");
        return { kind: "command", words, redirects };
    }
    tryRedirect() {
        const m = /^(\d*)(&>>|&>|<<<|<<-|<<|<&|>&|>>|>\||<>|<(?!\()|>(?!\())/.exec(this.s.slice(this.pos));
        if (!m)
            return undefined;
        const [all, fd, op] = m;
        if (op === "<>")
            this.fail("<>");
        this.pos += all.length;
        this.skipSpace();
        if (isBreak(this.peek()))
            this.fail(`${op} with nothing after it`);
        const target = this.readWord();
        let kind = op;
        if (kind === "<<" || kind === "<<-") {
            if (target.expands)
                this.fail("a heredoc delimiter that expands");
            this.pending.push({ delim: target.text, quoted: target.quoted, dash: kind === "<<-", target });
        }
        // `>&file` is bash for `&>file`; `2>&1` and `>&-` duplicate or close a descriptor.
        if ((kind === ">&" || kind === "<&") && !/^(\d+|-)$/.test(target.text))
            kind = "&>";
        return { op: kind, ...(fd ? { fd } : {}), target };
    }
    readWord() {
        const w = newWord();
        while (!this.done()) {
            const c = this.peek();
            if (isBreak(c))
                break;
            if (c === "\\") {
                const next = this.peek(1);
                if (next === undefined)
                    this.fail("a trailing backslash");
                if (next !== "\n")
                    w.text += next;
                this.pos += 2;
            }
            else if (c === "'") {
                const end = this.s.indexOf("'", this.pos + 1);
                if (end < 0)
                    this.fail("an unclosed single quote");
                w.text += this.s.slice(this.pos + 1, end);
                w.quoted = true;
                this.pos = end + 1;
            }
            else if (c === '"') {
                w.quoted = true;
                this.pos++;
                this.readDouble(w, false);
            }
            else if (c === "`")
                this.readBacktick(w);
            else if (c === "$")
                this.readDollar(w);
            else {
                if (c === "{" && /^\{[^\s{}]*(,|\.\.)[^\s{}]*\}/.test(this.s.slice(this.pos)))
                    w.braces = true;
                w.text += c;
                this.pos++;
            }
        }
        return w;
    }
    /** Double-quoted text up to the closing quote; with `toEnd`, a heredoc body to its end. */
    readDouble(w, toEnd) {
        for (;;) {
            const c = this.peek();
            if (c === undefined) {
                if (toEnd)
                    return;
                this.fail("an unclosed double quote");
            }
            if (c === '"' && !toEnd) {
                this.pos++;
                return;
            }
            if (c === "\\" && /["\\$`\n]/.test(this.peek(1) ?? "")) {
                if (this.peek(1) !== "\n")
                    w.text += this.peek(1);
                this.pos += 2;
            }
            else if (c === "`")
                this.readBacktick(w);
            else if (c === "$")
                this.readDollar(w);
            else {
                w.text += c;
                this.pos++;
            }
        }
    }
    expansion(w, start, detail) {
        w.text += this.s.slice(start, this.pos);
        w.expands = true;
        this.info.expansions.push(detail ?? this.s.slice(start, Math.min(this.pos, start + 16)));
    }
    readBacktick(w) {
        const start = this.pos;
        let j = this.pos + 1;
        while (j < this.s.length && this.s[j] !== "`")
            j += this.s[j] === "\\" ? 2 : 1;
        if (j >= this.s.length)
            this.fail("an unclosed backtick");
        const inner = new Parser(this.s.slice(this.pos + 1, j).replace(/\\([`$\\])/g, "$1"), this.info);
        try {
            w.substitutions.push(inner.parseList());
            inner.checkFinished();
        }
        catch (err) {
            // Backticks are often prose that meant to be quoted (`name(args)`): the word is unknown, the rest still reads.
            if (!(err instanceof ShellError))
                throw err;
            w.opaque = true;
        }
        this.pos = j + 1;
        this.expansion(w, start, "a backtick");
    }
    readDollar(w) {
        const start = this.pos;
        const n = this.peek(1);
        if (n === "(" && this.peek(2) === "(") {
            // Arithmetic: its << and >> are shifts, not heredocs or redirects.
            let depth = 0;
            let j = this.pos + 1;
            for (; j < this.s.length; j++) {
                if (this.s[j] === "(")
                    depth++;
                else if (this.s[j] === ")" && --depth === 0)
                    break;
            }
            if (j >= this.s.length)
                this.fail("an unclosed $((");
            this.pos = j + 1;
            this.expansion(w, start);
        }
        else if (n === "(") {
            this.pos += 2;
            w.substitutions.push(this.parseList(")"));
            this.pos++;
            this.expansion(w, start);
        }
        else if (n === "{") {
            const end = this.s.indexOf("}", this.pos + 2);
            if (end < 0)
                this.fail("an unclosed ${");
            this.pos = end + 1;
            this.expansion(w, start);
        }
        else if (n === "'") {
            let j = this.pos + 2;
            while (j < this.s.length && this.s[j] !== "'")
                j += this.s[j] === "\\" ? 2 : 1;
            if (j >= this.s.length)
                this.fail("an unclosed $'");
            this.pos = j + 1;
            this.expansion(w, start);
        }
        else if (n !== undefined && /[A-Za-z_]/.test(n)) {
            this.pos += 2;
            while (/[A-Za-z0-9_]/.test(this.peek() ?? ""))
                this.pos++;
            this.expansion(w, start);
        }
        else if (n !== undefined && /[0-9@*#?$!-]/.test(n)) {
            this.pos += 2;
            this.expansion(w, start);
        }
        else if (n === "[") {
            // `$[...]`: bash's old arithmetic, which may assign as $((...)) does.
            const end = this.s.indexOf("]", this.pos + 2);
            if (end < 0)
                this.fail("an unclosed $[");
            this.pos = end + 1;
            this.expansion(w, start);
        }
        else {
            // A lone $ (before a space, a quote or the end) is a literal dollar.
            w.text += "$";
            this.pos++;
        }
    }
}
/** The command as a list of pipelines, or why it cannot be read. */
export function parseShell(command) {
    const info = { expansions: [], subshells: [], groups: false, background: false };
    const p = new Parser(command, info);
    try {
        const list = p.parseList();
        p.checkFinished();
        if (!list.pipelines.length)
            return { ok: false, error: "no command" };
        return { ok: true, script: { list, ...info } };
    }
    catch (err) {
        if (err instanceof ShellError)
            return { ok: false, error: err.message };
        throw err;
    }
}
