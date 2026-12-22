import { dependencyTag, packageKey, pyName } from "../ledger/dependency-question.js";
import path from "node:path";
import { tryReal, within } from "../authority/real-path.js";
import { baseRefs } from "../git/refs.js";
import { blobAt, changes, mergeBase, topLevel, trackedFiles } from "../git/gate-read.js";
import { unreadableFinding } from "../maintenance/diff.js";
import { LINE_BREAK, readText } from "../text/lines.js";

/**
 * Dependencies a branch adds (#641): adding a library is the owner's call, asked once per package
 * per project as a question with `--about dependency:<name>`. The done gate compares the names each
 * manifest declares on the branch's head with its merge base; a new name without the owner's yes is
 * a finding. Names only, no versions: the formats covered are package.json, requirements*.txt,
 * pyproject.toml, Cargo.toml and go.mod, wherever they sit in the tree.
 */

const PY_REQUIREMENT = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/;

function packageJson(text: string, imported: boolean): string[] | undefined {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) => {
    const v = json?.[k];
    if (!v || typeof v !== "object") return [];
    return Object.entries(v).map(([alias, spec]) => {
      const actual = !imported && typeof spec === "string" && /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@|$)/.exec(spec);
      return actual ? actual[1]! : alias;
    });
  });
}

function requirements(text: string): string[] {
  return text.split(LINE_BREAK).flatMap((l) => {
    const t = l.replace(/(^|\s)#.*$/, "").trim();
    // `-r other.txt`, `-e .`, `--index-url ...` and URLs name no package by itself.
    if (!t || t.startsWith("-") || /^[a-z+]+:\/\//i.test(t)) return [];
    const m = PY_REQUIREMENT.exec(t);
    return m ? [pyName(m[1]!)] : [];
  });
}

/**
 * The tables of a TOML file as [section, line] pairs. shortcut: not a TOML parser; it reads the
 * shapes the dependency tables take (one key per line, string arrays), upgrade if a real project
 * declares them another way.
 */
function tomlSections(text: string): { section: string; line: string }[] {
  let section = "";
  const out: { section: string; line: string }[] = [];
  for (const raw of text.split(LINE_BREAK)) {
    const line = raw.replace(/"(?:\\.|[^"\\])*"|'[^']*'|#.*/g, (part) => part.startsWith("#") ? "" : part).trim();
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line);
    if (header) section = header[1]!.replace(/["']/g, "");
    else if (line) out.push({ section, line });
  }
  return out;
}

const tomlKey = (line: string) => /^["']?([A-Za-z0-9._-]+)["']?\s*=/.exec(line)?.[1];

function pyproject(text: string): string[] {
  const names = new Set<string>();
  let inList = false;
  for (const { section, line } of tomlSections(text)) {
    // Poetry: one key per package under [tool.poetry.dependencies] and its groups.
    if (/^tool\.poetry\.(dependencies|dev-dependencies|group\.[^.]+\.dependencies)$/.test(section)) {
      const k = tomlKey(line);
      if (k && k !== "python") names.add(pyName(k));
      continue;
    }
    // PEP 621 and PEP 735: arrays of requirement strings.
    const listSection = section === "project.optional-dependencies" || section === "dependency-groups";
    const opens = (section === "project" && /^dependencies\s*=\s*\[/.test(line)) || (listSection && /^[^=]+=\s*\[/.test(line));
    if (opens) inList = true;
    if (!inList) continue;
    const items = opens ? line.slice(line.indexOf("[") + 1) : line;
    // Quoted extras like "requests[socks]" and inline include-group tables are single tokens.
    for (const [token] of items.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|\{[^}]*\}|\]/g)) {
      if (token === "]") {
        inList = false;
        break;
      }
      if (token.startsWith("{")) continue;
      const name = PY_REQUIREMENT.exec(token.slice(1, -1))?.[1];
      if (name) names.add(pyName(name));
    }
  }
  return [...names];
}

function cargo(text: string): string[] {
  // A Cargo package rename changes the package being installed even if its local key stays.
  const names = new Map<string, string>();
  const table = /^(?:(?:target\..+|workspace)\.)?(dependencies|dev-dependencies|build-dependencies)(?:\.(.+))?$/;
  for (const { section, line } of tomlSections(text)) {
    const m = table.exec(section);
    if (!m) continue;
    const key = tomlKey(line);
    const alias = m[2] ?? key;
    if (!alias) continue;
    const slot = m[2] ? section : section + "." + alias;
    const actual = m[2]
      ? /^["']?package["']?\s*=\s*["']([\w-]+)["']/.exec(line)
      : /[{,]\s*["']?package["']?\s*=\s*["']([\w-]+)["']/.exec(line);
    names.set(slot, actual?.[1] ?? names.get(slot) ?? alias);
  }
  return [...new Set(names.values())];
}

function goMod(text: string): string[] {
  const names: string[] = [];
  let block = false;
  for (const raw of text.split(LINE_BREAK)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (/^require\s*\($/.test(line)) block = true;
    else if (block && line === ")") block = false;
    else {
      const m = (block ? /^(\S+)\s+\S+/ : /^require\s+(\S+)\s+\S+/).exec(line);
      if (m) names.push(m[1]!);
    }
  }
  return names;
}

/**
 * The dependency names a manifest declares, by its file name; undefined for a file that is no manifest, or one that can't be read.
 * `imported`: an npm alias by the name code imports, not by the package it installs.
 */
export function manifestNames(file: string, text: string, imported = false): string[] | undefined {
  const base = path.posix.basename(file);
  if (base === "package.json") return packageJson(text, imported);
  if (/^requirements.*\.txt$/.test(base)) return requirements(text);
  if (base === "pyproject.toml") return pyproject(text);
  if (base === "Cargo.toml") return cargo(text);
  if (base === "go.mod") return goMod(text);
  return undefined;
}

const isManifest = (file: string) => /^(package\.json|requirements.*\.txt|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(path.posix.basename(file));

/** What goes before a manifest's names in a package key (packageKey): nothing for npm. */
function registryOf(file: string): string {
  const manifest = path.posix.basename(file);
  return manifest === "package.json" ? "" : manifest === "go.mod" ? "go:" : manifest === "Cargo.toml" ? "cargo:" : "pypi:";
}

/**
 * Every package the tracked manifests in `cwd` or a folder above it declare, as package keys by the
 * name code imports: what only a sibling package declares is not this one's. A manifest that can't
 * be read declares none.
 * shortcut: seen from the root, a package only a workspace member declares is undeclared. Read the
 * importing file's folder when that leaves a real project's missing setup unnamed.
 */
export function declaredPackages(cwd: string): Set<string> {
  const top = topLevel(cwd);
  const files = top.ok ? trackedFiles(top.out) : top;
  const from = tryReal(cwd);
  if (!top.ok || !files.ok || !from) return new Set();
  return new Set(
    files.out.filter((file) => isManifest(file) && within(from, path.join(top.out, path.posix.dirname(file)))).flatMap((file) => {
      try {
        return (manifestNames(file, readText(path.join(top.out, file)), true) ?? []).map((name) => registryOf(file) + name);
      } catch {
        return [];
      }
    }),
  );
}

/**
 * The packages a plan says it adds, from its "## Dependencies" section: the first word of each
 * list item ("- markdown-it-py >=3, MIT: parses CommonMark"); "None" or an empty section names none.
 */
export function plannedDependencies(planText: string): string[] {
  const section = /^#{1,3}\s+dependencies\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/im.exec(planText)?.[1] ?? "";
  const names = [...section.matchAll(/^\s*[-*]\s+`?((?:(?:pypi|cargo|go):)?[A-Za-z0-9@][\w@./~-]*)`?/gm)].map((m) => m[1]!);
  return [...new Set(names.filter((n) => !/^none$/i.test(n)))];
}

/** Infer only a direct instruction in the owner's brief. An example or a negation is no yes. */
export function requestApproves(request: string | undefined, name: string): boolean {
  if (!request || /\b(?:no (?:new )?dependencies|avoid|never|not|without|instead of|don['’]t)\b/i.test(request)) return false;
  const match = /(?:^|[.!]\s+)(?:please\s+)?use\s+`?((?:(?:pypi|cargo|go):)?[A-Za-z0-9@][\w@./~-]*?)`?(?: for [^?.!]+)?(?:[.!]|$)\s*$/i.exec(request.trim());
  if (!match) return false;
  const requested = match[1]!;
  if (requested.includes(":")) return packageKey(requested) === name;
  const bare = name.replace(/^(pypi|cargo|go):/, "");
  return name.startsWith("pypi:") ? pyName(requested) === bare : requested === bare;
}

export interface DependencyFinding {
  file: string;
  line: number;
  message: string;
  fix: string;
  spot: string;
}

/** What the owner said about a package: approved, declined (with the question), waiting (open question), or never asked. */
export type DependencyAnswer = { kind: "approved" } | { kind: "declined" | "waiting"; question: number } | { kind: "unasked" } | { kind: "forbidden" };

/**
 * Each dependency the branch at `cwd` (its HEAD) adds since it left `base` that the owner hasn't
 * approved. A manifest git can't read, or one at the head that no longer parses, is a finding too:
 * the gate can't tell, so it says so rather than passing (#307).
 */
export function dependencyFindings(cwd: string, base: string, answer: (name: string) => DependencyAnswer, cmd = "orchid"): DependencyFinding[] {
  const from = mergeBase(cwd, baseRefs(base));
  if (!from.ok) return [unreadableFinding("Orchid can't tell which dependencies this branch adds", from)];
  if (!from.out) return [];
  const listed = changes(cwd, from.out, "HEAD");
  if (!listed.ok) return [unreadableFinding("Orchid can't tell which dependencies this branch adds", listed)];
  return manifestFindings(cwd, from.out, "HEAD", listed.out, answer, cmd);
}

export function manifestFindings(cwd: string, base: string, commit: string, files: string[], answer: (name: string) => DependencyAnswer, cmd: string): DependencyFinding[] {
  const out: DependencyFinding[] = [];
  for (const file of files.filter(isManifest)) {
    const head = blobAt(cwd, commit, file);
    const was = blobAt(cwd, base, file, "base");
    if (!head.ok || !was.ok) {
      out.push(unreadableFinding(`Orchid can't read ${file} to see which dependencies it adds`, head.ok ? (was as { why: string; fix: string }) : head));
      continue;
    }
    if (head.out.kind !== "file") continue;
    const now = manifestNames(file, head.out.text);
    if (!now) {
      out.push({ file, line: 0, message: `Orchid can't read ${file} to see which dependencies it adds.`, fix: `make ${file} valid again.`, spot: `${file}\0unreadable` });
      continue;
    }
    const before = new Set(was.out.kind === "file" ? manifestNames(file, was.out.text) ?? [] : []);
    const lines = head.out.text.split(LINE_BREAK);
    for (const name of new Set(now)) {
      if (before.has(name)) continue;
      const pkg = registryOf(file) + name;
      const said = answer(pkg);
      if (said.kind === "approved") continue;
      const line = lines.findIndex((l) => l.toLowerCase().includes(name.toLowerCase())) + 1;
      const ask =
        `ask the owner once: \`${cmd} question ask "Add the dependency ${pkg}? <version range, licence, maintenance status, what writing it by hand would cost>" ` +
        `--type confirm --about ${dependencyTag(pkg)} --recommend <approve|reject> --why "<one line>"\`, and don't write it by hand to get around this.`;
      const fix =
        said.kind === "forbidden" ? "the owner asked for no dependencies. Remove it." :
        said.kind === "waiting"
          ? `wait for the owner's answer to question #${said.question}; don't write it by hand to get around this.`
          : said.kind === "declined"
            ? `the owner declined it (question #${said.question}): take ${name} out of ${file} and do without it.`
            : ask;
      out.push({ file, line, message: `${file} adds the dependency ${name}, which the owner hasn't approved.`, fix, spot: `${file}\0${name}` });
    }
  }
  return out;
}
