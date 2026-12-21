import { baseOf } from "../streams/landed.js";
import { execGit } from "../git/daemon-git.js";
import { projectForge, requireForge } from "../forge/forge.js";
import { callerOf, requireOwner } from "../authority/index.js";
import { releaseGates } from "../streams/merge.js";
import path from "node:path";
import type { Command } from "commander";
import { loadConfig, type OrchidConfig } from "../config.js";
import { blockingDocFindings, checkDocs } from "../docs/docs.js";
import type { Project } from "../ledger/project.js";
import { checkVersioning, planRelease, runRelease, type IssueRef, type ReleaseOverride } from "../release/release.js";
import { scopeProblem } from "../release/scope.js";
import { completeReleases, pendingByPr, pendingReleases, releaseInFlight } from "../release/through-pr.js";
import { BUMPS } from "../release/version.js";
import { loadCatalog } from "../reuse/catalog.js";
import { realShell, shellGit, type Shell } from "../update/update.js";
import type { CliDeps } from "./app.js";
import { commandPaths, configKeys, generators } from "./docs.js";
import { userOmitList } from "../release/omit.js";
import { fromGit } from "../git/reported-path.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  openReadOnly: () => Project | undefined;
  json: (value: unknown) => void;
  setExit: (code: number) => void;
}

function gitRoot(cwd: string): string {
  try {
    return fromGit(execGit(["-C", cwd, "rev-parse", "--show-toplevel"], { cwd: cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return cwd;
  }
}

/** Issues of tasks finished since the last release (the ledger knows their titles). */
function finishedIssues(project: Project | undefined, shell: Shell, root: string, since?: string): IssueRef[] {
  // A date git can't give stops the release, never "every done task" in its notes (#364).
  const date = since ? shellGit(shell, ["log", "-1", "--format=%cI", since], root) : undefined;
  if (date?.ok === false) throw new Error(`Orchid could not read when ${since} was made, so it can't tell which issues this release closes: ${date.why}`);
  const after = date?.out.trim() ?? "";
  return (project?.ledger.listTasks() ?? [])
    .filter((t) => t.issue && t.status === "done" && (!after || t.updated_at > new Date(after).toISOString()))
    .map((t) => ({ number: t.issue!, title: t.title }));
}

/** The release gate's doc check: correctness findings only, never advice (#140). */
export function releaseDocProblems(program: Command, root: string, config: OrchidConfig) {
  const catalog = loadCatalog(path.join(root, ".orchid"));
  return blockingDocFindings(checkDocs(root, config.docs, {
    base: baseOf(config),
    commands: new Set(commandPaths(program).map((c) => c.path)),
    configKeys: configKeys(),
    symbols: catalog?.source === "typescript" ? new Set(catalog.entries.map((e) => e.name)) : undefined,
    generators: generators(program, () => root),
  })).map((f) => ({ file: f.file, message: f.message }));
}

function override(opts: { version?: string; bump?: string; pre?: string }): ReleaseOverride {
  if (opts.bump && (!BUMPS.includes(opts.bump as never) || opts.bump === "none")) throw new Error("--bump is major, minor or patch.");
  if (opts.version && opts.bump) throw new Error("--version and --bump both choose the version: give one.");
  if (opts.version && opts.pre) throw new Error("--version already carries any prerelease suffix; drop --pre.");
  return { version: opts.version, bump: opts.bump as ReleaseOverride["bump"], pre: opts.pre };
}

/** `orchid release` (gated on forge CI where PRs are required), `orchid release next` and `orchid release check`. */
export function registerReleaseCommands(program: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const shell = deps.shell ?? realShell;
  const release = program.command("release").description("Versions from Conventional Commits: preview, consistency check, and cutting a release.");

  release
    .command("cut", { isDefault: true })
    .description("Release: compute the version, run the checks, write the version files and changelog, tag, push and publish the GitHub release. Where main is protected, the version commit lands through a release PR and is tagged once it merges.")
    .option("--version <version>", "release exactly this version (it must fit the scheme and be newer)")
    .option("--bump <bump>", "force major, minor or patch whatever the commits say")
    .option("--pre <channel>", "a prerelease on this channel (release.prerelease.channels)")
    .option("--dry-run", "compute and run the checks; change nothing")
    .option("--no-push", "commit and tag locally only (no push, no GitHub release)")
    .action(async (opts: { version?: string; bump?: string; pre?: string; dryRun?: boolean; push: boolean }) => {
      if (!opts.dryRun) requireOwner(callerOf(deps), "release");
      const root = gitRoot(deps.cwd);
      const config = loadConfig(root);
      if (!config.release.enabled) throw new Error("Versioning is off for this project (release.enabled is false). Set it to true in orchid.config.json to cut releases; orchid release next previews what one would be.");
      const rc = { ...config.release, push: config.release.push && opts.push !== false };
      const repo = config.github?.repo;
      // A ledger that cannot be opened may hold both required work and a pending release.
      const project = opts.dryRun ? ctx.openReadOnly() : ctx.open();
      const ledger = project?.ledger;
      const waiting = ledger && !opts.dryRun ? releaseInFlight(ledger) : undefined;
      if (ledger && waiting) {
        // A release already waits on its PR: move it on now (the owner's run is their yes) instead of starting another.
        const forge = deps.ci && deps.pulls ? undefined : requireForge(root, config);
        await completeReleases({ ledger, root, shell, config, pulls: deps.pulls ?? forge!.pulls(), ci: deps.ci ?? forge!.ci(), publisher: deps.releases ?? projectForge(root, config)?.releases() });
        const current = pendingByPr(pendingReleases(ledger), waiting.pr);
        // Report all open requirements to the owner even while a different check (such as CI) is pending.
        if (current?.status === "open" || current?.status === "merged") {
          const problem = scopeProblem({ root, config: rc, roadmap: config.roadmap, ledger }, current.tag, current.headSha);
          if (problem) throw new Error(problem);
        }
        return deps.out(current?.said ?? `Release ${waiting.tag} waits on PR #${waiting.pr}.`);
      }
      const prev = planRelease({ root, config: rc, shell, override: override(opts), omit: [] }).previous;
      const r = await runRelease({
        root,
        config: rc,
        shell,
        override: override(opts),
        repo,
        roadmap: config.roadmap,
        issues: finishedIssues(project, shell, root, prev?.tag),
        viaOrchid: config.attribution.orchid,
        setup: config.worktreeSetup,
        compare: projectForge(root, config)?.compareUrl,
        omit: userOmitList(deps.env),
        publisher: deps.releases ?? projectForge(root, config)?.releases(),
        docs: () => releaseDocProblems(program, root, config),
        ...releaseGates(root, config, () => {
          const forge = deps.ci && deps.pulls ? undefined : requireForge(root, config);
          return { pulls: deps.pulls ?? forge!.pulls(), ci: deps.ci ?? forge!.ci() };
        }),
        ledger,
        dryRun: opts.dryRun,
        now: deps.now?.(),
        log: deps.out,
      });
      if (r.plan.version === "none") return deps.out(r.steps.join("\n"));
      if (opts.dryRun) deps.out(`\nDry run: would release ${r.plan.tag}${r.plan.prerelease ? " (prerelease)" : ""}. Notes:\n\n${r.plan.notes}`);
      else if (!r.released && !r.pr) ctx.setExit(1);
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
      const plan = planRelease({ root, config: config.release, shell, override: override(opts), repo: config.github?.repo, now: deps.now?.(), omit: userOmitList(deps.env) });
      const problem = plan.tag && scopeProblem({ root, config: config.release, roadmap: config.roadmap, ledger: ctx.openReadOnly()?.ledger, dryRun: true }, plan.tag);
      if (opts.json) return ctx.json(problem ? { ...plan, scopeProblem: problem } : plan);
      if (plan.version === "none") return deps.out(`none: ${plan.reason}`);
      deps.out(`${plan.tag} (${plan.bump}${plan.previous ? ` from ${plan.previous.tag}` : ", first release"}${plan.prerelease ? ", prerelease" : ""})`);
      if (plan.skipped.length) deps.out(`Not Conventional Commits, so not counted:\n${plan.skipped.map((s) => `  ${s}`).join("\n")}`);
      if (problem) deps.out(problem);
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
