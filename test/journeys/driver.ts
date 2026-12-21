import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pty from "@lydell/node-pty";
import xtermHeadless from "@xterm/headless";
import xtermSerialize from "@xterm/addon-serialize";
import { BESIDE_JOBS_DB } from "../../src/setup/user-paths.js";
import { orchidHome } from "../../src/update/update.js";
import { beforeEach } from "vitest";
import { GUARD_SHARE } from "../time-budget.js";
import type { JourneyOptions } from "./cli-main.js";

/**
 * The terminal journey driver (#544 slice 1, design §7; #534's user-journey level): the real
 * `orchid` CLI in a real pseudo-terminal (node-pty; ConPTY on Windows), its output fed to an
 * `@xterm/headless` terminal of the same size, so a journey asserts on the screen the owner would
 * see, not on internal calls. Every wait is on a screen condition with a deadline, never a sleep.
 * Each step can be captured as `.txt` (the screen's text) and `.ansi` (the screen with its colours
 * and attributes, from the serialize addon) for reviewers.
 */

const { Terminal } = xtermHeadless;
const { SerializeAddon } = xtermSerialize;
type XTerm = InstanceType<typeof Terminal>;

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const TSX = pathToFileURL(path.join(ROOT, "node_modules", "tsx", "dist", "loader.mjs")).href;
const ENTRY = path.join(import.meta.dirname, "entry.ts");

/**
 * The deadlines of the waits inside a journey, nominal (each stretches on Windows, as budgets do).
 * Start, an answer and a stop add up to 43 s, inside 75% of a journey's 60 s budget, so a wait
 * that times out fails with the screen it saw before vitest's own timeout cuts the test off with no
 * screen at all. `Journey` checks every wait against the running test's real timeout (`fitsTest`).
 */
export const WAIT = {
  /** From starting the CLI to its first screen of substance (a keeper, a child, the fake model, all from source). */
  start: 25_000,
  /** An answer to a typed or piped line: the design asks for one at once. */
  answer: 3_000,
  /** From Ctrl+C, or a setup problem, to the CLI's exit. */
  stop: 15_000,
} as const;

/** When the running test started and its hard timeout, so no wait is set to outlive it. */
let currentTest: { started: number; timeout: number } | undefined;
beforeEach((ctx) => {
  currentTest = ctx.task.timeout ? { started: Date.now(), timeout: ctx.task.timeout } : undefined;
});

/**
 * Throws when a wait of `ms` would end past GUARD_SHARE of the running test's timeout: vitest's
 * timeout would then end the test first, and the wait's screen would never be shown (#544 review).
 */
export function fitsTest(ms: number, what: string, test = currentTest, now = Date.now()): void {
  if (!test) return;
  const end = test.started + test.timeout * GUARD_SHARE;
  if (now + ms > end) throw new Error(`A journey wait (${what}, ${ms} ms) would end ${now + ms - end} ms past ${GUARD_SHARE * 100}% of its test's ${test.timeout} ms timeout, so a hang would show no screen. Shorten the wait (test/journeys/driver.ts WAIT) or give the test a larger budget.`);
}

/**
 * Whether `output` (what the CLI printed after the owner typed `typed`, from a `mark` taken just
 * before) answers it with `words`. Only the terminal's bare echo of the line is left out: a reply
 * that quotes the line (`Queued: "<typed>"`) still counts, wherever the quote sits.
 */
export function answersTyped(output: string, typed: string, words: RegExp): boolean {
  return output.split("\n").some((line) => line.trim() !== typed.trim() && words.test(line));
}

/**
 * Runs a setup command (git, `orchid init`) to completion with a bounded lifetime: it is killed
 * after the start wait, and refused when that would outlive the test (`fitsTest`). Every child
 * process the harness starts outside the pty goes through here.
 */
export function bounded(file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }): string {
  const timeout = scaled(WAIT.start);
  fitsTest(timeout, `${path.basename(file)} ${args[0] ?? ""}`.trim());
  return execFileSync(file, args, { cwd: o.cwd, env: o.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL" });
}

/** The sizes every journey runs at (#544 acceptance). */
export const SIZES = [
  { cols: 80, rows: 24 },
  { cols: 120, rows: 40 },
] as const;

/** Keys by name, as a terminal sends them. */
export const KEYS = {
  Enter: "\r",
  Tab: "\t",
  Esc: "\x1b",
  Up: "\x1b[A",
  Down: "\x1b[B",
  PgUp: "\x1b[5~",
  PgDn: "\x1b[6~",
  "C-c": "\x03",
  "C-d": "\x04",
  "C-g": "\x07",
} as const;
export type KeyName = keyof typeof KEYS;

/** Where captures go: JOURNEY_CAPTURES (CI uploads it), else journey-captures/ in the checkout. */
export function capturesRoot(): string {
  return process.env.JOURNEY_CAPTURES || path.join(ROOT, "journey-captures");
}

/**
 * The environment of one journey: a home, XDG folders, a Claude config folder and Orchid's state,
 * all under `dir`, so nothing reaches the owner's real ~/.config/orchid, ~/.local/state/orchid,
 * ~/.local/share/orchid or ~/.claude. No `ORCHID_*`, API key, GitHub token, tmux or CI variable
 * passes through: the CLI sees an owner's ordinary shell.
 */
export function journeyEnv(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = path.join(dir, "home");
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(ORCHID_|VITEST|ANTHROPIC_|CLAUDE_|GH_|GITHUB_|TMUX|STY$|KITTY_|WEZTERM_|CI$|CONTINUOUS_INTEGRATION$|npm_)/.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_DATA_HOME: path.join(dir, "data"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    GIT_CONFIG_NOSYSTEM: "1",
    COLORTERM: "truecolor",
  });
  if (process.platform !== "win32") env.TERM = "xterm-256color";
  else delete env.TERM;
  for (const d of [home, env.APPDATA!, env.LOCALAPPDATA!, env.XDG_CONFIG_HOME!, env.XDG_STATE_HOME!, env.XDG_DATA_HOME!, env.XDG_CACHE_HOME!, env.CLAUDE_CONFIG_DIR!]) mkdirSync(d, { recursive: true });
  return env;
}

/**
 * A project folder for a journey, with the git state it asks for: `commits: false` leaves it with
 * no commits (the first-run problem of #489), and `identity: false` leaves git with no name and
 * email. Identity goes in the journey home's .gitconfig, as an owner's would.
 */
export function journeyProject(dir: string, env: NodeJS.ProcessEnv, o: { commits?: boolean; identity?: boolean } = {}): string {
  const project = path.join(dir, "demo");
  mkdirSync(project, { recursive: true });
  if (o.identity !== false) writeFileSync(path.join(env.HOME!, ".gitconfig"), "[user]\n\tname = Journey Owner\n\temail = owner@example.invalid\n[init]\n\tdefaultBranch = main\n");
  const git = (...args: string[]) => bounded("git", args, { cwd: project, env });
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(project, "README.md"), "# demo\n\nA project for Orchid's terminal journeys.\n");
  if (o.commits !== false) {
    git("add", "-A");
    // A commit needs an identity: without one, this journey's project has none of its own either.
    git("-c", "user.name=Journey Owner", "-c", "user.email=owner@example.invalid", "commit", "-q", "-m", "Initial commit");
  }
  return project;
}

/**
 * The update check answered already for today, as if Orchid had looked an hour ago and found
 * nothing newer, so a journey never reaches the network (src/update/update.ts checkForUpdate).
 */
export function noUpdateCheck(env: NodeJS.ProcessEnv): void {
  const file = path.join(orchidHome(env), BESIDE_JOBS_DB.updateCheck);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ checkedAt: new Date(Date.now() - 3_600_000).toISOString(), current: "v0.0.0", available: false }) + "\n");
}

/** Runs the real CLI to completion outside a terminal (setup steps: `orchid init`, `orchid pause`). */
export function orchid(project: string, env: NodeJS.ProcessEnv, ...argv: string[]): string {
  return bounded(process.execPath, ["--import", TSX, path.join(ROOT, "src", "cli", "main.ts"), ...argv], { cwd: project, env });
}

export interface StartOptions {
  /** The CLI's arguments, e.g. ["supervise", "--no-discord"]. */
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  /** Where this journey's captures go (one folder per journey and size). */
  captures: string;
  /** The journey's own folder: journey.json and the fake orchestrator's record go here. */
  dir: string;
  script?: JourneyOptions["script"];
  /**
   * Feed the CLI's stdin from a pipe holding this text, with its output still on the terminal
   * (`printf 'accept\n' | orchid supervise`): a small node wrapper in the pty spawns the entry.
   */
  pipedStdin?: string;
  /** Node's own arguments in place of the CLI (the harness's own test). */
  rawCommand?: string[];
}

export interface Exit {
  exitCode: number;
  signal?: number;
}

/** One running journey: the CLI in a pty, the screen it draws, and the keys the owner presses. */
export class Journey {
  readonly term: XTerm;
  private readonly serializer = new SerializeAddon();
  private readonly proc: pty.IPty;
  private readonly waiters = new Set<() => void>();
  private step = 0;
  private exitInfo: Exit | undefined;
  readonly exited: Promise<Exit>;
  /** Everything the CLI wrote, raw. */
  raw = "";

  constructor(readonly o: StartOptions) {
    mkdirSync(o.captures, { recursive: true });
    const received = path.join(o.dir, "received.jsonl");
    writeFileSync(path.join(o.dir, "journey.json"), JSON.stringify({ script: o.script ?? "quiet", received } satisfies JourneyOptions));
    this.term = new Terminal({ cols: o.cols, rows: o.rows, allowProposedApi: true, scrollback: 5000 });
    this.term.loadAddon(this.serializer);
    const entry = ["--import", TSX, ENTRY, "--journey", o.dir, "--", ...o.argv];
    const args = o.rawCommand ?? (o.pipedStdin === undefined ? entry : ["-e", PIPE_WRAPPER, o.pipedStdin, ...entry]);
    this.proc = pty.spawn(process.execPath, args, { name: "xterm-256color", cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env as Record<string, string> });
    let resolveExit!: (e: Exit) => void;
    this.exited = new Promise((resolve) => (resolveExit = resolve));
    this.proc.onExit((e) => {
      this.exitInfo = { exitCode: e.exitCode, ...(e.signal ? { signal: e.signal } : {}) };
      // The last output is parsed before anyone waiting on the exit looks at the screen.
      this.term.write("", () => {
        resolveExit(this.exitInfo!);
        this.wake();
      });
    });
    this.proc.onData((d) => {
      this.raw += d;
      this.term.write(d, () => this.wake());
    });
    // The terminal's own replies (cursor reports, device attributes) go back, as a real terminal's do.
    this.term.onData((d) => this.proc.write(d));
  }

  get pid(): number {
    return this.proc.pid;
  }

  /** Whether the CLI has ended. */
  get done(): boolean {
    return this.exitInfo !== undefined;
  }

  /** The visible screen, one string per row, trailing spaces trimmed. */
  rows(): string[] {
    const buf = this.term.buffer.active;
    return Array.from({ length: this.term.rows }, (_, i) => buf.getLine(buf.viewportY + i)?.translateToString(true) ?? "");
  }

  /** Row `n` of the visible screen (0 is the top). */
  row(n: number): string {
    return this.rows()[n] ?? "";
  }

  /** The visible screen as text. */
  text(): string {
    return this.rows().join("\n");
  }

  /** The whole transcript: scrollback and screen, wrapped lines joined. */
  transcript(): string {
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && out.length) out[out.length - 1] += text;
      else out.push(text);
    }
    while (out.length && out.at(-1) === "") out.pop();
    return out.join("\n");
  }

  /** A place in the transcript (its line count now), for `transcriptSince`. */
  mark(): number {
    return this.transcript().split("\n").length;
  }

  /** The transcript from `mark` on: what the CLI printed after that point. */
  transcriptSince(mark: number): string {
    return this.transcript().split("\n").slice(Math.max(0, mark - 1)).join("\n");
  }

  /** The cursor, 0-based within the visible screen. */
  cursor(): { x: number; y: number } {
    const buf = this.term.buffer.active;
    return { x: buf.cursorX, y: buf.cursorY };
  }

  /** The cells of the visible screen drawn with a colour other than the default, as `row:col` keys. */
  colouredCells(): string[] {
    const buf = this.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < this.term.rows; y++) {
      const line = buf.getLine(buf.viewportY + y);
      for (let x = 0; line && x < this.term.cols; x++) {
        const cell = line.getCell(x);
        if (cell && cell.getChars().trim() && (!cell.isFgDefault() || !cell.isBgDefault())) out.push(`${y}:${x}`);
      }
    }
    return out;
  }

  /**
   * Waits until the screen (or the transcript, with `inTranscript`) matches `what`, or the CLI ends,
   * or `ms` pass. Resolves true when it matched, false otherwise: the caller says what it expected.
   */
  async until(what: RegExp | ((j: Journey) => boolean), o: { ms?: number; inTranscript?: boolean } = {}): Promise<boolean> {
    const test = typeof what === "function" ? () => what(this) : () => what.test(o.inTranscript ? this.transcript() : this.text());
    if (test()) return true;
    const ms = scaled(o.ms ?? WAIT.start);
    fitsTest(ms, `until ${what instanceof RegExp ? what : "a condition"}`);
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(ok);
      };
      const check = () => {
        if (test()) finish(true);
        else if (this.done) finish(test());
      };
      const timer = setTimeout(() => finish(test()), ms);
      this.waiters.add(check);
    });
  }

  /** Waits for `what` and fails with the screen when it never comes. */
  async expectScreen(what: RegExp, why: string, o: { ms?: number; inTranscript?: boolean } = {}): Promise<void> {
    if (!(await this.until(what, o))) throw new Error(`${why}: expected ${what} on the ${o.inTranscript ? "transcript" : "screen"}${this.done ? ` (the CLI ended with ${JSON.stringify(this.exitInfo)})` : ""}.\n--- screen ---\n${this.text()}\n--- transcript ---\n${this.transcript()}`);
  }

  /** Types `text` one character at a time, as a person does. */
  type(text: string): void {
    for (const ch of text) this.proc.write(ch);
  }

  /** Pastes `text` as a terminal does with bracketed paste. */
  paste(text: string): void {
    this.proc.write(`\x1b[200~${text}\x1b[201~`);
  }

  key(name: KeyName): void {
    this.proc.write(KEYS[name]);
  }

  resize(cols: number, rows: number): void {
    this.proc.resize(cols, rows);
    this.term.resize(cols, rows);
  }

  /**
   * Saves the screen as `NN-label.txt` (its text, under a header naming the size) and
   * `NN-label.ansi` (the screen with its colours and attributes), numbered in the order taken.
   */
  async capture(label: string): Promise<string> {
    await new Promise<void>((resolve) => this.term.write("", resolve));
    const name = `${String(++this.step).padStart(2, "0")}-${label}`;
    const head = `# ${label} · ${this.term.cols}x${this.term.rows} · ${process.platform} · cursor ${JSON.stringify(this.cursor())}${this.done ? ` · exited ${JSON.stringify(this.exitInfo)}` : ""}\n`;
    writeFileSync(path.join(this.o.captures, `${name}.txt`), head + this.text() + "\n");
    writeFileSync(path.join(this.o.captures, `${name}.ansi`), this.serializer.serialize({ scrollback: 0 }));
    return name;
  }

  /** Saves the whole transcript (scrollback included) as `transcript.txt` and `transcript.ansi`. */
  async captureTranscript(): Promise<void> {
    await new Promise<void>((resolve) => this.term.write("", resolve));
    writeFileSync(path.join(this.o.captures, "transcript.txt"), this.transcript() + "\n");
    writeFileSync(path.join(this.o.captures, "transcript.ansi"), this.serializer.serialize());
  }

  /** What the fake orchestrator received, in order. */
  received(field: "message" | "systemPrompt" = "message"): string[] {
    const file = path.join(this.o.dir, "received.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { message: string; systemPrompt: string })[field]);
  }

  /** Ctrl+C, then the CLI's exit, or undefined when it is still running after `ms`. */
  async stop(ms: number = WAIT.stop): Promise<Exit | undefined> {
    this.key("C-c");
    return this.waitExit(ms);
  }

  async waitExit(ms: number = WAIT.stop): Promise<Exit | undefined> {
    fitsTest(scaled(ms), "the CLI's exit");
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), scaled(ms))));
    try {
      return await Promise.race([this.exited, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Ends whatever is still running: the pty's whole process group on POSIX, the pseudoconsole on Windows. */
  dispose(): void {
    if (!this.done) {
      if (process.platform !== "win32") {
        try {
          // node-pty starts the CLI as a session leader, so its group holds the keeper and its child.
          process.kill(-this.proc.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      try {
        this.proc.kill();
      } catch {
        // Already gone.
      }
    }
    this.term.dispose();
  }

  private wake(): void {
    for (const w of [...this.waiters]) w();
  }
}

/** Waits stretch on Windows, where starting a process is several times slower (test/time-budget.ts). */
function scaled(ms: number): number {
  return process.platform === "win32" ? ms * 3 : ms;
}

/**
 * `printf '<text>' | orchid ...` without a shell: started in the pty, it spawns the entry with
 * stdin a pipe holding the text and stdout and stderr on the terminal, then ends as the CLI ends.
 */
const PIPE_WRAPPER = `
const { spawn } = require("node:child_process");
const [text, ...args] = process.argv.slice(1);
const child = spawn(process.execPath, args, { stdio: ["pipe", "inherit", "inherit"] });
child.stdin.end(text);
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
process.on("SIGINT", () => {});
`;

/** Starts a journey, and ends it after the test whatever happened. */
export function startJourney(o: StartOptions, after: (fn: () => void) => void): Journey {
  const j = new Journey(o);
  after(() => j.dispose());
  return j;
}
