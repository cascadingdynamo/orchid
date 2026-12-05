import { projectForge, requireForge } from "../forge/forge.js";
import { ciNotGreen, prRequired } from "../streams/merge.js";
import { execFileSync } from "node:child_process";
import path from "node:path";
import type { Command } from "commander";
import { loadConfig, type OrchidConfig } from "../config.js";
import { checkDocs } from "../docs/docs.js";
import type { Project } from "../ledger/project.js";
import { checkVersioning, planRelease, runRelease, type IssueRef, type ReleaseOverride } from "../release/release.js";
import { BUMPS } from "../release/version.js";
import { loadCatalog } from "../reuse/catalog.js";
import { realShell, type Shell } from "../update/update.js";
import type { CliDeps } from "./app.js";
import { commandPaths, configKeys, generators } from "./docs.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  json: (value: unknown) => void;
  setExit: (code: number) => void;
}

function gitRoot(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return cwd;
  }
}

/** Issues of tasks finished since the last release (the ledger knows their titles). */
function finishedIssues(ctx: Ctx, shell: Shell, root: string, since?: string): IssueRef[] {
  try {
    const p = ctx.open();
    const after = since ? shell.run("git", ["log", "-1", "--format=%cI", since], root).stdout.trim() : "";
    return p.ledger
      .listTasks()
      .filter((t) => t.issue && t.status === "done" && (!after || t.updated_at > new Date(after).toISOString()))
      .map((t) => ({ number: t.issue!, title: t.title }));
  } catch {
    return [];
  }
}

/** The release gate's doc check: staleness, broken references and generated sections, not size or orphans. */
export function releaseDocProblems(program: Command, root: string, config: OrchidConfig) {
  const catalog = loadCatalog(path.join(root, ".orchid"));
  return checkDocs(root, config.docs, {
    commands: new Set(commandPaths(program).map((c) => c.path)),
    configKeys: configKeys(),
    symbols: catalog?.source === "typescript" ? new Set(catalog.entries.map((e) => e.name)) : undefined,
    generators: generators(program, () => root),
  })
    .filter((f) => f.check === "stale" || f.check === "reference" || f.check === "generated")
    .map((f) => ({ file: f.file, message: f.message }));
}

/**
 * Where streams land through PRs, a release also needs green CI on the forge for the commit it
 * cuts from (ADR #47): the release branch's required checks, all passed on that exact commit.
 */
function releaseCi(deps: CliDeps, root: string, config: OrchidConfig): ((sha: string) => Promise<string | undefined>) | undefined {
  if (!prRequired(root, config).on) return undefined;
  return async (sha) => {
    const forge = deps.ci && deps.pulls ? undefined : requireForge(root, config);
    return ciNotGreen({ pulls: deps.pulls ?? forge!.pulls(), ci: deps.ci ?? forge!.ci(), config }, config.release.branch, sha);
  };
}

function override(opts: { version?: string; bump?: string; pre?: string }): ReleaseOverride {
  if (opts.bump && (!BUMPS.includes(opts.bump as never) || opts.bump === "none")) throw new Error("--bump is major, minor or patch.");
  if (opts.version && opts.bump) throw new Error("--version and --bump both choose the version: give one.");
  if (opts.version && opts.pre) throw new Error("--version already carries any prerelease suffix; drop --pre.");
  return { version: opts.version, bump: opts.bump as ReleaseOverride["bump"], pre: opts.pre };
}

/** `orchid release`, `orchid release next` and `orchid release check`. */
export function registerReleaseCommands(program: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const shell = deps.shell ?? realShell;
  const release = program.command("release").description("Versions from Conventional Commits: preview, consistency check, and cutting a release.");

  release
    .command("cut", { isDefault: true })
    .description("Release: compute the version, run the checks, write the version files and changelog, tag, push and publish the GitHub release.")
    .option("--version <version>", "release exactly this version (it must fit the scheme and be newer)")
    .option("--bump <bump>", "force major, minor or patch whatever the commits say")
    .option("--pre <channel>", "a prerelease on this channel (release.prerelease.channels)")
    .option("--dry-run", "compute and run the checks; change nothing")
    .option("--no-push", "commit and tag locally only (no push, no GitHub release)")
    .action(async (opts: { version?: string; bump?: string; pre?: string; dryRun?: boolean; push: boolean }) => {
      if (deps.env.ORCHID_ROLE && !opts.dryRun) throw new Error("Agents do not cut releases. Ask the owner, or preview with orchid release next.");
      const root = gitRoot(deps.cwd);
      const config = loadConfig(root);
      if (!config.release.enabled) throw new Error("Versioning is off for this project (release.enabled is false). Set it to true in orchid.config.json to cut releases; orchid release next previews what one would be.");
      const rc = { ...config.release, push: config.release.push && opts.push !== false };
      const repo = config.github?.repo;
      const prev = planRelease({ root, config: rc, shell, override: override(opts) }).previous;
      const r = await runRelease({
        root,
        config: rc,
        shell,
        override: override(opts),
        repo,
        issues: finishedIssues(ctx, shell, root, prev?.tag),
        compare: projectForge(root, config)?.compareUrl,
        publisher: deps.releases ?? projectForge(root, config)?.releases(),
        docs: () => releaseDocProblems(program, root, config),
        ci: releaseCi(deps, root, config),
        landsThroughPr: prRequired(root, config).on,
        dryRun: opts.dryRun,
        now: deps.now?.(),
        log: deps.out,
      });
      if (r.plan.version === "none") return deps.out(r.steps.join("\n"));
      if (opts.dryRun) deps.out(`\nDry run: would release ${r.plan.tag}${r.plan.prerelease ? " (prerelease)" : ""}. Notes:\n\n${r.plan.notes}`);
      else if (!r.released) ctx.setExit(1);
      else if (!rc.publish || !repo) deps.out(`Released ${r.plan.tag}.${rc.push && rc.publish && !repo ? " Set github.repo to publish a release on your forge." : ""}`);
    });

  release
    .command("next")
    .description("The version this branch would release, and its notes. Changes nothing.")
    .option("--version <version>")
    .option("--bump <bump>")
    .option("--pre <channel>")
    .option("--json", "print JSON")
    .action((opts: { version?: string; bump?: string; pre?: string; json?: boolean }) => {
      const root = gitRoot(deps.cwd);
      const config = loadConfig(root);
      const plan = planRelease({ root, config: config.release, shell, override: override(opts), repo: config.github?.repo, now: deps.now?.() });
      if (opts.json) return ctx.json(plan);
      if (plan.version === "none") return deps.out(`none: ${plan.reason}`);
      deps.out(`${plan.tag} (${plan.bump}${plan.previous ? ` from ${plan.previous.tag}` : ", first release"}${plan.prerelease ? ", prerelease" : ""})`);
      if (plan.skipped.length) deps.out(`Not Conventional Commits, so not counted:\n${plan.skipped.map((s) => `  ${s}`).join("\n")}`);
      deps.out(`\n${plan.notes}`);
    });

  release
    .command("check")
    .description("Do the version files, the latest release tag and the changelog agree?")
    .option("--strict", "exit 1 on any finding (for CI)")
    .action((opts: { strict?: boolean }) => {
      const root = gitRoot(deps.cwd);
      const found = checkVersioning({ root, config: loadConfig(root).release, shell });
      deps.out(found.length ? found.map((f) => `versioning: ${f}`).join("\n") : "Versioning: the version files, tag and changelog agree.");
      if (found.length && opts.strict) ctx.setExit(1);
    });
}
