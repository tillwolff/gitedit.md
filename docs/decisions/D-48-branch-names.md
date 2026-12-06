# D-48: Every branch is named increment/<topic>

Status: Accepted · Date: 2026-12-05 · Amends: D-47 (the hotfix branch name)

## Context

Branches were named freely (`feature/...`, `claude/...`, `hotfix/...`). The product owner wants one prefix for every
branch that is not one of the long-lived branches of D-41 and D-47 (`develop`, `beta`, `stable`), so the branch list
reads the same whoever made a branch, a person or Claude. A GitHub ruleset with "Restrict creations" lets only its
bypass actors create a branch whose name it targets, and its targets can exclude name patterns. Claude cloud sessions push with the owner's GitHub account and may push to any branch name; their
default names start with `claude/`.

## Decision

- Every branch other than `develop`, `beta` and `stable` is named `increment/<topic>`. A hotfix (D-47) is
  `increment/hotfix/<topic>`; the Release branch guard and the Release PR checks accept it instead of `hotfix/*`.
- A branch ruleset ("Branch names: increment/ only") targets all branches except `develop`, `beta`, `stable`,
  `increment/**`, `increment/**/*`, `dependabot/**` and `dependabot/**/*` (GitHub's `**` stops at a `/`, so the
  `/**/*` patterns are needed for names with more than one `/`), with "Restrict creations" and no bypass, not even the
  owner's: Claude pushes as the owner, so an owner bypass would let Claude's branches through.
- Dependabot is exempt because GitHub fixes its `dependabot/...` prefix.
- CLAUDE.md tells Claude to create and push `increment/<topic>` even when its session suggests another name.

## Consequences

- Pushing a new branch with another name fails, from the command line, from Claude and from GitHub's web interface
  (which suggests names like `<user>-patch-1`); rename it to `increment/<topic>` and push again.
- Branches that existed before the ruleset keep working until they are merged and deleted.
- Rulesets do not reach forks, and pull requests into `develop` run no workflows (D-47), so contributors' branch names
  are a convention only (CONTRIBUTING.md).
