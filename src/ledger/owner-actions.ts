import { hostProblem } from "../authority/network.js";

/**
 * Owner actions: the owner-only `orchid` commands an agent may ask the owner to run. The owner
 * is remote and avoids the terminal (first real run: two questions asked them to type a
 * `--force` command), so a question never names a command. An agent asks for one of these
 * instead; #inbox shows it as a button, and pressing it runs the command as the owner.
 *
 * To add one: append an entry. `match` gets the command's words without the leading `orchid`;
 * keep it narrow, since the button runs it with the owner's rights.
 */

export interface OwnerAction {
  id: string;
  /** What the command does, as a button label (at most 80 characters). */
  label(argv: string[]): string;
  match(argv: string[]): boolean;
}

const has = (argv: string[], flag: string) => argv.includes(flag);
/** `rest` is only these flags, each once, each with a value. */
const onlyFlags = (rest: string[], allowed: string[]) =>
  rest.length % 2 === 0 && rest.every((w, i) => i % 2 === 1 || (allowed.includes(w) && rest.indexOf(w) === i));
const TASK_MOVES = ["ready", "done", "update"];

export const OWNER_ACTIONS: OwnerAction[] = [
  {
    id: "stream-open-over-cap",
    match: (a) => a[0] === "stream" && a[1] === "open" && !!a[2] && has(a, "--force"),
    label: (a) => `Open ${a[2]} over the cap`,
  },
  {
    id: "stream-record-merge",
    match: (a) => a[0] === "stream" && a[1] === "update" && !!a[2] && has(a, "--force") && a[a.indexOf("--status") + 1] === "merged",
    label: (a) => `Record ${a[2]} as merged`,
  },
  {
    id: "stream-merge",
    match: (a) => a[0] === "stream" && a[1] === "merge" && !!a[2] && a.length === 3,
    label: (a) => `Merge ${a[2]}`,
  },
  {
    id: "task-past-gate",
    match: (a) => a[0] === "task" && TASK_MOVES.includes(a[1] ?? "") && !!a[2] && has(a, "--force"),
    label: (a) => `Move ${a[2]} past the gate`,
  },
  {
    id: "task-promote",
    match: (a) => a[0] === "task" && a[1] === "promote" && !!a[2] && a.length === 3,
    label: (a) => `Promote ${a[2]}`,
  },
  {
    id: "goal-set",
    match: (a) => a[0] === "goal" && a[1] === "set" && !!a[2] && onlyFlags(a.slice(3), ["--text", "--serves-purpose"]),
    label: (a) => `Set goal ${a[2]}`,
  },
  {
    id: "purpose-set",
    match: (a) => a[0] === "purpose" && a[1] === "set" && !!a[2] && onlyFlags(a.slice(3), ["--test"]),
    label: () => "Set the purpose",
  },
  {
    id: "network-allow",
    match: (a) => a[0] === "network" && a[1] === "allow" && a.length === 3 && hostProblem(a[2]!) === undefined,
    label: (a) => `Let agents reach ${a[2]}`,
  },
  {
    id: "release",
    match: (a) => a[0] === "release" && (a[1] === undefined || a[1] === "cut" || a[1]!.startsWith("--")) && !has(a, "--dry-run"),
    label: () => "Cut the release",
  },
];

/** Split a command line into words, honouring single and double quotes. Refuses shell syntax. */
export function splitCommand(line: string): string[] {
  if (/[;&|<>`$\\]/.test(line)) throw new Error("An owner action is one plain orchid command: no pipes, redirects, `$` or `;`.");
  const words: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) words.push(m[1] ?? m[2] ?? m[3]!);
  if (words[0] === "orchid") words.shift();
  return words;
}

/** The owner action a command is, or an error that lists the ones there are. */
export function ownerAction(line: string): { action: OwnerAction; argv: string[] } {
  const argv = splitCommand(line);
  const action = OWNER_ACTIONS.find((a) => a.match(argv));
  if (!action) {
    throw new Error(
      `"orchid ${argv.join(" ")}" is not an owner action. Owner actions: stream open <name> ... --force, stream update <name> --status merged --force, stream merge <name>, task ready|done|update <id> ... --force, task promote <id>, goal set <name> [--text ...] [--serves-purpose ...], purpose set <sentence> [--test ...], network allow <host> (one exact host name), release [cut]. Anything else you can run yourself.`,
    );
  }
  return { action, argv };
}

export function actionLabel(argv: string[]): string {
  const action = OWNER_ACTIONS.find((a) => a.match(argv));
  return (action ? action.label(argv) : `Run orchid ${argv[0] ?? ""}`).slice(0, 80);
}
