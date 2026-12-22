# Versions and releases

<!-- orchid:description Versions from commits: presets, settings, orchid release, changelogs and milestone releases. -->

Version numbers come from Conventional Commits and are never typed by hand. Every part of it
can be set per project, in the `release` block of `orchid.config.json`: you pick a preset and
override any key.

```json
{ "release": { "preset": "semver", "checks": ["npm test"] } }
```

## Commands

- `orchid release next` prints the version this branch would release, any outstanding
  commitments and the notes. It changes nothing, and agents can run it.
- `orchid release check` reports where the version files, the latest release tag and the
  changelog disagree. Add `--strict` in CI. Turning on the `versioning` standard makes
  `orchid standards` run the same check.
- `orchid release` cuts the release. In order, it:
  1. refuses unless the checkout is on `release.branch`, the tree is clean and the branch is up to date with the remote;
  2. refuses if the version is already inconsistent;
  3. computes the version and checks its [required work](#release-commitments);
  4. refuses with broken docs (`release.requireFreshDocs`; correctness findings in tracked docs only, not advice or working notes) or a failing `release.checks` command.
     The checks run on the tree as the release commit will hold it, in a temporary worktree of
     the commit being released (an `orchid-release-*` folder in Orchid's own scratch folder, which agents cannot reach) with the
     new version and changelog written in. Your checkout is never changed by the checks, so a
     running Orchid never sees an unreleased version. A test that compares two version files
     therefore fails here, before any commit, tag or PR. The worktree gets your checkout's
     `node_modules` as a link; a project without one runs its `worktreeSetup` commands there
     first. A release through a PR runs the checks in the worktree it makes the release commit
     in. If a run is killed, the next release of the same project removes the worktree it left
     behind (another project's is left for that project's next release). A killed run's folder
     with no worktree in it yet goes once it is an hour old, and a link in the temp folder named
     like one is never followed;
  5. where streams land through PRs, refuses unless the required CI checks all passed on the
     forge for this exact commit, naming the failed, running or unreported ones (see
     [Landing streams on main](merging.md));
  6. writes the version files and the changelog and makes the release commit;
  7. tags, pushes the branch and the tag, and creates the GitHub release. Where streams land
     through PRs it never pushes a commit to the branch. A release that writes files puts its
     commit on `release/<tag>`, opens a PR (`release: <tag>`, with the changelog section) and
     stops there. A release PR never carries the `orchid: not ready to land` label, so every CI
     job runs on it ([Costly checks wait for a landing candidate](merging.md#costly-checks-wait-for-a-landing-candidate)).
     Orchid merges that PR once the required checks are green on it, then tags the
     release commit on main, pushes only the tag and publishes the release (see
     [Releases through a PR](#releases-through-a-pr)). A release that writes no files tags the
     green commit and pushes only the tag.

  Only the owner runs it. Agents get a refusal.
  - `--version 1.4.0` releases exactly that version. It must fit the scheme and be newer than the last release.
  - `--bump major|minor|patch` overrides what the commits say.
  - `--pre beta` cuts a prerelease on a channel.
  - `--dry-run` computes and runs the checks but changes nothing. An agent's dry run stops at
    the checks: they are project code, which never runs in Orchid's daemon.
  - `--no-push` commits and tags locally only.

## Release commitments

As the owner, put one marked list near the top of your roadmap, before the first phase.
Use the file named by `roadmap` in `orchid.config.json`, normally `ROADMAP.md`. Keep decisions
current by replacing a line in place. Keep the reasons and history in decision records.
Projects without the list can release as before.

```md
<!-- orchid:release -->
**Release v0.5.1**

- Required G1 — Read the export file
- Required #34 — Keep the page order
- Optional G5 — Show a preview
- Deferred G2 — v0.5.2
- Changed G3 — Export plain text only
- Withdrawn G4 — The old format was retired
<!-- /orchid:release -->
```

Use the **exact tag** including its prefix. Add another `**Release <tag>**` group inside
the same markers for another version. Each line names a task ID from `orchid task list`
or a linked issue number. Tasks keep their phase milestones. Local tasks work without
a forge, and the same checks apply with GitHub, GitLab and Gitea.

Run `orchid release next` to see what remains. The JSON preview includes `scopeProblem`
when work is outstanding. `orchid release` lists every open requirement for its tag
and stops before committing or tagging. It counts work landed or verified on the default
branch. When a landing commit is known, it must be part of the commit you are releasing.
Work that landed later, a dropped task or a build still on its branch stays open. Optional work and
requirements for other tags can wait.

To release early, replace each remaining `Required` line with your decision. Give a
destination for `Deferred`, the new agreement for `Changed` or a reason for `Withdrawn`.
An exact release tag as the destination also makes the item required for that tag.
Deferrals can point to releases in any order. They cannot lead back to the same item
in the same release.
If work landed before this checkout had a matching task, use `- Done G1 — <commit>`
with the full commit ID. Orchid checks that the commit is in the release history.
This cannot mark a task complete or override a known open task.

When a session reads the plan or a release is attempted, the project's ledger remembers
the required IDs. Deleting a line or switching it to `Optional` cannot silently remove a
known requirement. Commit the list and its decisions so a fresh checkout can read them too.
After shipping, remove the delivered group and retain any outstanding work under its
destination. `orchid roadmap render --write` preserves the marked list.

## Releases through a PR

Where main takes changes only through a PR, the release commit lands like any stream. The
daemon's land pass (every 5 minutes) moves the release PR on:

- Red or running checks: it waits, and says so once.
- Orchid checks the current commitments again before merging and before tagging. A
  reopened requirement holds the release even after CI passes.
- Green: it merges the PR, pinned to the release commit. Your yes for the release covers it.
- Merged: it tags the release commit on main (after a squash merge, the commit the forge says
  the merge made), pushes only the tag, publishes the release, posts once, and cleans up the `release/<tag>` branch.
- Main here past the forge's main: it waits, and says which commits are ahead. The release is cut
  only from a commit on the forge's main and tagged only on one
  ([Where main really is](authority.md#where-main-really-is)).
- Closed without merging: the release is cancelled, said once. Run `orchid release` again to
  start over.
- Left by a run that stopped (an open PR, or a pushed `release/<tag>` branch with no PR): the
  next `orchid release` takes it over only when its head is the release commit Orchid would make,
  the same files on the same main, with that one parent. Otherwise it says how the head differs
  (an older main, a parent not on main, other files) and to close the PR or delete the branch. A
  head with no parent or more than one parent is refused the same way. If it could not fetch the
  branch to compare, it says to rerun once the remote is reachable; if it fetched the branch but
  could not read the head, it says so and to rerun, since the branch may have moved.

The pending release is kept in the ledger, so a restart picks up where it stopped. Only one
release waits at a time. Running `orchid release` while one waits moves that one on now
instead of starting another. Why: [the decision](../decisions/2026-12-05-releases-land-through-a-pr-when-main-is-protected.md).

## Presets

| preset | what it does |
|---|---|
| `semver` (default) | `{major}.{minor}.{patch}`. The version lives in package.json, pyproject.toml or Cargo.toml (whichever exist) and in the tag `v1.2.3`. |
| `semver-strict` | Like `semver`, but breaking changes bump the major number even at 0.x. |
| `tags-only` | The tag is the only version and files stay untouched. Prereleases are numbers only (`0.4.0-3`). |
| `calver` | `{YYYY}.{0M}.{micro}`, such as 2026.12.0 and then 2026.12.1, with no tag prefix. Any releasing commit releases. |

## Settings

| key | default (semver) | meaning |
|---|---|---|
| `enabled` | `true` | Versioning on or off. New projects start on; `orchid adopt` drafts it off, because an existing project already releases its own way. Off means no `orchid release`, no milestone proposals and no versioning standard; `release next` and `release check` still answer. |
| `scheme` | `"semver"` | `"semver"`, `"calver"`, or a template. Semver tokens are `{major}` `{minor}` `{patch}`. Date tokens are `{YYYY}` `{YY}` `{MM}` `{0M}` `{DD}` `{0D}` `{WW}`, and `{micro}` is a counter within the period. Examples: `"{major}.{minor}"`, `"{YY}.{MM}.{micro}"`. |
| `types` | feat: minor, fix and perf: patch | The bump for each commit type. Types not listed release nothing, so docs, test, chore and refactor alone make no release. |
| `breaking` | `"major"` | The bump for `feat!:` or a `BREAKING CHANGE:` footer. |
| `zeroMajor` | `"minor"` | While the major number is 0, a major bump becomes this. |
| `initial` | `"0.1.0"` | The first version when there is no tag and the files hold none (or hold 0.0.0). |
| `tagPrefix` | `"v"` | The text before the version in a tag. |
| `prerelease` | `{"suffix": "-{channel}.{n}", "channels": ["alpha", "beta", "rc"]}` | How `--pre` versions look, and which channels it accepts. An empty list turns prereleases off. |
| `githubPrerelease` | `"auto"` | Mark GitHub releases as prereleases: `auto` (for a channel or 0.x), `always` or `never`. |
| `files` | `"auto"` | The files that hold the version; the release commit writes the new version into every one. `auto` is package.json, package-lock.json, pyproject.toml and Cargo.toml, where they exist. A list replaces `auto`, so name all of them, for example `["package.json", "package-lock.json", "plugin/.claude-plugin/plugin.json"]`. Each is a path (a JSON top-level `version`, or a TOML `version = "..."`) or `{"path": "VERSION", "pattern": "(\\S+)"}` with a capture group. In package-lock.json and npm-shrinkwrap.json both the top-level `version` and `packages[""].version` are written. `[]` keeps the version in tags only. |
| `changelog` | CHANGELOG.md, grouped | `false` turns the changelog off. Otherwise `file`, `format` (`grouped` or `flat`), `heading` (`{version}`, `{tag}`, `{date}`), `sections` (commit type to title, in order, with `breaking` for breaking changes) and `hashes`. Prereleases update no changelog. |
| `branch`, `remote` | `main`, `origin` | Where releases are cut from and pushed to. Without `main`, the base branch streams land on ([Merging](merging.md#required-checks)). |
| `push`, `publish` | `true` | Push the commit and tag. Create the GitHub release (needs `github.repo` and `gh`). |
| `checks` | `[]` (node preset: `npm test`) | Commands that must pass first. |
| `requireFreshDocs` | `true` | No release while `orchid docs check` finds a correctness problem: broken references, out-of-date generated sections, decision topics, missing descriptions, in tracked docs. Advice (staleness, size, orphans) and anything in untracked working notes (`docs.notes`: plans, stream notes) never block: the release judges the committed tree. |
| `proposeOnMilestone` | `true` | When every task in a milestone has landed on main (or was dropped), ask the owner whether to release. |
| `commitMessage` | `"chore(release): {tag}"` | The release commit. `chore` releases nothing, so it never triggers another release. |

## Notes and changelog

The release notes hold the changelog section and the closed issues, and with `github.repo` set
they end with a compare link. Closed issues come from issue numbers named in the commits
(`#12`, `Closes #12`) and from the issues of tasks finished since the last release.

### Names the notes leave out

Commit titles are permanent, so a title that names something you would rather not publish, such
as another project of yours, would otherwise reach every changelog and release. List those names
in the release file of Orchid's user folder, `~/.config/orchid/release.json` (`$XDG_CONFIG_HOME/orchid`,
or `%APPDATA%\orchid` on Windows), next to the `.env` secrets file.

```json
{ "changelog": { "omit": ["acme", "acme[- ]?cloud"] } }
```

Each entry is a word or a regular expression, matched case-insensitively on whole words. Where one
matches in a commit title, a scope or a closed issue's title, the changelog entry, the GitHub release
notes and the release PR body say "another project" instead; the entry itself stays. The list
applies to every project released from this machine. It lives outside every repository on purpose:
a list in `orchid.config.json` would publish the very names it hides. A bad regular expression stops
`orchid release` and `orchid release next` with a message naming the file and the entry.

## Milestones

When the last task of a milestone has landed on main (or was dropped), the supervisor computes
the next version. It waits for that tag's required commitments before asking you whether to
release. Nothing happens until
the owner approves. On approval the daemon runs the same release, with the same gates, and posts
the result. A refusal or a failed gate is reported and nothing is published. Turn this off with
`"proposeOnMilestone": false`.
