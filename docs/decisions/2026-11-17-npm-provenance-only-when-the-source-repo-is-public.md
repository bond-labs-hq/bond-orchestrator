---
id: "2026-11-17-npm-provenance-only-when-the-source-repo-is-public"
title: "npm provenance only when the source repo is public"
status: "accepted"
date: "2026-11-17"
decided_by: "agent:pi/kevin"
accepted_by: "aceptamos la 1"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "file: .github/workflows/release.yml"
  - "branch: ci/staged-release"
  - "head: 3860576"
---


## Context

The first release run failed at staging with 'E422 ... Unsupported GitHub Actions source repository visibility: private': sigstore/npm only support provenance from public GitHub Actions source repos and bond-app is private.

## Decision

The release workflow passes --provenance to 'npm stage publish' only when the source repository is public (checked via github.event.repository.private into a REPO_PRIVATE env var; the flag is built in the script and the chosen path is logged). While bond-app is private, npm releases ship without SLSA attestations; making the repo public restores provenance automatically with no workflow change.

## Rejected alternatives

Publishing with --provenance and tolerating the failure (breaks every release while private); flipping the repo public (not this task's call).

## Consequences

Packages published while the repo is private have no provenance attestations (supply-chain checkers will see none); the workflow logs which path it took. Alternative considered: make the repo public just for attestations — rejected as out of scope for this fix.
