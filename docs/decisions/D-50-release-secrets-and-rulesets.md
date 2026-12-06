# D-50: Release secrets stay away from unreleased code, and no one rewrites the release branches

Status: Accepted · Date: 2026-12-06 · Amends: D-47 (the deploy key, the merge back, the Railway CLI, the rulesets)

## Context

The repository is public, so pull requests into `develop` may now come from anyone. `develop` has no required review
and no checks (D-47: pull requests into `develop` run no GitHub Actions), and whatever is merged there runs in the
next release. A security review of the workflows and the repository settings found:

- The Release workflow's merge of `stable` back into `develop` ran `develop`'s own `scripts/release-commit.mjs` in the
  job that had the release deploy key loaded. Code merged into `develop` after the last beta, which no release had
  shipped yet, could read the key, and the key may push to `stable`, `beta` and `develop` without a pull request.
- The deploy key's ruleset bypass also covered deleting and force-pushing `develop`, `beta` and `stable` and moving or
  deleting release tags, which no workflow needs. The owner's bypass of the pull request rule on `develop` was set to
  "always", so anything signed in as the owner (a CLI, a desktop git client, an agent) could push to `develop` without a
  pull request.
- The Railway CLI was installed with `npm install --global @railway/cli@<version>` in the jobs that hold the Railway
  token: the version was pinned, its dependencies were not.

## Decision

- **No unreleased code runs in a release, and the deploy key only meets git.** The merge back (`merge-back.yml`, called
  by `release.yml` for `beta` and `develop`) runs in two jobs. The merge job checks out the branch and, next to it,
  the released commit; it merges with git and writes the release notes with the released `scripts/release-commit.mjs`,
  pointed at the branch's checkout by `GITEDIT_REPO_ROOT`, without any secret, and hands the merge on as a git bundle
  (by artifact id). The push job, in the `production` environment, has the key and runs only git: it takes the
  branch's tip from its own checkout, not from the merge job, and pushes the merge only if it is a merge of that tip
  and the released commit, with the expected message, whose files are exactly those of git's own merge of the two
  (`git merge-tree`), except the release notes. Those are written and checked by the released scripts, and the
  website build only ever reads them through its strict parser. The release commit and tag jobs keep the key,
  because they only run `stable`'s code, which the owner released.
- **No one deletes or force-pushes `develop`, `beta` or `stable`, and no one moves or deletes a `v*` tag.** Those rules
  sit in rulesets without any bypass ("develop, beta and stable: no deletion or force push", "Tags: no update or
  deletion"). The rulesets the deploy key bypasses keep only what the workflow needs: pushes without a pull request and
  creating release tags. To undo a ruleset for an emergency, the owner sets it to Disabled and back.
- **The owner's bypass of the pull request rule is "for pull requests only".** Everything reaches `develop`, `beta`
  and `stable` through a pull request; a push by hand to one of them needs that ruleset set to Disabled for the push.
- **The Railway CLI comes from `.railway`'s lockfile** (`.github/actions/railway-cli`, which sets `RAILWAY_CLI`), like
  the Railway IaC package: the npm package, its dependencies and its install script are pinned by the lockfile. Its
  install script still downloads the CLI binary of that version from Railway's GitHub release.
- **Actions must be pinned to a full commit SHA** (repository setting), as every workflow already was.

## Consequences

- A malicious change merged into `develop` can no longer take the deploy key, plant cache entries or run at all in a
  production release, and a stolen deploy key can add commits and release tags but not destroy history. It still runs
  with the Railway token in the next beta's jobs (a beta ships `develop`), so the owner reads every pull request into
  `develop` from someone else, above all changes to `scripts/`, `.github/`, `package.json`, the lockfiles and
  `patches/`, and the `develop` into `beta` diff before merging it.
- `GITEDIT_REPO_ROOT` (`scripts/lib/run.mjs`) points the release scripts at another checkout; the merge job relies on
  the released scripts honouring it, so it stays.
- The fallbacks in `docs/RELEASING.md` that push to `beta` or `stable` by hand now set two rulesets to Disabled for the
  push: the checks ruleset of the branch and "develop, beta and stable".
- The `beta` and `production` environments may hold one Railway project token or two. Two tokens cost nothing and can
  be revoked separately; they reach the same Railway environment either way, because Railway has only `production`.
