// Page content of the sample repository. The texts mirror the "GitEdit MVP" design boards
// (Main, Edit, Source, Changes, Compare, History, Merge, Folder, QuickOpen, PageTree).
// Versioned pages are written as explicit line arrays, because the boards show line numbers.

import { F, md, lines } from './util.mjs';

// ---------------------------------------------------------------------------------------------
// docs/guides/deploy.md ("Deploy to production")
//
// Versions, oldest first:
//   v1      0c11b7f  docs/deploy.md          first deploy guide
//   v2      91d4c3b  docs/deploy.md          staging smoke tests
//   v3      2e9c0aa  docs/guides/deploy.md   moved into guides/ (links rebased)
//   v4      7d3a1f2  Friday deploy freeze    (fork point of docs/deploy-guide)
//   head    5b20d4e  hotfix link, tags, raw "!!! tip" block   (HEAD of docs/deploy-guide)
//   staged  index    pipeline section, new intro, step 2      (Changes board, staged)
//   theirs  main     release dashboard: intro, warning, step 2 (Merge board, "Theirs")

export const DEPLOY_VERSIONS = ['v1', 'v2', 'v3', 'v4', 'head', 'staged', 'theirs'];

export function deployPage(v) {
  if (!DEPLOY_VERSIONS.includes(v)) throw new Error(`unknown deploy version ${v}`);
  const moved = v !== 'v1' && v !== 'v2';
  const rb = moved ? '../runbooks/' : 'runbooks/';
  const cur = v === 'head' || v === 'staged';
  const lastReviewed = {
    v1: '2026-07-14',
    v2: '2026-08-11',
    v3: '2026-08-30',
    v4: '2026-08-30',
    theirs: '2026-08-30',
    head: '2026-09-12',
    staged: '2026-09-12',
  }[v];
  const L = [
    '---',
    'title: Deploy to production',
    'description: Ship a release from main to production.',
    'owner: "@platform-team"',
    'status: published',
    `last_reviewed: ${lastReviewed}`,
  ];
  if (cur) L.push('tags: [deploy, operations]');
  L.push('---', '', '# Deploy to production', '');

  if (v === 'staged') {
    L.push(
      'This guide walks through shipping a release of the platform, from a',
      'merged pull request to production. It takes about 20 minutes and',
      'needs the `deployer` role.',
    );
  } else if (v === 'theirs') {
    L.push(
      'This guide walks through shipping a release. It takes about 30',
      'minutes. You need the `deployer` role and access to the release dashboard.',
    );
  } else {
    L.push('This guide walks through shipping a release. It takes about 20', 'minutes and needs the `deployer` role.');
  }

  if (v === 'v4') L.push('', '> [!WARNING]', '> Deploys are frozen on Fridays after 14:00 UTC.');
  if (cur) {
    L.push(
      '',
      '> [!WARNING]',
      '> Deploys are frozen on Fridays after 14:00 UTC. Use the',
      `> [hotfix process](${rb}incident-response.md) instead.`,
    );
  }
  if (v === 'theirs') {
    L.push(
      '',
      '> [!WARNING]',
      '> Deploys are frozen on Fridays after 14:00 UTC. The release dashboard',
      '> shows the current freeze window.',
    );
  }

  if (v === 'staged') {
    L.push(
      '',
      '## Pipeline',
      '',
      'Every tag runs through the same pipeline. Staging must pass the smoke',
      'tests before production is updated.',
      '',
      '```mermaid',
      'flowchart LR',
      '  merge[Merge to main] --> build[Build & test]',
      '  build --> staging[Deploy staging]',
      '  staging --> smoke{Smoke tests}',
      '  smoke -->|pass| prod[Production]',
      '  smoke -.->|fail| rollback[Roll back]',
      '```',
    );
  }

  L.push(
    '',
    '## Deploy steps',
    '',
    '1. Tag the release from `main` and push the tag:',
    '',
    '   ```bash',
    '   git tag -a v2.14.0 -m "Release 2.14.0"',
    '   git push origin v2.14.0',
    '   ```',
    '',
  );
  if (v === 'staged') L.push(DEPLOY_STEP2.mine);
  else if (v === 'theirs') L.push(DEPLOY_STEP2.theirs);
  else L.push(DEPLOY_STEP2.base);
  L.push(v === 'v1' ? '3. Check that the new version is live in production.' : '3. Run the smoke tests against staging.');

  if (cur) L.push('', '!!! tip "Faster rollbacks"', '    Keep the previous image tag in the release notes.');

  L.push(
    '',
    '## Environments',
    '',
    '| Environment | URL | Approval |',
    '| --- | --- | --- |',
    '| staging | staging.example.com | Automatic |',
    '| production | app.example.com | Two reviewers |',
  );
  if (v !== 'v1') {
    L.push(
      '',
      '### Staging',
      '',
      'Staging mirrors production at a tenth of the capacity. Every tag is',
      moved
        ? 'deployed there first, and the [smoke tests](testing.md#smoke-tests) run'
        : 'deployed there first, and the smoke tests run',
      'against it automatically.',
    );
  }
  L.push(
    '',
    '### Production',
    '',
    'Production needs two approvals. The rollout is gradual: the new version',
    'gets $w = 10\\%$ of the traffic first, and the rest after',
    '$t_{\\text{bake}} = 15\\,\\text{min}$ without alerts.[^bake] If an alert',
    'fires during the bake time, [roll back](#roll-back).',
    '',
    'Before you approve the production deploy, check that:',
    '',
    v === 'v1' ? '- [x] the release works on staging' : '- [x] the smoke tests passed on staging',
    '- [x] the release notes are published',
    '- [ ] the on-call engineer knows about the deploy',
    '',
    '## Roll back',
    '',
    'If the smoke tests fail or an alert fires, roll back to the previous tag.',
    `The [incident response runbook](${rb}incident-response.md#roll-back-a-deploy)`,
    `has the full procedure, and [Database failover](${rb}database-failover.md)`,
    'covers the case where the database is affected.',
    '',
    '[^bake]: The bake time is set in `deploy/production.yaml`. Longer bake',
    '    times catch more problems but slow down hotfixes.',
  );
  return lines(L);
}

/** Deploy step 2 in each version. `mine`/`theirs` are the two sides of Merge board conflict 2. */
export const DEPLOY_STEP2 = {
  base: '2. Watch the deploy job in CI.',
  mine: '2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.',
  theirs: '2. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.',
};

// ---------------------------------------------------------------------------------------------
// docs/architecture/backend.md ("Backend services"), no front matter: title comes from the H1.
// `old` is on docs/deploy-guide, `new` is main's version (Compare board source diff, +10 -8),
// `working` is the unstaged edit from the Changes board (+2 -1).

export function backendPage(v) {
  const L = [
    '# Backend services',
    '',
    'The API is a set of stateless services behind the gateway. Each service',
    v === 'new' ? 'owns its tables and publishes events to the event bus.' : 'owns its tables and publishes events to the queue.',
    '',
    '## Scaling',
    '',
  ];
  if (v === 'working') {
    L.push('Workers pull jobs from the queue and acknowledge each job once it is', 'done. We size the pool with:');
  } else {
    L.push('Workers pull jobs from the queue. We size the pool with:');
  }
  L.push('', '$$');
  if (v === 'new') {
    L.push('\\text{throughput} = \\frac{N_{\\text{workers}} \\cdot c}{t_{\\text{job}}}', '$$', '');
    L.push('where $c$ is the number of jobs a worker runs in parallel.', '');
    L.push('Keep $p_{95}$ latency below $250\\,\\text{ms}$ for all public endpoints.');
  } else {
    L.push('\\text{throughput} = \\frac{N_{\\text{workers}}}{t_{\\text{job}}}', '$$', '');
    L.push('Keep $p_{95}$ latency below $300\\,\\text{ms}$ for all public endpoints.');
  }
  L.push('', '| Service | Owner | Replicas | Regions |', '| --- | --- | --- | --- |');
  if (v === 'new') {
    L.push(
      '| api | @platform-team | 4 | eu-west |',
      '| billing | @billing-team | 2 | eu-west |',
      '| search | @search-team | 2 | eu-west, us-east |',
      '| worker | @platform-team | 8 | eu-west, us-east |',
      '',
      'Billing scales automatically since September.',
    );
  } else {
    L.push(
      '| api | @platform-team | 3 | eu-west |',
      '| billing | @payments | 2 | eu-west |',
      '| legacy-cron | @platform-team | 1 | eu-west |',
      '| worker | @platform-team | 6 | eu-west |',
      '',
      'Scale billing manually before month-end runs.',
    );
  }
  return lines(L);
}

// ---------------------------------------------------------------------------------------------
// docs/glossary.md. Both docs/deploy-guide (a8f2c61) and main insert entries after "Incident",
// which is the Glossary conflict on the Merge board.

export function glossaryPage(v) {
  const L = [
    '---',
    'title: Glossary',
    'description: Terms we use across the platform docs.',
    'owner: "@platform-team"',
    'status: published',
    'last_reviewed: 2026-07-07',
    'tags: [reference]',
    '---',
    '',
    '# Glossary',
    '',
    '- **ADR**: An architecture decision record. See [ADR 0001](adr/0001-record-architecture-decisions.md).',
    '- **Canary**: A small share of production traffic that gets a new version first.',
    '- **Deployer role**: The permission to tag releases and approve production deploys.',
    '- **Event bus**: The Postgres tables that services publish events to. See [ADR 0002](adr/0002-use-postgres-for-events.md).',
    '- **Hotfix**: A fix that ships outside the regular release train. See [Hotfixes](runbooks/incident-response.md#hotfixes).',
    '- **Incident**: An unplanned interruption or slowdown of a production service.',
  ];
  if (v === 'mine') L.push(...GLOSSARY_INSERT.mine);
  if (v === 'theirs') L.push(...GLOSSARY_INSERT.theirs);
  L.push(
    '- **Runbook**: A step-by-step procedure for operating the platform. See [Runbooks](runbooks/README.md).',
    '- **Smoke tests**: A short test suite that checks the most important flows after a deploy.',
    '- **Staging**: The pre-production environment at `staging.example.com`.',
  );
  return lines(L);
}

export const GLOSSARY_INSERT = {
  mine: [
    '- **Local development**: Running the platform on your machine with Docker. See [Local development](guides/local-development.md).',
    '- **Local stack**: The containers that `make dev` starts: api, worker, web and Postgres.',
  ],
  theirs: [
    '- **Lead time**: The time from merging a change to running it in production.',
    '- **Release dashboard**: The page that shows every release, its lead time and the current deploy freeze.',
  ],
};

// ---------------------------------------------------------------------------------------------
// Home, getting started, architecture

export function homePage(v) {
  const guides =
    v === 'moved'
      ? ['- [guides](guides/) has step-by-step guides, for example', '  [Deploy to production](guides/deploy.md).']
      : ['- [guides](guides/) has step-by-step guides.'];
  return lines([
    '---',
    'title: Platform docs',
    'description: How we build, ship and run the Acme platform.',
    'owner: "@platform-team"',
    'status: published',
    `last_reviewed: ${v === 'moved' ? '2026-08-30' : '2026-06-02'}`,
    '---',
    '',
    '# Platform docs',
    '',
    'Welcome to the docs for the Acme platform. Every page is a Markdown file',
    'in `docs/`, reviewed and merged like code.',
    '',
    '## Start here',
    '',
    '- [Getting started](getting-started.md) sets up your machine and walks you',
    '  through your first change.',
    '- [Architecture](architecture/README.md) explains how the services fit',
    '  together.',
    '- [Glossary](glossary.md) lists the words we use.',
    '',
    '## Guides and runbooks',
    '',
    ...guides,
    '- [Runbooks](runbooks/README.md) tell you what to do when something breaks.',
    '',
    '## Decisions',
    '',
    'Architecture decisions live in [adr](adr/). Start with',
    '[ADR 0001](adr/0001-record-architecture-decisions.md).',
  ]);
}

/**
 * @param {'first'|'setup'|'localdev'} v  'first' (Jun 2, no setup section), 'setup' (Jul 21, links
 *   guides/setup.md), 'localdev' (a8f2c61, link rewritten after the rename)
 * @param {boolean} [fixed] typos fixed (origin/main, Sep 28)
 */
export function gettingStartedPage(v, fixed = false) {
  const L = [
    '---',
    'title: Getting started',
    'description: Set up your machine and ship your first docs change.',
    'owner: "@platform-team"',
    'status: published',
    `last_reviewed: ${v === 'first' ? '2026-06-02' : '2026-07-21'}`,
    'tags: [onboarding]',
    '---',
    '',
    '# Getting started',
    '',
    'This page gets you from a fresh laptop to your first merged change.',
    '',
    '## Get access',
    '',
    fixed
      ? 'Ask in `#platform-help` for access to the `acme` GitHub organization and'
      : 'Ask in `#platform-help` for acess to the `acme` GitHub organization and',
    fixed
      ? 'the staging cluster. You receive the `deployer` role after your first week.'
      : 'the staging cluster. You recieve the `deployer` role after your first week.',
    '',
  ];
  if (v !== 'first') {
    L.push(
      '## Set up your machine',
      '',
      v === 'setup'
        ? 'Follow the [setup guide](guides/setup.md) to install the tools and start'
        : 'Follow the [local development guide](guides/local-development.md) to install the tools and start',
      'the services on your machine.',
      '',
    );
  }
  L.push(
    '## Make your first change',
    '',
    '1. Create a branch named `docs/<topic>`, for example `docs/fix-typo`.',
    '2. Edit a page, preview it, and commit with a message like',
    '   `docs: fix typo in the glossary`.',
    '3. Open a pull request. Someone from the owning team reviews it.',
    '',
    '## Learn the words',
    '',
    'The [Glossary](glossary.md) explains terms like _canary_ and _smoke tests_.',
  );
  return lines(L);
}

export function architecturePage(v) {
  return lines([
    '---',
    'title: Architecture',
    'description: How the Acme platform is put together.',
    'owner: "@platform-team"',
    'status: published',
    `last_reviewed: ${v === 2 ? '2026-08-05' : '2026-06-16'}`,
    'tags: [architecture]',
    '---',
    '',
    '# Architecture',
    '',
    'The platform is a set of services behind one API gateway. They share a',
    v === 2
      ? 'Postgres cluster and talk to each other through events. Search runs as its own service.'
      : 'Postgres cluster and talk to each other through events.',
    '',
    '![System overview](diagrams/overview.drawio.svg)',
    '',
    '## Parts',
    '',
    '- [Backend services](backend.md): the API, the worker and how they scale.',
    '- [Web client](web-client.md): the React app that customers use.',
    '',
    '## Decisions',
    '',
    'The big choices are recorded as ADRs, for example',
    '[Use Postgres for events](../adr/0002-use-postgres-for-events.md).',
  ]);
}

/** Saved with a UTF-8 BOM (see history). */
export const webClientPage = md`
  ---
  title: Web client
  description: The React app that customers use.
  owner: "@web-team"
  status: published
  last_reviewed: 2026-06-16
  tags: [architecture, frontend]
  ---

  # Web client

  The web client is a single-page React app served from the CDN. It talks
  only to the API gateway, never to services directly. The web team in
  Zürich owns it.

  ## Build

  ${F}bash
  pnpm --filter web build
  ${F}

  ## Feature flags

  Flags come from the \`feature-flags\` package. Read them with
  \`useFlag("name")\` and never read \`localStorage\` directly.

  ## Accessibility

  Every screen must pass the automated checks and work with a keyboard only.
`;

/** Untracked new page (Changes board: "Unstaged · A Data model +41"), draft status. */
export const dataModelPage = md`
  ---
  title: Data model
  description: Tables, events and how they relate.
  owner: "@platform-team"
  status: draft
  tags: [architecture, database]
  ---

  # Data model

  > [!NOTE]
  > This page is a draft. The event tables are still changing.

  Every service owns its tables. Services never read another service's
  tables; they subscribe to its events instead.

  ## Entities

  ${F}mermaid
  erDiagram
    TENANT ||--o{ USER : has
    TENANT ||--o{ DEPLOY : runs
    DEPLOY ||--|{ EVENT : emits
    USER ||--o{ EVENT : triggers
  ${F}

  ## Tables

  | Table | Owner | Notes |
  | --- | --- | --- |
  | \`tenants\` | api | One row per customer. |
  | \`users\` | api | Soft-deleted, never removed. |
  | \`deploys\` | worker | One row per tag and environment. |
  | \`events\` | worker | Append-only, partitioned by month. |

  ## Events

  Events are stored as described in
  [ADR 0002](../adr/0002-use-postgres-for-events.md). Each event has a
  \`type\`, a \`tenant_id\`, a JSON \`payload\` and a \`created_at\`
  timestamp.
`;

// ---------------------------------------------------------------------------------------------
// guides/

/** v: 'setup' (docs/guides/setup.md, Jul 21) or 'localdev' (renamed in a8f2c61). */
export function localDevPage(v) {
  const setup = v === 'setup';
  const L = [
    '---',
    `title: ${setup ? 'Setup' : 'Local development'}`,
    `description: ${setup ? 'Set up your machine for platform development.' : 'Run the platform on your machine with Docker.'}`,
    'owner: "@platform-team"',
    'status: published',
    `last_reviewed: ${setup ? '2026-07-21' : '2026-09-23'}`,
    'tags: [onboarding, development]',
    '---',
    '',
    `# ${setup ? 'Setup' : 'Local development'}`,
    '',
    'You need Docker, Node 22 and `make`. Clone the repository and run the',
    'commands below from the repository root.',
    '',
    '## Start the services',
    '',
    F + 'bash',
    'make dev',
    F,
    '',
    'This starts the api, the worker, the web client and a Postgres database',
    'in Docker.',
    LOCAL_DEV_TYPED.find,
    '',
    '## Seed the database',
    '',
    F + 'bash',
    'make seed',
    F,
    '',
    'The seed script creates a demo tenant with three users and prints how to',
    'sign in.',
  ];
  if (!setup) {
    L.push('', 'Then run the tests as described in [Testing](testing.md).');
  }
  return lines(L);
}

/**
 * An edit for tests to type in the editor ("Local development +3 -1"): replace `find` with `replace`. The editor
 * writes it to the file as it is typed (D-36), so it then shows as an unstaged change.
 */
export const LOCAL_DEV_TYPED = {
  find: 'The web client runs at http://localhost:3000.',
  replace: [
    'The web client runs at http://localhost:3000 and the API at',
    'http://localhost:8080. Both reload when you change a file, so you',
    'rarely need to restart the stack.',
  ],
};

/** v: 'first' (Aug 19, links ../deploy.md) or 'moved' (link rebased when deploy.md moved). Saved without a final newline. */
export function testingPage(v) {
  return lines([
    '---',
    'title: Testing',
    'description: Unit, contract and end-to-end tests, and when to run them.',
    'owner: "@platform-team"',
    'status: published',
    'last_reviewed: 2026-08-19',
    'tags: [testing]',
    '---',
    '',
    '# Testing',
    '',
    '| Suite | Command | When |',
    '| --- | --- | --- |',
    '| Unit | `pnpm test` | On every commit |',
    '| Contract | `pnpm test:contract` | Before you merge an API change |',
    '| End-to-end | `pnpm test:e2e` | Nightly and before a release |',
    '',
    '## Unit tests',
    '',
    'Unit tests live next to the code in `*.test.ts` files and finish in under',
    'a minute.',
    '',
    '## Contract tests',
    '',
    'Contract tests check that the API still matches the published schema.',
    '',
    '## Smoke tests',
    '',
    'The smoke tests are a small end-to-end suite that checks sign-in, the',
    'dashboard and one deploy. The pipeline runs them against staging after',
    v === 'moved'
      ? 'every deploy, see [Deploy to production](deploy.md#deploy-steps).'
      : 'every deploy, see [Deploy to production](../deploy.md#deploy-steps).',
  ]);
}

// ---------------------------------------------------------------------------------------------
// runbooks/

export const runbooksIndexPage = md`
  ---
  title: Runbooks
  description: What to do when something breaks.
  owner: "@sre-team"
  status: published
  last_reviewed: 2026-07-07
  tags: [operations]
  ---

  # Runbooks

  Runbooks are step-by-step procedures for the on-call engineer. Keep them
  short and try them out in game days.

  | Runbook | Use it when |
  | --- | --- |
  | [Incident response](incident-response.md) | An alert fires or customers report an outage |
  | [Database failover](database-failover.md) | The primary database is down or unhealthy |
`;

/** v: 'base' (Jul 7), 'indexed' (main 9c41e07, +3 -1), 'cleanup' (docs/runbook-cleanup c77e1a4). */
export function incidentPage(v) {
  const L = [
    '---',
    'title: Incident response',
    'description: What to do when production is on fire.',
    'owner: "@sre-team"',
    'status: published',
    'last_reviewed: 2026-07-07',
    'tags: [operations, on-call]',
    '---',
    '',
    '# Incident response',
    '',
    'Use this runbook when an alert fires or a customer reports an outage.',
    '',
    '## Declare the incident',
    '',
    '1. Post in `#incidents` with a one-line summary.',
    '2. Pick an incident lead. The lead coordinates, everyone else fixes.',
    '3. Open a timeline document and note every action with the time.',
    '',
    '## Hotfixes',
    '',
    'A hotfix skips the regular release train. Branch from the tag that runs',
    'in production, fix the problem and tag a patch release, for example',
    '`v2.14.1`. Deploy it with the same pipeline as any other release.',
    '',
    '## Roll back a deploy',
    '',
    'If the last deploy caused the incident, roll back first and debug later:',
    '',
    F + 'bash',
    'deploy rollback --to previous',
    F,
    '',
  ];
  if (v === 'indexed') {
    L.push(
      'If the database is involved, follow [Database failover](database-failover.md)',
      'and work through its [failover checklist](database-failover.md#failover-checklist)',
      'before you promote a replica.',
    );
  } else if (v === 'cleanup') {
    L.push('If the database is involved, hand over to [Database failover](database-failover.md).');
  } else {
    L.push('If the database is involved, follow [Database failover](database-failover.md).');
  }
  L.push('', '## After the incident', '', 'Write a postmortem within five working days. Keep it blameless.');
  return lines(L);
}

/** v: 'base' (Jul 7), 'indexed' (main 9c41e07, +37), 'cleanup' (docs/runbook-cleanup). */
export function failoverPage(v) {
  const L = [
    '---',
    'title: Database failover',
    'description: Promote a replica when the primary database fails.',
    'owner: "@sre-team"',
    'status: published',
    'last_reviewed: 2026-07-07',
    'tags: [operations, database]',
    '---',
    '',
    '# Database failover',
    '',
    'Use this runbook when the primary Postgres instance is down or cannot',
    'keep up, and it does not recover within five minutes.',
    '',
    '## Failover checklist',
    '',
    '- [ ] Confirm the primary is really down, not just slow.',
    '- [ ] Announce the failover in `#incidents`.',
    '- [ ] Stop the worker so no jobs write during the switch.',
    '- [ ] Promote the replica with the least replication lag.',
    '- [ ] Point the API at the new primary and start the worker again.',
    '',
    '## Promote the replica',
    '',
    F + 'bash',
    'pg_ctl promote -D /var/lib/postgresql/data',
    F,
    '',
    'After the promotion, the old primary must not come back as a primary.',
  ];
  if (v === 'cleanup') {
    L.push('', '## Hand back to incident response', '', 'Once the new primary is healthy, go back to the incident timeline.');
  }
  if (v === 'indexed') {
    L.push(
      '',
      '## Check replication lag',
      '',
      'Pick the replica with the smallest lag. Run this on each replica:',
      '',
      F + 'sql',
      'SELECT now() - pg_last_xact_replay_timestamp() AS lag;',
      F,
      '',
      'A lag above 30 seconds means recent writes will be lost. Tell the',
      'incident lead before you continue.',
      '',
      '## Verify the new primary',
      '',
      '| Check | Command | Expected |',
      '| --- | --- | --- |',
      '| Accepts writes | `SELECT pg_is_in_recovery();` | `false` |',
      '| API healthy | `deploy status api` | `healthy` |',
      '| Worker healthy | `deploy status worker` | `healthy` |',
      '',
      '## Fail back',
      '',
      'Fail back only in a planned window, never during the incident:',
      '',
      '1. Rebuild the old primary as a replica of the new primary.',
      '2. Wait until its replication lag is below one second.',
      '3. Stop the worker and switch the API back.',
      '4. Promote the rebuilt instance and start the worker again.',
      '5. Update this runbook if any step was unclear.',
      '',
      '## Related runbooks',
      '',
      '- [Incident response](incident-response.md) for the overall process.',
      '- [Roll back a deploy](incident-response.md#roll-back-a-deploy) if a',
      '  release caused the failure.',
      '',
      'See the [Runbooks index](README.md) for all runbooks.',
    );
  }
  return lines(L);
}

// ---------------------------------------------------------------------------------------------
// adr/ (0001 is saved with CRLF line endings)

/** v: 'base' or 'numbering' (docs/adr-template 3f0a9c2). */
export function adr1Page(v) {
  const L = [
    '---',
    'title: Record architecture decisions',
    'status: accepted',
    'date: 2026-06-09',
    'owner: "@platform-team"',
    'tags: [adr]',
    '---',
    '',
    '# ADR 0001: Record architecture decisions',
    '',
    '## Context',
    '',
    'We make decisions about the architecture every week, and we forget why.',
    '',
    '## Decision',
    '',
    'We record every significant decision as an architecture decision record',
    '(ADR) in `docs/adr/`, one Markdown file per decision.',
    '',
    '## Consequences',
    '',
    'New team members can read why things are the way they are. A decision',
    'can be superseded by a later ADR, but it is not rewritten once accepted.',
  ];
  if (v === 'numbering') {
    L.push(
      '',
      '## Numbering',
      '',
      'ADRs are numbered with four digits in the order they are proposed, for',
      'example `0003-index-search-in-postgres.md`. Numbers are never reused, even',
      'when a proposal is rejected.',
    );
  }
  return lines(L);
}

export const adr2Page = md`
  ---
  title: Use Postgres for events
  status: accepted
  date: 2026-06-23
  owner: "@platform-team"
  tags: [adr, database]
  ---

  # ADR 0002: Use Postgres for events

  ## Context

  Services publish events that other services consume. We need ordering
  per tenant, replay, and as little new infrastructure as possible.

  ## Decision

  We store events in an append-only \`events\` table in Postgres and deliver
  them with \`LISTEN\`/\`NOTIFY\`, with polling as a fallback.

  ## Consequences

  - One less system to run and back up.
  - Throughput is limited to what one Postgres primary can write.
  - We can move to a dedicated event bus later without changing the event
    format.
`;

/** origin/main only (one of the three commits local main is behind). */
export const adr3Page = md`
  ---
  title: Index search in Postgres
  status: proposed
  date: 2026-09-29
  owner: "@search-team"
  tags: [adr, search]
  ---

  # ADR 0003: Index search in Postgres

  ## Context

  Search v2 needs ranking by recency and per-tenant filters.

  ## Decision

  We use Postgres full-text search with a generated \`tsvector\` column
  instead of running a separate search cluster.

  ## Consequences

  Search stays inside the backup and failover procedures we already have.
`;

// ---------------------------------------------------------------------------------------------
// Pages on other branches

export const apiReferencePage = md`
  ---
  title: API reference
  description: Endpoints of the public API.
  owner: "@platform-team"
  status: draft
  tags: [api]
  ---

  # API reference

  The public API is served at \`https://api.example.com/v1\`.

  | Method | Path | Description |
  | --- | --- | --- |
  | \`GET\` | \`/deploys\` | List deploys |
  | \`POST\` | \`/deploys\` | Start a deploy |
  | \`GET\` | \`/deploys/{id}\` | Show one deploy |
`;

export const releaseNotes32Page = md`
  ---
  title: Release notes 3.2
  description: What changed in platform 3.2.
  owner: "@platform-team"
  status: published
  tags: [release]
  ---

  # Release notes 3.2

  - Deploys are frozen on Fridays after 14:00 UTC.
  - The worker pool scales with the queue length.
  - The web client supports dark mode.
`;

export const adrTemplate = md`
  ---
  title: "ADR NNNN: {{title}}"
  status: proposed
  date: {{date}}
  owner: "@platform-team"
  tags: [adr]
  ---

  # ADR NNNN: {{title}}

  ## Context

  What is the problem, and why does it need a decision now?

  ## Decision

  What we decided, in one or two sentences.

  ## Consequences

  What becomes easier or harder because of this decision.
`;

export const runbookTemplate = md`
  ---
  title: "{{title}}"
  description: When to use this runbook.
  owner: "@sre-team"
  status: draft
  tags: [operations]
  ---

  # {{title}}

  Use this runbook when ...

  ## Checklist

  - [ ] First step
  - [ ] Second step

  ## Details

  Explain each step here.
`;
