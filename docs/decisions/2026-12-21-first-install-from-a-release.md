---
description: Check for mixed Windows and Linux installations before Node runs, use the tagged install for first setup and explain the optional Discord connection.
topic: WSL2 first install release tags Discord setup
areas: README.md, src/setup/doctor.ts, src/cli/app.ts, docs/guide/setup.md, docs/guide/discord.md, docs/guide/testing-journeys.md
status: active
---
# 2026-12-21 — First install from a release

A Windows npm launcher can fail before any Orchid code runs (#551). The README checks the
first command on the shell path with builtins alone. That works with no Node, no download
and no change to npm's platform-specific launchers. When Orchid does start, a single doctor
step also checks the running tools and the project folders on WSL. The warnings preserve
owner choice. Custom drive mount points can escape the default drive-name check.

The [WSL settings](https://learn.microsoft.com/en-us/windows/wsl/wsl-config#interop-settings)
explain why a Windows installation is visible. [Claude Code setup](https://code.claude.com/docs/en/setup#install-in-wsl)
calls for the Linux installer inside WSL. The shell fixture exercises both path orders.
The [fresh distribution journey](../guide/testing-journeys.md#first-install-on-wsl2) still
needs a real WSL2 host.

The README and doctor use [npm's semver selector](https://docs.npmjs.com/cli/v11/commands/npm-install/)
for the highest versioned tag (#560). Orchid tags releases like `v0.6.4` and uses the GitHub
pre-release flag until v1. That flag leaves the tag's version unchanged. A local install in
an empty prefix selected 0.6.4. The release list includes pre-releases. A link to GitHub's
latest stable release would leave first-time users without a release to install.

The Discord guide puts the cost and data sent before the setup steps (#569, #570). Setup
already writes one private file and supervision reads it. A second shell sourcing step
would suggest keeping two copies of a bot secret. The time estimate is guidance for a first
setup, based on the existing wizard and [Community requirements](https://support.discord.com/hc/en-us/articles/360047132851-Enabling-Your-Community-Server).
