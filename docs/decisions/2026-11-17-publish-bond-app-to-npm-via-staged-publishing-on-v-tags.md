---
id: "2026-11-17-publish-bond-app-to-npm-via-staged-publishing-on-v-tags"
title: "Publish bond-app to npm via staged publishing on v*.*.* tags"
status: "accepted"
date: "2026-11-17"
decided_by: "agent:pi/kevin"
accepted_by: "aceptamos la 1"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "commit: 383793a"
  - "file: .github/workflows/release.yml"
  - "branch: ci/staged-release"
  - "head: 383793a"
---


## Context

bond-app needed a repeatable npm release path without sharing 2FA-bypass tokens; bond already uses staged publishing and the user asked to model this repo's workflow on it.

## Decision

Releases of @jmanuelcorral/bond-app go through .github/workflows/release.yml on push of tags v*.*.*: tag must match package.json version; gate is typecheck + unit tests only (integration needs Docker and sandbox repos); the same npm pack .tgz attached to the GitHub release is left in npm staging with 'npm stage publish --access public --provenance' (no 2FA), authenticating with the NPM_TOKEN secret when set and OIDC trusted publishing otherwise; npm is upgraded in-workflow to >= 11.15.0 because staged publishing requires it. A maintainer then approves the stage with 2FA ('npm stage approve <stage-id>' or npmjs.com Staged Packages) to make the version public.

## Rejected alternatives

Direct 'npm publish --provenance' from a maintainer machine (needs 2FA/bypass, artifact may differ from the release asset); plain CI publish without staging (would need a 2FA-exempt token). Rejected in favor of staged publishing, which keeps one artifact and no long-lived bypass.

## Consequences

npmjs must register the repo/workflow as a trusted publisher (or the repo set NPM_TOKEN). Versions are not public until a maintainer approves the stage; the stage-id and approve command are in the job summary.
