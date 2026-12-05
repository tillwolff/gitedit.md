---
title: Deploy to production
description: Ship a release from main to production.
owner: "@platform-team"
status: published
last_reviewed: 2026-09-12
tags: [deploy, operations]
---

# Deploy to production

This guide walks through shipping a release of the platform, from a
merged pull request to production. It takes about 20 minutes and
needs the `deployer` role.

> [!WARNING]
> Deploys are frozen on Fridays after 14:00 UTC. Use the
> [hotfix process](../runbooks/incident-response.md) instead.

## Pipeline

Every tag runs through the same pipeline. Staging must pass the smoke
tests before production is updated.

```mermaid
flowchart LR
  merge[Merge to main] --> build[Build & test]
  build --> staging[Deploy staging]
  staging --> smoke{Smoke tests}
  smoke -->|pass| prod[Production]
  smoke -.->|fail| rollback[Roll back]
```

## Deploy steps

1. Tag the release from `main` and push the tag:

   ```bash
   git tag -a v2.14.0 -m "Release 2.14.0"
   git push origin v2.14.0
   ```
2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.
3. Run the smoke tests against staging.

## Environments

| Environment | URL | Approval |
|---|---|:-:|
| Staging | https://staging.example.com | no |
| Production | https://example.com | yes |

### Staging

The rollout time is $t = \frac{n}{r}$ for $n$ hosts at rate $r$:

$$
T_{total} = \sum_{i=1}^{n} t_i
$$

### Production

> [!NOTE]
> Production deploys need an approval :rocket:.

## Roll back

```mermaid
flowchart TD
  a[Detect] --> b[Revert
```

Bad math: $\frac{1}{$ here.

- [x] Revert the tag[^1]
- [ ] Tell the team

<details><summary>Raw HTML</summary>

<kbd>Ctrl</kbd> + <kbd>Z</kbd> <img src="x" onerror="alert(1)"> <script>alert(1)</script>

</details>

[^1]: `git push --delete origin v2.14.0`
