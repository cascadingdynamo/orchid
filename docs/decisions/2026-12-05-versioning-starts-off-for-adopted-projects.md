---
description: Versioning starts off for adopted projects. Marc: "Versioning from adopting probably should be off.
topic: versioning starts off adopted projects
status: active
---
# 2026-12-05: Versioning starts off for adopted projects

Marc: "Versioning from adopting probably should be off. New projects are fine for on by
default." An existing project already has its own way of releasing, and Orchid cutting tags
and changelog entries beside it would clash. `release.enabled` (default true) turns versioning
off: `orchid release` refuses, milestones don't propose releases, and the versioning standard
is skipped. `release next` and `release check` still answer, so the owner can preview before
switching it on. `orchid adopt` drafts `enabled: false` with the preset it would have picked,
and leaves `versioning` out of the standards.
