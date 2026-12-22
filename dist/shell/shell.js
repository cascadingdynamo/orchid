/**
 * The one reader for the Bash commands agents run, shared by everything that judges them: the
 * permission policy (supervisor/permissions.ts), the main-landing guard (streams/landing.ts) and
 * the delete guard (archive). Two hand-written readers before it disagreed with bash and with
 * each other, and both failed open on input they misread (ADR: one shell reader).
 *
 * It reads words with bash's quoting, `&&`, `||`, `;`, newlines and `&` between pipelines, `|`
 * within them, `( )` subshells and `{ }` groups, redirects and heredocs, comments, and the
 * expansions: `$VAR`, `${...}`, `$(...)` and backticks (parsed, so callers can look inside),
 * `$((...))`, `$[...]`, `$'...'`, brace expansion, globs and `~`, and `case ... esac`. A word that holds an
 * expansion is marked, because its value is known only when it runs; callers treat it as unknown.
 * Input it cannot read (an unclosed quote, a function definition) is an error, and callers refuse on
 * an error.
 */
import { globEscape, LIT } from "./glob.js";
/** An expansion that may name `@` (`"$@"`, `"${a[@]}"`, `"${!a}"`): several words even in double quotes. */
export const MAY_NAME_AT = /\$(?:[@]|\{[^}]*@|\{!)/;
class ShellError extends Error {
}
/** Whether a `~` after this much of a word is where bash expands it: after the first `=` of `NAME=`, or a `:` after it. */
export const afterAssignment = (before) => /^[A-Za-z_]\w*=(?:[^=]*:)?$/.test(before);
const BREAK = " \t\n;&|()<>";
const isBreak = (c) => c === undefined || BREAK.includes(c);
const newWord = () => ({ text: "", quoted: false, expands: false, braces: false, pattern: false, source: "", substitutions: [] });
/** Appends text bash takes literally (quoted or escaped) to a word: marked in its glob source. */
function literal(w, text) {
    // A quoted letter right after `$NAME` (`"$TMPDIR"'b'`) is no part of the name: marked, so a reader of the source (write-target.ts) ends the name there (#634).
    const ends = /[A-Za-z0-9_]/.test(text[0] ?? "") && /(?:^|[^\u0001])\$[A-Za-z_]\w*$/.test(w.source);
    w.text += text;
    w.source += (ends ? LIT : "") + globEscape(text);
}
/** Appends unquoted text to a word, which bash may expand: as it is in both, a literal U+0001 (the glob mark) marked as literal itself (#648 review). */
function bare(w, text) {
    w.text += text;
    w.source += text.replaceAll(LIT, LIT + LIT);
}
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
    /** `word` as a word of its own here (`esac`, `in`). */
    atWord(word) {
        return this.s.startsWith(word, this.pos) && isBreak(this.s[this.pos + word.length]);
    }
    /** Where a `case` arm ends: `;;`, `;&`, `;;&` or `esac`. */
    atArmEnd() {
        return /^;[;&]/.test(this.s.slice(this.pos, this.pos + 2)) || this.atWord("esac");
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
            if ((end === ")" && c === ")") || (end === "}" && this.atClosingBrace()) || (end === "esac" && this.atArmEnd()))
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
                pipeline.then = op;
                needCommand = true;
                while (this.skipSpace(), this.peek() === "\n")
                    this.newline();
                if (this.done() || this.peek() === ")" || this.atClosingBrace())
                    this.fail(`${op} with no command after it`);
            }
            else if (op === ";;" || op === ";&") {
                if (end !== "esac")
                    this.fail(`${op} outside a case`);
            }
            else if (this.peek() === ";")
                this.pos++;
            else if (this.peek() === "&") {
                this.pos++;
                pipeline.background = true;
                this.info.background = true;
            }
            else if (this.peek() === "\n")
                this.newline();
            else if (!this.done() && this.peek() !== ")" && !this.atClosingBrace() && !(end === "esac" && this.atArmEnd()))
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
                items.at(-1).redirects.push({ op: ">&", fd: "2", target: { ...newWord(), text: "1", source: "1" } });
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
        // `time` only measures the pipeline after it: `time ( ... )` reads as the subshell alone (#617).
        const timed = /^time(?:[ \t]+-p)?[ \t]+(?=\()/.exec(this.s.slice(this.pos));
        if (timed)
            this.pos += timed[0].length;
        // `case` at the start of a command, also after `then`, `do` and the like (which mean nothing to callers).
        const kase = /^(?:(?:then|else|elif|if|do|while|until|!)[ \t]+)*case(?=[ \t\n;&|()<>]|$)/.exec(this.s.slice(this.pos));
        if (kase) {
            this.pos += kase[0].length;
            return this.parseCase();
        }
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
    /** After `case`: the subject, `in`, then each arm's patterns and list, to `esac`. */
    parseCase() {
        this.skipSpace();
        const subject = this.readWord();
        const blank = () => {
            while (this.skipSpace(), this.peek() === "\n")
                this.newline();
        };
        blank();
        if (!this.atWord("in"))
            this.fail("case without in");
        this.pos += 2;
        const patterns = [];
        const arms = [];
        for (;;) {
            blank();
            if (this.done())
                this.fail("no closing esac");
            if (this.atWord("esac"))
                break;
            if (this.peek() === "(")
                this.pos++;
            for (;;) {
                this.skipSpace();
                if (isBreak(this.peek()))
                    this.fail("a case pattern is missing");
                patterns.push(this.readWord());
                this.skipSpace();
                const c = this.peek();
                this.pos++;
                if (c === ")")
                    break;
                if (c !== "|")
                    this.fail("a case pattern without )");
            }
            arms.push(this.parseList("esac"));
            const end = /^;;&|^;;|^;&/.exec(this.s.slice(this.pos));
            if (end)
                this.pos += end[0].length;
        }
        this.pos += 4;
        return { kind: "case", subject, patterns, arms, redirects: this.trailingRedirects() };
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
                words.push({ ...newWord(), text: this.s.slice(start, this.pos), source: this.s.slice(start, this.pos), expands: true, substitutions: [body] });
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
        const start = this.pos;
        // Where the first unquoted `[` is in the word's source: a glob if any `]` follows it in the word.
        let bracket = -1;
        let bareExpansion = false;
        let globbed = false;
        while (!this.done()) {
            const c = this.peek();
            if (isBreak(c))
                break;
            if (c === "\\") {
                const next = this.peek(1);
                if (next === undefined)
                    this.fail("a trailing backslash");
                if (next !== "\n")
                    literal(w, next);
                this.pos += 2;
            }
            else if (c === "'") {
                const end = this.s.indexOf("'", this.pos + 1);
                if (end < 0)
                    this.fail("an unclosed single quote");
                literal(w, this.s.slice(this.pos + 1, end));
                w.quoted = true;
                this.pos = end + 1;
            }
            else if (c === '"') {
                w.quoted = true;
                this.pos++;
                this.readDouble(w, false);
            }
            else if (c === "`")
                (bareExpansion = true), this.readBacktick(w);
            else if (c === "$")
                (bareExpansion = true), this.readDollar(w, false);
            else {
                if (c === "{" && /^\{[^\s{}]*(,|\.\.)[^\s{}]*\}/.test(this.s.slice(this.pos)))
                    w.braces = true;
                // A glob, and `~` where bash expands it: at the start, or after an unquoted `=` or `:`. An
                // unquoted `[` counts when any `]` follows it in the word, quoted or not, whatever lies
                // between (a quoted space or `;`, round 7); a lone `[` or `[[` is no glob.
                if (c === "*" || c === "?")
                    w.pattern = globbed = true;
                if (c === "[" && bracket < 0)
                    bracket = w.source.length;
                // Bash expands a leading `~` only when its whole prefix up to the first `/` is unquoted: `~""/x`,
                // `~"/x"`, `~\/x` and `~$U/x` keep it a letter (cut review 3, P1); bash drops `\⏎` first, so `~\⏎/x`
                // is home (cut review 4). After `=` or `:` only in a word shaped like an assignment (`a=~/x`, not `sub/a:~b`).
                // Braces expand first and each alternative's tilde on its own (`~{"q",+/hk}` holds `$PWD/hk`): such a prefix stays a pattern.
                const quotedPrefix = c === "~" && this.pos === start && ((p) => /['"\\$`]/.test(p) && !p.includes("{"))(/^[^\s;&|()<>/]*/.exec(this.s.slice(this.pos + 1).replace(/\\\n/g, ""))[0]);
                if (c === "~" && !quotedPrefix && (this.pos === start || afterAssignment(this.s.slice(start, this.pos))))
                    w.pattern = true;
                // LIT itself in the command is text, never a mark.
                if (c === LIT || quotedPrefix)
                    literal(w, c);
                else
                    bare(w, c);
                this.pos++;
            }
        }
        if (/^[A-Za-z_]\w*=/.test(this.s.slice(start, this.pos)))
            w.assignmentAt = start;
        if (bracket >= 0 && w.source.indexOf("]", bracket) >= 0)
            w.pattern = globbed = true;
        // A tilde makes one word too (`~/"$f"`): only a glob may make several.
        if (w.expands && !bareExpansion && !w.braces && !globbed && !MAY_NAME_AT.test(w.text))
            w.single = true;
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
                    literal(w, this.peek(1));
                this.pos += 2;
            }
            else if (c === "`")
                this.readBacktick(w);
            else if (c === "$")
                this.readDollar(w, true);
            else {
                literal(w, c);
                this.pos++;
            }
        }
    }
    expansion(w, start, detail) {
        bare(w, this.s.slice(start, this.pos));
        w.expands = true;
        this.info.expansions.push(detail ?? this.s.slice(start, this.pos));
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
    /**
     * A `$` and what it starts. `quoted`: inside double quotes (or a heredoc body), where `$'` and
     * `$"` are a literal dollar; outside them `$'...'` is an ANSI-C string and `$"..."` a locale
     * string, whose text comes from the message catalog when it runs (#226 round 8): both are
     * expansions. A `$` before a line continuation (`$\<newline>HOME`) is read by bash as the `$`
     * of what follows the break: counted as an expansion.
     */
    readDollar(w, quoted) {
        const start = this.pos;
        const n = this.peek(1);
        if (n === "\\" && this.peek(2) === "\n") {
            this.pos += 3;
            this.expansion(w, start, "a $ before a line continuation");
            return;
        }
        if (quoted && (n === "'" || n === '"')) {
            literal(w, "$");
            this.pos++;
            return;
        }
        if (n === '"') {
            // A locale string: read as a double-quoted string (its substitutions run), its text unknown.
            this.pos += 2;
            const inner = newWord();
            this.readDouble(inner, false);
            w.substitutions.push(...inner.substitutions);
            w.quoted = true;
            this.expansion(w, start, '$"..."');
            return;
        }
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
            // A lone $ (before a space, `/`, `.`, a closing quote or the end) is a literal dollar.
            literal(w, "$");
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
