import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { DEFAULT_CONFIG, loadConfig } from "../config.js";
import { agentPath } from "../authority/index.js";
import { projectPaths } from "../ledger/project.js";
import { decisionIndex, docIndex, findSections } from "../docs/lean.js";
import { blockingDocFindings, checkDocs, docAreas, formatDocFinding, markVerified, regenerate, sizeReport, type Generators } from "../docs/docs.js";
import { walkReport } from "../docs/walk.js";
import { loadCatalog } from "../reuse/catalog.js";
import { orchidRoot } from "../update/update.js";
import type { CliDeps } from "./app.js";
import { ACTORS, switchKey } from "../actors/index.js";
import { LINE_BREAK, readText } from "../text/lines.js";
import { fromGit } from "../git/reported-path.js";

/** `orchid <path>` for every visible command, with its description. */
export function commandPaths(program: Command): { path: string; usage: string; description: string }[] {
  const out: { path: string; usage: string; description: string }[] = [];
  const walk = (cmd: Command, prefix: string[]) => {
    for (const sub of cmd.commands) {
      if ((sub as unknown as { _hidden?: boolean })._hidden) continue;
      const p = [...prefix, sub.name()];
      const args = sub.registeredArguments.map((a) => (a.required ? `<${a.name()}>` : `[${a.name()}]`)).join(" ");
      out.push({ path: p.join(" "), usage: `orchid ${p.join(" ")}${args ? ` ${args}` : ""}`, description: sub.description().split(LINE_BREAK)[0] ?? "" });
      walk(sub, p);
    }
  };
  walk(program, []);
  return out;
}

/** Every config key as a dotted path; open records (gates, lanes, ...) as `key.*`. */
export function configKeys(): Set<string> {
  const keys = new Set<string>();
  const open = new Set(["gates", "lanes", "pools", "jobKinds", "health.metrics", "maintenance", "github", "claudeCode", "docs.maxLines", "usage", "release.types", "release.changelog.sections", "release.files", "release.prerelease", "actors", "idle"]);
  const walk = (obj: unknown, prefix: string) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      keys.add(key);
      if (open.has(key)) keys.add(`${key}.*`);
      walk(v, key);
    }
  };
  walk(DEFAULT_CONFIG, "");
  for (const k of ["github", "claudeCode", "claudePath", "roadmapTasks"]) {
    keys.add(k);
    keys.add(`${k}.*`);
  }
  // Optional keys with no default, so DEFAULT_CONFIG does not hold them.
  for (const k of ["apiBudget.accountMonthlyUsd"]) keys.add(k);
  return keys;
}

function bundledSkills(): string {
  const dir = path.join(orchidRoot(), "plugin", "skills");
  if (!existsSync(dir)) return "";
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const text = readText(path.join(dir, name, "SKILL.md"));
      const description = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";
      return `- \`orchid:${name}\`: ${description}`;
    })
    .join("\n");
}

export function generators(program: Command, root: () => string = () => process.cwd()): Generators {
  return {
    commands: () =>
      commandPaths(program)
        .filter((c) => c.path !== "help")
        .map((c) => `- \`${c.usage}\`${c.description ? `: ${c.description}` : ""}`)
        .join("\n"),
    config: () =>
      Object.entries(DEFAULT_CONFIG)
        .map(([k, v]) => {
          const json = JSON.stringify(v);
          return `- \`${k}\`: ${json.length > 70 ? `${json.slice(0, 67)}...` : json}`;
        })
        .join("\n"),
    skills: bundledSkills,
    actors: () => ACTORS.map((a) => `- \`${switchKey(a.name)}\` (${a.label}; ${a.kind}; ${a.every}): ${a.does} ${"safety" in a && a.safety ? a.off : `Off: ${a.off}`}`).join("\n"),
    "doc-index": () => docIndex(root(), loadConfig(root()).docs),
    "decision-index": () => decisionIndex(root(), loadConfig(root()).docs),
  };
}

function gitRoot(cwd: string): string {
  try {
    return fromGit(execGit(["-C", cwd, "rev-parse", "--show-toplevel"], { cwd: cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return cwd;
  }
}

/** `orchid docs check|gen|verify|size`. Reads the checkout only, so it runs without a ledger. */
export function registerDocsCommands(program: Command, deps: CliDeps, setExit: (code: number) => void): void {
  const docs = program.command("docs").description("Doc staleness and size: covered code, references, generated sections, last-verified markers.");
  docs
    .command("check", { isDefault: true })
    .description("Flag references to nothing, out-of-date generated sections, decision frontmatter and missing descriptions; print advice on docs whose code moved on, orphans and growth.")
    .option("--base <ref>", "compare with this ref (default: main or master)")
    .option("--json", "print JSON")
    .option("--strict", "exit 1 on a correctness finding (for CI); advice never fails")
    .action((opts: { base?: string; json?: boolean; strict?: boolean }) => {
      const root = gitRoot(deps.cwd);
      const config = loadConfig(root);
      const catalog = loadCatalog(path.join(root, ".orchid"));
      const found = checkDocs(root, config.docs, {
        base: opts.base,
        commands: new Set(commandPaths(program).map((c) => c.path)),
        configKeys: configKeys(),
        symbols: catalog?.source === "typescript" ? new Set(catalog.entries.map((e) => e.name)) : undefined,
        generators: generators(program, () => gitRoot(deps.cwd)),
      });
      const broken = blockingDocFindings(found);
      const advice = found.filter((f) => f.advice);
      if (opts.json) deps.out(JSON.stringify(found, null, 2));
      else {
        deps.out(broken.length ? broken.map(formatDocFinding).join("\n") : "Docs: nothing broken.");
        if (advice.length) deps.out(`Advice (never fails the check):\n${advice.map((f) => `- ${formatDocFinding(f)}`).join("\n")}`);
      }
      if (broken.length && opts.strict) setExit(1);
    });
  docs
    .command("find <topic...>")
    .description("Only the doc sections about a topic, with their file and lines; never whole files. For agents: read this instead of a long explainer.")
    .option("--max <n>", "how many sections", "3")
    .option("--list", "only where they are (file, lines, heading)")
    .action((topic: string[], opts: { max: string; list?: boolean }) => {
      const root = gitRoot(deps.cwd);
      const found = findSections(root, loadConfig(root).docs, topic.join(" "), Number(opts.max) || 3);
      if (!found.length) {
        deps.out(`Nothing in the docs matches "${topic.join(" ")}". Try other words, or orchid docs find --list with one word.`);
        return;
      }
      for (const f of found) {
        deps.out(`${f.file}:${f.start}-${f.end} (${f.heading})`);
        if (!opts.list) deps.out(`${f.text.trim()}\n`);
      }
    });
  docs
    .command("gen")
    .description("Rewrite the generated sections (<!-- orchid:generated commands|config|skills -->).")
    .action(() => {
      const root = gitRoot(deps.cwd);
      const changed = regenerate(root, loadConfig(root).docs, generators(program, () => gitRoot(deps.cwd)));
      deps.out(changed.length ? `Regenerated: ${changed.join(", ")}.` : "Every generated section is up to date.");
    });
  docs
    .command("verify <files...>")
    .description("Mark docs as checked against their code today (<!-- orchid:verified YYYY-MM-DD -->). Commit them.")
    .action((files: string[]) => {
      const root = gitRoot(deps.cwd);
      for (const f of files) markVerified(root, path.relative(root, agentPath(deps.env, projectPaths(deps.cwd, deps.env).root, deps.cwd, f)));
      deps.out(`Marked ${files.length} doc(s) verified today.`);
    });
  docs
    .command("size")
    .description("Lines, growth on this branch, the largest doc and staleness. Informational.")
    .option("--base <ref>", "compare with this ref (default: main or master)")
    .action((opts: { base?: string }) => {
      const root = gitRoot(deps.cwd);
      const config = loadConfig(root);
      deps.out(sizeReport(root, config.docs, docAreas(root, config.docs), opts.base));
    });
  docs
    .command("walk")
    .description(`How many reads a fresh agent needs from CLAUDE.md (else README.md) to each doc-map area, following links and backticked paths. Informational.`)
    .action(() => {
      const root = gitRoot(deps.cwd);
      deps.out(walkReport(root, loadConfig(root).docs));
    });
}
