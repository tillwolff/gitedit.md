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

!!! tip "Faster rollbacks"
    Keep the previous image tag in the release notes.

## Environments

| Environment | URL | Approval |
| --- | --- | --- |
| staging | staging.example.com | Automatic |
| production | app.example.com | Two reviewers |

### Staging

Staging mirrors production at a tenth of the capacity. Every tag is
deployed there first, and the [smoke tests](testing.md#smoke-tests) run
against it automatically.

### Production

Production needs two approvals. The rollout is gradual: the new version
gets $w = 10\%$ of the traffic first, and the rest after
$t_{\text{bake}} = 15\,\text{min}$ without alerts.[^bake] If an alert
fires during the bake time, [roll back](#roll-back).

Before you approve the production deploy, check that:

- [x] the smoke tests passed on staging
- [x] the release notes are published
- [ ] the on-call engineer knows about the deploy

## Roll back

If the smoke tests fail or an alert fires, roll back to the previous tag.
The [incident response runbook](../runbooks/incident-response.md#roll-back-a-deploy)
has the full procedure, and [Database failover](../runbooks/database-failover.md)
covers the case where the database is affected.

[^bake]: The bake time is set in `deploy/production.yaml`. Longer bake
    times catch more problems but slow down hotfixes.
