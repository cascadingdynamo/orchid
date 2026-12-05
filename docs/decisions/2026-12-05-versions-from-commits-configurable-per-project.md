---
description: Versions from commits, configurable per project. Marc approved versioning enforcement and asked that it be customizable ("Versions through orchid need to be customizable").
topic: versions commits configurable per project
status: active
---
# 2026-12-05: Versions from commits, configurable per project

Marc approved versioning enforcement and asked that it be customizable ("Versions through
orchid need to be customizable"). It is modelled on the owner's other project's decision 0002 and its
`test:versioning` check, which uses git-cliff with a pre-1.0 rule. Orchid computes versions in
its own code (src/release/), so it adds no dependency.

- **Schemes are templates.** "semver" is `{major}.{minor}.{patch}`, "calver" is
  `{YYYY}.{0M}.{micro}`, and any template of those tokens works. A template that cannot give two
  releases different versions is refused, for example one with date tokens but no `{micro}`, or
  one that mixes date and semver tokens. A bump to a token the scheme lacks raises the lowest one
  it has.
- **Presets plus overrides**: semver (the default), semver-strict, tags-only (the owner's other project's rules)
  and calver. The bump per commit type, the breaking bump, the 0.x rule (`zeroMajor`), the tag
  prefix, prerelease suffix and channels, version files, the changelog's file, format, heading
  and sections, the branch, the gates and milestone proposals can all be overridden.
- **Unlike that project**, the default keeps package.json in step with the tag, because Orchid's own
  package.json carries its version and `orchid --version` prints it. That takes a release
  commit (`chore(release): vX`, which releases nothing). `tags-only` keeps the owner's other project's
  no-commit behaviour.
- **The first release** takes the version the files already hold (when it fits and is not
  0.0.0), so Orchid's own first tag would be v0.1.0, matching package.json.
- **Consistency**: the version files must equal the nearest release tag, and the changelog's
  newest entry the latest final release. `orchid release` refuses while they disagree, and
  the `versioning` standard reports it.
- **Gates**: `release.checks` commands and fresh docs (stale, broken references and generated
  sections; size and orphans do not block). Only the owner can cut a release, and agents
  (ORCHID_ROLE set) are refused.
- **Milestones** only ask, with a confirm question. An approved question runs the same release,
  with the same gates, from the daemon's hourly pass. Nothing is released without that approval.
- **Root options are now positional** (`enablePositionalOptions`), so `orchid release --version
  X` reaches the release command instead of printing Orchid's own version.
- GitHub releases go through a `ReleasePublisher` interface (gh REST), with a fake in tests.
  Tests use real temporary repos and a bare remote.
