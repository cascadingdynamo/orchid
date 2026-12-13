import path from "node:path";
import { baseRefs } from "../git/refs.js";
import { blobAt, changes, mergeBase } from "../git/gate-read.js";
import { unreadableFinding } from "../maintenance/diff.js";
import { LINE_BREAK } from "../text/lines.js";

/**
 * Dependencies a branch adds (#641): adding a library is the owner's call, asked once per package
 * per project as a question with `--about dependency:<name>`. The done gate compares the names each
 * manifest declares on the branch's head with its merge base; a new name without the owner's yes is
 * a finding. Names only, no versions: the formats covered are package.json, requirements*.txt,
 * pyproject.toml, Cargo.toml and go.mod, wherever they sit in the tree.
 */

/** The question subject that records the owner's answer for a package. */
export const dependencyTag = (name: string) => `dependency:${name}`;

/** Python package names compare case-insensitively, with `-`, `_` and `.` the same (PEP 503). */
const pyName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");
const PY_REQUIREMENT = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/;

function packageJson(text: string): string[] | undefined {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((k) => {
    const v = json?.[k];
    return v && typeof v === "object" ? Object.keys(v) : [];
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
    const line = raw.replace(/\s#.*$/, "").trim();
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
    for (const m of line.matchAll(/["']([^"']+)["']/g)) {
      const name = PY_REQUIREMENT.exec(m[1]!)?.[1];
      if (name) names.add(pyName(name));
    }
    if (line.includes("]")) inList = false;
  }
  return [...names];
}

function cargo(text: string): string[] {
  const names = new Set<string>();
  const table = /^(?:target\..+\.)?(dependencies|dev-dependencies|build-dependencies)(?:\.(.+))?$/;
  for (const { section, line } of tomlSections(text)) {
    const m = table.exec(section);
    if (!m) continue;
    // [dependencies.serde] names the package in the header.
    if (m[2]) names.add(m[2]);
    else {
      const k = tomlKey(line);
      if (k) names.add(k);
    }
  }
  return [...names];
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

/** The dependency names a manifest declares, by its file name; undefined for a file that is no manifest, or one that can't be read. */
export function manifestNames(file: string, text: string): string[] | undefined {
  const base = path.posix.basename(file);
  if (base === "package.json") return packageJson(text);
  if (/^requirements.*\.txt$/.test(base)) return requirements(text);
  if (base === "pyproject.toml") return pyproject(text);
  if (base === "Cargo.toml") return cargo(text);
  if (base === "go.mod") return goMod(text);
  return undefined;
}

const isManifest = (file: string) => /^(package\.json|requirements.*\.txt|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(path.posix.basename(file));

/**
 * The packages a plan says it adds, from its "## Dependencies" section: the first word of each
 * list item ("- markdown-it-py >=3, MIT: parses CommonMark"); "None" or an empty section names none.
 */
export function plannedDependencies(planText: string): string[] {
  const section = /^#{1,3}\s+dependencies\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/im.exec(planText)?.[1] ?? "";
  const names = [...section.matchAll(/^\s*[-*]\s+`?([A-Za-z0-9@][\w@./-]*)`?/gm)].map((m) => m[1]!);
  return [...new Set(names.filter((n) => !/^none$/i.test(n)))];
}

/** Whether the owner's own words already approve a package: "use X" or "using X" in the request a task serves. */
export const requestApproves = (request: string | undefined, name: string) =>
  !!request && new RegExp(`\\b(use|using)\\s+\`?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\`?(?![\\w./-])`, "i").test(request);

export interface DependencyFinding {
  file: string;
  line: number;
  message: string;
  fix: string;
  spot: string;
}

/** What the owner said about a package: approved, declined (with the question), waiting (open question), or never asked. */
export type DependencyAnswer = { kind: "approved" } | { kind: "declined" | "waiting"; question: number } | { kind: "unasked" };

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
  const out: DependencyFinding[] = [];
  for (const file of listed.out.filter(isManifest)) {
    const head = blobAt(cwd, "HEAD", file);
    const was = blobAt(cwd, from.out, file, "base");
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
      const said = answer(name);
      if (said.kind === "approved") continue;
      const line = lines.findIndex((l) => l.toLowerCase().includes(name.toLowerCase())) + 1;
      const ask =
        `ask the owner once: \`${cmd} question ask "Add the dependency ${name}? <version range, licence, maintenance status, what writing it by hand would cost>" ` +
        `--type confirm --about ${dependencyTag(name)} --recommend <approve|reject> --why "<one line>"\`, and don't write it by hand to get around this.`;
      const fix =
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
