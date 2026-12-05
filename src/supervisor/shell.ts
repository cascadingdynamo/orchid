/**
 * A strict reader for the Bash commands supervised agents run, for the permission policy.
 *
 * It understands only the shell that is safe to judge word by word: plain words, quotes,
 * `&&`, `||`, `;` and newlines between commands, `|` between the commands of a pipeline,
 * comments, redirects, and heredocs whose body cannot expand. Anything that could run a command
 * Orchid does not see (`$( )`, backticks, variables, `$'...'`, subshells, process substitution,
 * background jobs) or that it cannot read with certainty (an unclosed quote) makes the parse
 * fail, so the caller refuses: the reader fails closed (ADR: permission fit).
 *
 * The merge guard's lexer in streams/landing.ts answers a different question (does any git call
 * land on main?) and reads more of the shell on purpose; this one refuses what it does not know.
 */

export interface Redirect {
  /** `>`, `>>`, `>|` and `&>` write; `<` reads; `<<`, `<<-` and `<<<` feed text; `>&`/`<&` duplicate. */
  op: ">" | ">>" | ">|" | "&>" | "&>>" | "<" | "<<" | "<<-" | "<<<" | ">&" | "<&";
  /** The file, the heredoc delimiter, the here-string, or the descriptor (`1`, `2`, `-`). */
  target: string;
}

export interface SimpleCommand {
  words: string[];
  redirects: Redirect[];
}

/** Commands joined by `|`. */
export type Pipeline = SimpleCommand[];

export type ShellProblem =
  | "expansion" // $VAR, ${...}, $(...), backticks, $'...'
  | "subshell" // ( ... ), <( ... ), >( ... )
  | "background" // a lone &
  | "syntax"; // unclosed quote, empty command, a redirect with no target

export type Parsed = { ok: true; pipelines: Pipeline[] } | { ok: false; problem: ShellProblem; detail: string };

type Token = { t: "word"; text: string; quoted: boolean } | { t: "op"; op: string };

class Refusal {
  constructor(
    readonly problem: ShellProblem,
    readonly detail: string,
  ) {}
}

/** `$` followed by these starts an expansion; a `$` before anything else is a literal dollar. */
const EXPANDS = /[A-Za-z_{(0-9@*#?$!'"-]/;

function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  /** Heredocs whose bodies start after the next newline. */
  const pending: { delim: string; quoted: boolean; dash: boolean }[] = [];
  let wantDelim: { dash: boolean } | undefined;
  const endWord = () => {
    if (!inWord) return;
    tokens.push({ t: "word", text: word, quoted });
    if (wantDelim) {
      pending.push({ delim: word, quoted, dash: wantDelim.dash });
      wantDelim = undefined;
    }
    word = "";
    inWord = false;
    quoted = false;
  };
  const op = (o: string) => {
    endWord();
    tokens.push({ t: "op", op: o });
  };
  let i = 0;
  const dollar = (at: number) => {
    const next = command[at + 1];
    if (next !== undefined && EXPANDS.test(next)) throw new Refusal("expansion", command.slice(at, at + 12));
  };
  while (i < command.length) {
    const c = command[i]!;
    if (c === "\\") {
      const next = command[i + 1];
      if (next === undefined) throw new Refusal("syntax", "a trailing backslash");
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) throw new Refusal("syntax", "an unclosed single quote");
      word += command.slice(i + 1, end);
      inWord = quoted = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      inWord = quoted = true;
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j]!;
        if (d === "\\" && /["\\$`\n]/.test(command[j + 1] ?? "")) {
          j++;
          if (command[j] !== "\n") word += command[j];
        } else if (d === "`") throw new Refusal("expansion", "a backtick");
        else if (d === "$") {
          dollar(j);
          word += d;
        } else word += d;
      }
      if (j >= command.length) throw new Refusal("syntax", "an unclosed double quote");
      i = j + 1;
      continue;
    }
    if (c === "`") throw new Refusal("expansion", "a backtick");
    if (c === "$") {
      dollar(i);
      word += c;
      inWord = true;
      i++;
      continue;
    }
    if (c === "#" && !inWord) {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      op(";");
      i++;
      for (const h of pending.splice(0)) {
        let closed = false;
        while (i < command.length) {
          const nl = command.indexOf("\n", i);
          const line = command.slice(i, nl < 0 ? undefined : nl);
          i = nl < 0 ? command.length : nl + 1;
          if ((h.dash ? line.replace(/^\t+/, "") : line) === h.delim) {
            closed = true;
            break;
          }
          // An unquoted delimiter means the body expands like double-quoted text.
          if (!h.quoted && (/`/.test(line) || /\$[A-Za-z_{(0-9@*#?$!-]/.test(line))) throw new Refusal("expansion", "a heredoc body that expands");
        }
        if (!closed) throw new Refusal("syntax", `a heredoc with no closing ${h.delim}`);
      }
      continue;
    }
    if (c === " " || c === "\t") {
      endWord();
      i++;
      continue;
    }
    if (c === "(" || c === ")") throw new Refusal("subshell", c);
    if (c === "&") {
      if (command[i + 1] === "&") {
        op("&&");
        i += 2;
      } else if (command[i + 1] === ">") {
        const append = command[i + 2] === ">";
        op(append ? "&>>" : "&>");
        i += append ? 3 : 2;
      } else throw new Refusal("background", "&");
      continue;
    }
    if (c === "|") {
      if (command[i + 1] === "|") {
        op("||");
        i += 2;
      } else if (command[i + 1] === "&") {
        // `a |& b` is `a 2>&1 | b`.
        op("2>&1|");
        i += 2;
      } else {
        op("|");
        i++;
      }
      continue;
    }
    if (c === ";") {
      if (command[i + 1] === ";") throw new Refusal("syntax", ";;");
      op(";");
      i++;
      continue;
    }
    if (c === "<" || c === ">") {
      if (command[i + 1] === "(") throw new Refusal("subshell", `${c}(`);
      // A number right before the operator is the descriptor it applies to (`2>`).
      const fd = inWord && !quoted && /^\d+$/.test(word) ? word : "";
      if (fd) {
        word = "";
        inWord = false;
      }
      const rest = command.slice(i);
      const m = /^(<<<|<<-|<<|<&|<>|<|>>|>\||>&|>)/.exec(rest)!;
      if (m[1] === "<>") throw new Refusal("syntax", "<>");
      op(`${fd}${m[1]}`);
      if (m[1] === "<<" || m[1] === "<<-") wantDelim = { dash: m[1] === "<<-" };
      i += m[1]!.length;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  endWord();
  if (pending.length || wantDelim) throw new Refusal("syntax", "a heredoc with no body");
  return tokens;
}

const REDIRECT = /^(\d*)(&>>|&>|<<<|<<-|<<|<&|>&|>>|>\||<|>)$/;

/** The command as pipelines of simple commands, or why Orchid will not read it. */
export function parseShell(command: string): Parsed {
  let tokens: Token[];
  try {
    tokens = tokenize(command);
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, problem: err.problem, detail: err.detail };
    throw err;
  }
  const pipelines: Pipeline[] = [];
  let pipeline: Pipeline = [];
  let cmd: SimpleCommand = { words: [], redirects: [] };
  const empty = (c: SimpleCommand) => !c.words.length && !c.redirects.length;
  const fail = (detail: string): Parsed => ({ ok: false, problem: "syntax", detail });
  for (let k = 0; k < tokens.length; k++) {
    const tok = tokens[k]!;
    if (tok.t === "word") {
      cmd.words.push(tok.text);
      continue;
    }
    const r = REDIRECT.exec(tok.op);
    if (r) {
      const target = tokens[k + 1];
      if (!target || target.t !== "word") return fail(`${tok.op} with nothing after it`);
      k++;
      const kind = r[2] as Redirect["op"];
      // `2>&1` and `>&2` duplicate a descriptor; `>&file` is bash for `&>file`.
      const op: Redirect["op"] = (kind === ">&" || kind === "<&") && !/^(\d+|-)$/.test(target.text) ? "&>" : kind;
      cmd.redirects.push({ op, target: target.text });
      continue;
    }
    if (tok.op === "|" || tok.op === "2>&1|") {
      if (empty(cmd)) return fail("a pipe with no command before it");
      if (tok.op === "2>&1|") cmd.redirects.push({ op: ">&", target: "1" });
      pipeline.push(cmd);
      cmd = { words: [], redirects: [] };
      continue;
    }
    // && || ;
    if (empty(cmd)) {
      if (pipeline.length || tok.op !== ";") return fail(`${tok.op} with no command before it`);
      continue;
    }
    pipeline.push(cmd);
    pipelines.push(pipeline);
    pipeline = [];
    cmd = { words: [], redirects: [] };
  }
  const last = tokens.at(-1);
  if (last?.t === "op" && (last.op === "&&" || last.op === "||")) return fail(`${last.op} with no command after it`);
  if (!empty(cmd)) pipeline.push(cmd);
  else if (pipeline.length) return fail("a pipe with no command after it");
  if (pipeline.length) pipelines.push(pipeline);
  if (!pipelines.length) return fail("no command");
  return { ok: true, pipelines };
}
