---
description: A forge interface: GitHub, GitLab, Gitea and Forgejo. Marc asked about GitLab and "other git sites", approved a forge interface with GitHub first and GitLab after adopt, then approved Gitea/Forgejo...
topic: forge interface github gitlab gitea
status: active
---
# 2026-12-05: A forge interface: GitHub, GitLab, Gitea and Forgejo

Marc asked about GitLab and "other git sites", approved a forge interface with GitHub first
and GitLab after adopt, then approved Gitea/Forgejo (Codeberg) as the third. Bitbucket and
other hosts are later-version items in the roadmap.

- **The host's own CLI, never a stored token.** gh, glab and tea each keep their login, as gh
  always did. glab and tea both have an `api` passthrough, so each adapter is a thin mapping
  of REST calls, the same shape as the gh code. Checked on 2026-12-05: `glab api` (docs.gitlab.com/cli/api)
  takes `-X`, `-f`/`-F`, `--hostname`, and sends fields on GET as query parameters. `tea api`
  (tea v0.15.0, cmd/api.go) prefixes /api/v1/, sends `-f`/`-F` as a JSON body for every method
  (so GET parameters go in the endpoint's query string), and picks the login from tea's shared
  `--login` flag, which Orchid passes only when `forge.login` is set.
- **Detection.** `forge.kind` wins; else the origin remote's host (github, gitlab, codeberg,
  gitea, forgejo in the name). A repository with no remote stays on GitHub, as before. An
  unknown host turns the sync off with a message naming the setting, rather than guessing.
- **`github.repo` keeps its name.** Renaming the section would break every config for a
  cosmetic gain; the docs say it names the repository on any host. The regex now allows
  GitLab subgroups.
- **Missing features turn off, they don't fail.** The Projects board is GitHub-only. GitLab
  child items need GraphQL, so epics use related-issue links; Gitea has neither, so the epic
  gets a comment per task. Gitea labels are set by id, so names are looked up and missing
  labels made. GitLab releases have no prerelease flag, so the name carries it. Release notes
  use each host's compare link.
- **Tests** drive each adapter through a fake CLI runner and check the exact arguments, so no
  test needs glab, tea or the network.
