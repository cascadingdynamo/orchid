---
description: Updates follow release tags, offered on Discord. Approved by Marc: a daily check for a new release, a Discord notice with an Update button, never automatic, and npm installs supported.
topic: updates follow release tags offered
status: active
---
# 2026-12-05: Updates follow release tags, offered on Discord

Approved by Marc: a daily check for a new release, a Discord notice with an Update button,
never automatic, and npm installs supported.

- **Tags, not main.** `orchid update` defaults to the newest `v*` tag on the remote
  (`git ls-remote --tags --refs`), falling back to origin/main when there are none. Following
  main would ship unreleased work to every user.
- **Two install kinds.** A git checkout fetches the tag and fast-forwards as before. An npm
  install (no `.git` in Orchid's root) reinstalls with `npm install -g github:…#<tag>`,
  smoke-tests the new version, and reinstalls the previous version on failure.
- **The check** runs hourly but hits the network at most once a day (a cache file next to the
  job queue). It is on only under `orchid supervise` (`checkUpdates`), so no test reaches the
  network. The offer is a confirm question tagged with the tag, so each release is asked once;
  pressing Update writes a requested update that the keeper applies at a task boundary.
