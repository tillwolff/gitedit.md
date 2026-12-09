/**
 * Page fixtures for the mock AppServices: the design's sample repository `acme/platform`, docs root `docs/`
 * (design-specs/PageTree.md §8, Main.md §8, Source.md §8, Edit.md §8, Folder.md §8, QuickOpen.md §8).
 * Add pages here; the tree, quick open, folder index and breadcrumbs are derived from this list.
 */
import type { GitStatusLetter } from '@gitedit/git';

/** Fake but stable 40-char shas built from the short sha the design shows. */
export const sha = (short: string): string => short.padEnd(40, 'f');

export interface MockPage {
  readonly path: string;
  /** Working-tree content (canonical LF). */
  readonly text: string;
  readonly status?: GitStatusLetter | null;
  /** Last commit touching the page (Folder rows, Main "Last change"). `null` for never-committed pages. */
  readonly lastCommit: { readonly sha: string; readonly subject: string; readonly authorName: string; readonly date: string } | null;
  /** Uncommitted edit time for pages with a status. */
  readonly editedAt?: string;
  /** Content at HEAD when it differs (drives diffs); defaults to `text`. */
  readonly headText?: string;
}

export interface MockAsset {
  readonly path: string;
  readonly sizeBytes: number;
  readonly status?: GitStatusLetter | null;
  readonly ownerPage?: string;
}

const C = {
  hotfix: { sha: sha('5b20d4e'), subject: 'docs: link hotfix process from deploy guide', authorName: 'Jonas Brandt', date: '2026-09-24T15:12:00Z' },
  rename: { sha: sha('a8f2c61'), subject: 'docs: rename setup guide to local development', authorName: 'Priya Shah', date: '2026-09-24T09:30:00Z' },
  runbooks: { sha: sha('9c41e07'), subject: 'docs: update runbooks index', authorName: 'Maria Keller', date: '2026-09-27T11:05:00Z' },
  freeze: { sha: sha('7d3a1f2'), subject: 'docs: add Friday deploy freeze', authorName: 'Maria Keller', date: '2026-09-12T14:40:00Z' },
  move: { sha: sha('2e9c0aa'), subject: 'docs: move deploy guide into guides/', authorName: 'Priya Shah', date: '2026-08-30T10:20:00Z' },
  smoke: { sha: sha('91d4c3b'), subject: 'docs: document staging smoke tests', authorName: 'Jonas Brandt', date: '2026-08-11T16:00:00Z' },
  first: { sha: sha('0c11b7f'), subject: 'docs: first deploy guide', authorName: 'Priya Shah', date: '2026-07-14T08:45:00Z' },
  testing: { sha: sha('4a7b1c2'), subject: 'docs: describe the test pyramid', authorName: 'Priya Shah', date: '2026-08-19T13:10:00Z' },
  adr: { sha: sha('3f0a9c2'), subject: 'docs: explain ADR numbering', authorName: 'Maria Keller', date: '2026-09-02T12:00:00Z' },
} as const;
export const MOCK_COMMITS = C;

export const DEPLOY_MD = `---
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
needs the \`deployer\` role.

> [!WARNING]
> Deploys are frozen on Fridays after 14:00 UTC. Use the
> [hotfix process](../runbooks/incident-response.md) instead.

## Pipeline

Every tag runs through the same pipeline. Staging must pass the smoke
tests before production is updated.

\`\`\`mermaid
flowchart LR
  merge[Merge to main] --> build[Build & test]
  build --> staging[Deploy staging]
  staging --> smoke{Smoke tests}
  smoke -->|pass| prod[Production]
  smoke -.->|fail| rollback[Roll back]
\`\`\`

## Deploy steps

1. Tag the release from \`main\` and push the tag:

   \`\`\`bash
   git tag -a v2.14.0 -m "Release 2.14.0"
   git push origin v2.14.0
   \`\`\`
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

Staging mirrors production with smaller instances and synthetic data.

### Production

Production runs in two regions. Deploys roll out one region at a time.

## Roll back

If the smoke tests fail after a production deploy, redeploy the previous tag:

\`\`\`bash
git push origin v2.13.2 --force-with-lease
\`\`\`
`;

/** deploy.md at 7d3a1f2 (History.md §8, time travel). */
export const DEPLOY_MD_AT_7D3A1F2 = `---
owner: "@platform-team"
status: published
last_reviewed: 2026-08-30
---

# Deploy to production

This guide walks through shipping a release. It takes about 20 minutes and needs the \`deployer\` role.

> [!WARNING]
> Deploys are frozen on Fridays after 14:00 UTC.

## Deploy steps

1. Tag the release from \`main\` and push the tag:

   \`\`\`bash
   git tag -a v2.14.0 -m "Release 2.14.0"
   git push origin v2.14.0
   \`\`\`

2. Watch the deploy job in CI.
3. Run the smoke tests against staging.

## Environments

| Environment | URL | Approval |
| --- | --- | --- |
| staging | staging.example.com | Automatic |
| production | app.example.com | Two reviewers |
`;

const BACKEND_MD_HEAD = `# Backend services

The API is a set of stateless services behind the gateway. Each service
owns its tables and publishes events to the queue.

## Scaling

Workers pull jobs from the queue. We size the pool with:

$$
\\text{throughput} = \\frac{N_{\\text{workers}}}{t_{\\text{job}}}
$$

Keep $p_{95}$ latency below $300\\,\\text{ms}$ for all public endpoints.
`;

const BACKEND_MD = `# Backend services

The API is a set of stateless services behind the gateway. Each service
owns its tables and publishes events to the event bus.

## Scaling

Workers pull jobs from the queue. We size the pool with:

$$
\\text{throughput} = \\frac{N_{\\text{workers}} \\cdot c}{t_{\\text{job}}}
$$

where $c$ is the number of jobs a worker runs in parallel.

Keep $p_{95}$ latency below $250\\,\\text{ms}$ for all public endpoints.

| Service | Owner | Replicas | Regions |
| --- | --- | --- | --- |
| api | @platform-team | 4 | eu-west |
| billing | @billing-team | 2 | eu-west |
| search | @search-team | 2 | eu-west, us-east |
| worker | @platform-team | 8 | eu-west, us-east |

Billing scales automatically since September.
`;

export const MOCK_PAGES: readonly MockPage[] = [
  {
    path: 'docs/README.md',
    lastCommit: C.runbooks,
    text: `---
title: Platform docs
description: How we build, ship and run the platform.
---

# Platform docs

Start with [Getting started](getting-started.md), then read the [architecture overview](architecture/README.md).

- [Deploy to production](guides/deploy.md)
- [Incident response](runbooks/incident-response.md)
`,
  },
  {
    path: 'docs/getting-started.md',
    lastCommit: C.rename,
    text: `---
title: Getting started
description: Set up your machine and make your first change.
---

# Getting started

1. Clone the repository.
2. Follow [Local development](guides/local-development.md).
3. Open a pull request.
`,
  },
  {
    path: 'docs/architecture/README.md',
    lastCommit: C.move,
    text: `# Architecture

The platform is a set of services behind one gateway.

![Overview](diagrams/overview.drawio.svg)
`,
  },
  { path: 'docs/architecture/backend.md', status: 'M', lastCommit: C.runbooks, editedAt: '2026-09-28T09:20:00Z', text: BACKEND_MD, headText: BACKEND_MD_HEAD },
  {
    path: 'docs/architecture/data-model.md',
    status: 'A',
    lastCommit: null,
    editedAt: '2026-09-28T09:40:00Z',
    text: `---
title: Data model
description: Tables, events and their owners.
---

# Data model

Each service owns its tables. Cross-service reads go through events.

## Events

| Event | Producer | Consumers |
| --- | --- | --- |
| order.created | api | billing, search |
| invoice.paid | billing | api |
`,
  },
  {
    path: 'docs/architecture/web-client.md',
    lastCommit: C.move,
    text: `# Web client

The web client is a single-page app that talks to the gateway only.
`,
  },
  { path: 'docs/guides/deploy.md', status: 'M', lastCommit: C.hotfix, editedAt: '2026-09-28T09:50:00Z', text: DEPLOY_MD },
  {
    path: 'docs/guides/local-development.md',
    lastCommit: C.rename,
    text: `---
title: Local development
description: Run the platform on your machine with Docker.
---

# Local development

## Start the services

\`\`\`bash
docker compose up
\`\`\`

## Seed the database

Run \`make seed\` once after the first start.
`,
  },
  {
    path: 'docs/guides/testing.md',
    lastCommit: C.testing,
    text: `---
title: Testing
description: Unit, contract and end-to-end tests, and when to run them.
---

# Testing

Run unit tests on every change and end-to-end tests before a release.
`,
  },
  {
    path: 'docs/runbooks/README.md',
    lastCommit: C.runbooks,
    text: `# Runbooks

Step-by-step guides for operating the platform.
`,
  },
  {
    path: 'docs/runbooks/database-failover.md',
    lastCommit: C.runbooks,
    text: `# Database failover

## Failover checklist

- Freeze deploys.
- Promote the replica.
- Update the connection string.
`,
  },
  {
    path: 'docs/runbooks/incident-response.md',
    lastCommit: C.runbooks,
    text: `# Incident response

## Hotfixes

Hotfixes skip the Friday freeze but need two reviewers.

## Roll back a deploy

Redeploy the previous tag and post in #incidents.
`,
  },
  {
    path: 'docs/adr/0001-record-architecture-decisions.md',
    lastCommit: C.adr,
    text: `# Record architecture decisions

We record architecture decisions as ADRs in this folder.
`,
  },
  {
    path: 'docs/adr/0002-use-postgres-for-events.md',
    lastCommit: C.adr,
    text: `# Use Postgres for events

We store events in Postgres instead of a separate broker.
`,
  },
  {
    path: 'docs/glossary.md',
    lastCommit: C.freeze,
    text: `# Glossary

**Deploy freeze**: a window in which no production deploys happen.

**Smoke test**: a short test run against a fresh deploy.
`,
  },
];

export const MOCK_ASSETS: readonly MockAsset[] = [
  { path: 'docs/architecture/diagrams/overview.drawio.svg', sizeBytes: 18_000 },
  { path: 'docs/guides/deploy.assets/pipeline.png', sizeBytes: 86_016, status: 'A', ownerPage: 'docs/guides/deploy.md' },
];

/**
 * Images, a diagram and files no page links to (FR-ASSET-09, the Unused files report; mock option `seedUnusedFiles`, dev:web
 * `?unused=1`). The deploy page's `pipeline.png` is not shown by any page either.
 */
export const MOCK_UNUSED_ASSETS: readonly MockAsset[] = [
  { path: 'docs/architecture/diagrams/overview-2024.png', sizeBytes: 412_877 },
  // A diagram no page shows (it may be a document of its own): the report lists it unticked.
  { path: 'docs/architecture/diagrams/sketch.drawio.svg', sizeBytes: 24_576 },
  { path: 'docs/guides/deploy.assets/pipeline-old.png', sizeBytes: 142_336, ownerPage: 'docs/guides/deploy.md' },
  { path: 'docs/guides/screenshot-2026-03-14.png', sizeBytes: 1_203_456 },
  { path: 'docs/runbooks/incident-timeline.pdf', sizeBytes: 96_420 },
];

/** Initially collapsed tree nodes (PageTree.md §4). */
export const INITIALLY_COLLAPSED = ['docs/runbooks/', 'docs/adr/'];

/** Recent pages for quick open (QuickOpen.md §8). */
export const RECENT_PAGES = ['docs/guides/deploy.md', 'docs/architecture/backend.md', 'docs/guides/local-development.md', 'docs/runbooks/incident-response.md'];
