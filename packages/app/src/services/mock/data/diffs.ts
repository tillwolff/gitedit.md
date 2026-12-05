/**
 * Diff fixtures: the Changes board's staged `guides/deploy.md` diff (Changes.md §8) and the Compare board's
 * `architecture/backend.md` diff, file list and tree (Compare.md §8). Other files get a generated diff (mock.ts).
 */
import { parseWordDiff, type DiffRun, type RenderedDiffBlock, type SourceDiffRow } from '@gitedit/diff';
import type { ChangedFile, ChangedTreeNode } from '../../types';

/** Word-diff markup plus inline markup (`code`, **bold**, $math$) → runs. */
export function richRuns(markup: string): DiffRun[] {
  const out: DiffRun[] = [];
  for (const seg of parseWordDiff(markup)) {
    for (const part of seg.text.split(/(`[^`]+`|\*\*[^*]+\*\*|\$[^$]+\$|\[[^\]]+\]\([^)]+\))/)) {
      if (part === '') continue;
      if (part.startsWith('`')) out.push({ op: seg.op, kind: 'code', text: part.slice(1, -1) });
      else if (part.startsWith('**')) out.push({ op: seg.op, kind: 'strong', text: part.slice(2, -2) });
      else if (part.startsWith('$')) out.push({ op: seg.op, kind: 'math', text: part.slice(1, -1) });
      else if (part.startsWith('[')) {
        const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part)!;
        out.push({ op: seg.op, kind: 'link', text: m[1]!, href: m[2]! });
      } else out.push({ op: seg.op, kind: 'text', text: part });
    }
  }
  return out;
}

let rowId = 0;
const line = (kind: 'ctx' | 'add' | 'del', oldNo: number | null, newNo: number | null, markup: string): SourceDiffRow => ({
  id: `r${++rowId}`,
  kind,
  oldNo,
  newNo,
  runs: parseWordDiff(markup),
});
const hunk = (header: string, context: string): SourceDiffRow => ({ id: `r${++rowId}`, kind: 'hunk', header, context });
const fold = (hiddenLines: number): SourceDiffRow => ({ id: `r${++rowId}`, kind: 'fold', hiddenLines });

const MERMAID = `flowchart LR
  merge[Merge to main] --> build[Build & test]
  build --> staging[Deploy staging]
  staging --> smoke{Smoke tests}
  smoke -->|pass| prod[Production]
  smoke -.->|fail| rollback[Roll back]`;

export const CHANGES_DEPLOY_RENDERED: readonly RenderedDiffBlock[] = [
  { id: 'b1', type: 'heading', level: 1, change: 'same', runs: richRuns('Deploy to production') },
  {
    id: 'b2',
    type: 'paragraph',
    change: 'mod',
    runs: richRuns(
      'This guide walks through shipping a release{+ of the platform, from a merged pull request to production+}. It takes about 20 minutes and needs the `deployer` role.',
    ),
  },
  {
    id: 'b3',
    type: 'alert',
    change: 'same',
    alertType: 'WARNING',
    runs: richRuns('Deploys are frozen on Fridays after 14:00 UTC. Use the [hotfix process](../runbooks/incident-response.md) instead.'),
  },
  { id: 'b4', type: 'heading', level: 2, change: 'add', runs: richRuns('Pipeline') },
  {
    id: 'b5',
    type: 'paragraph',
    change: 'add',
    runs: richRuns('Every tag runs through the same pipeline. Staging must pass the smoke tests before production is updated.'),
  },
  { id: 'b6', type: 'mermaid', change: 'add', newSource: MERMAID },
  { id: 'b7', type: 'heading', level: 2, change: 'same', runs: richRuns('Deploy steps') },
  { id: 'b8', type: 'listItem', change: 'same', marker: '1.', depth: 0, runs: richRuns('Tag the release from `main` and push the tag:') },
  { id: 'b9', type: 'fold', change: 'same', hiddenBlocks: 1, label: '1 unchanged code block' },
  {
    id: 'b10',
    type: 'listItem',
    change: 'mod',
    marker: '2.',
    depth: 0,
    runs: richRuns('Watch the [-deploy-]{+**deploy-staging**+} job in CI.{+ It takes about 8 minutes.+}'),
  },
  { id: 'b11', type: 'listItem', change: 'same', marker: '3.', depth: 0, runs: richRuns('Run the smoke tests against staging.') },
];

export const CHANGES_DEPLOY_SOURCE: readonly SourceDiffRow[] = [
  hunk('@@ -10,20 +10,35 @@', 'Deploy to production'),
  line('ctx', 10, 10, '# Deploy to production'),
  line('ctx', 11, 11, ''),
  line('del', 12, null, 'This guide walks through shipping a release. It takes about 20'),
  line('del', 13, null, 'minutes and needs the `deployer` role.'),
  line('add', null, 12, 'This guide walks through shipping a release{+ of the platform, from a+}'),
  line('add', null, 13, '{+merged pull request to production+}. It takes about 20 minutes and'),
  line('add', null, 14, 'needs the `deployer` role.'),
  line('ctx', 14, 15, ''),
  fold(3),
  line('ctx', 18, 19, ''),
  ...[
    '## Pipeline',
    '',
    'Every tag runs through the same pipeline. Staging must pass the smoke',
    'tests before production is updated.',
    '',
    '```mermaid',
    ...MERMAID.split('\n'),
    '```',
    '',
  ].map((t, i) => line('add', null, 20 + i, t)),
  line('ctx', 19, 34, '## Deploy steps'),
  line('ctx', 20, 35, ''),
  line('ctx', 21, 36, '1. Tag the release from `main` and push the tag:'),
  fold(6),
  line('del', 28, null, '2. Watch the [-deploy-] job in CI.'),
  line('add', null, 43, '2. Watch the {+**deploy-staging**+} job in CI.{+ It takes about 8 minutes.+}'),
  line('ctx', 29, 44, '3. Run the smoke tests against staging.'),
];

export const COMPARE_BACKEND_RENDERED: readonly RenderedDiffBlock[] = [
  { id: 'c1', type: 'heading', level: 1, change: 'same', runs: richRuns('Backend services') },
  {
    id: 'c2',
    type: 'paragraph',
    change: 'mod',
    runs: richRuns(
      'The API is a set of stateless services behind the gateway. Each service owns its tables and publishes events to the [-queue-]{+event bus+}.',
    ),
  },
  { id: 'c3', type: 'heading', level: 2, change: 'same', runs: richRuns('Scaling') },
  { id: 'c4', type: 'paragraph', change: 'same', runs: richRuns('Workers pull jobs from the queue. We size the pool with:') },
  {
    id: 'c5',
    type: 'math',
    change: 'mod',
    oldTex: '\\text{throughput} = \\frac{N_{\\text{workers}}}{t_{\\text{job}}}',
    newTex: '\\text{throughput} = \\frac{N_{\\text{workers}} \\cdot c}{t_{\\text{job}}}',
  },
  { id: 'c6', type: 'paragraph', change: 'add', runs: richRuns('where $c$ is the number of jobs a worker runs in parallel.') },
  {
    id: 'c7',
    type: 'paragraph',
    change: 'mod',
    runs: richRuns('Keep $p_{95}$ latency below [-$300\\,\\text{ms}$-]{+$250\\,\\text{ms}$+} for all public endpoints.'),
  },
  {
    id: 'c8',
    type: 'table',
    change: 'mod',
    head: ['Service', 'Owner', 'Replicas', 'Regions'].map((h) => richRuns(h)),
    align: [null, null, null, null],
    rows: [
      { change: 'same', cells: ['api', '@platform-team', '[-3-]{+4+}', 'eu-west'].map(richRuns) },
      { change: 'same', cells: ['billing', '[-@payments-]{+@billing-team+}', '2', 'eu-west'].map(richRuns) },
      { change: 'del', cells: ['legacy-cron', '@platform-team', '1', 'eu-west'].map(richRuns) },
      { change: 'add', cells: ['search', '@search-team', '2', 'eu-west, us-east'].map(richRuns) },
      { change: 'same', cells: ['worker', '@platform-team', '[-6-]{+8+}', 'eu-west{+, us-east+}'].map(richRuns) },
    ],
  },
  { id: 'c9', type: 'paragraph', change: 'del', runs: richRuns('Scale billing manually before month-end runs.') },
  { id: 'c10', type: 'paragraph', change: 'add', runs: richRuns('Billing scales automatically since September.') },
];

export const COMPARE_BACKEND_SOURCE: readonly SourceDiffRow[] = [
  hunk('@@ -1,23 +1,25 @@', 'Backend services'),
  line('ctx', 1, 1, '# Backend services'),
  line('ctx', 2, 2, ''),
  line('ctx', 3, 3, 'The API is a set of stateless services behind the gateway. Each service'),
  line('del', 4, null, 'owns its tables and publishes events to the [-queue-].'),
  line('add', null, 4, 'owns its tables and publishes events to the {+event bus+}.'),
  line('ctx', 5, 5, ''),
  line('ctx', 6, 6, '## Scaling'),
  line('ctx', 7, 7, ''),
  line('ctx', 8, 8, 'Workers pull jobs from the queue. We size the pool with:'),
  line('ctx', 9, 9, ''),
  line('ctx', 10, 10, '$$'),
  line('del', 11, null, '\\text{throughput} = \\frac{N_{\\text{workers}}}{t_{\\text{job}}}'),
  line('add', null, 11, '\\text{throughput} = \\frac{N_{\\text{workers}}{+ \\cdot c+}}{t_{\\text{job}}}'),
  line('ctx', 12, 12, '$$'),
  line('ctx', 13, 13, ''),
  line('add', null, 14, 'where $c$ is the number of jobs a worker runs in parallel.'),
  line('add', null, 15, ''),
  line('del', 14, null, 'Keep $p_{95}$ latency below $[-300-]\\,\\text{ms}$ for all public endpoints.'),
  line('add', null, 16, 'Keep $p_{95}$ latency below ${+250+}\\,\\text{ms}$ for all public endpoints.'),
  line('ctx', 15, 17, ''),
  line('ctx', 16, 18, '| Service | Owner | Replicas | Regions |'),
  line('ctx', 17, 19, '| --- | --- | --- | --- |'),
  line('del', 18, null, '| api | @platform-team | [-3-] | eu-west |'),
  line('del', 19, null, '| billing | [-@payments-] | 2 | eu-west |'),
  line('del', 20, null, '| legacy-cron | @platform-team | 1 | eu-west |'),
  line('del', 21, null, '| worker | @platform-team | [-6-] | eu-west |'),
  line('add', null, 20, '| api | @platform-team | {+4+} | eu-west |'),
  line('add', null, 21, '| billing | {+@billing-team+} | 2 | eu-west |'),
  line('add', null, 22, '| search | @search-team | 2 | eu-west, us-east |'),
  line('add', null, 23, '| worker | @platform-team | {+8+} | eu-west{+, us-east+} |'),
  line('ctx', 22, 24, ''),
  line('del', 23, null, 'Scale billing manually before month-end runs.'),
  line('add', null, 25, 'Billing scales automatically since September.'),
];

export const COMPARE_FILES: readonly ChangedFile[] = [
  { path: 'docs/guides/deploy.md', displayPath: 'guides/deploy.md', kind: 'page', title: 'Deploy to production', status: 'M', additions: 4, deletions: 1 },
  {
    path: 'docs/architecture/backend.md',
    displayPath: 'architecture/backend.md',
    kind: 'page',
    title: 'Backend services',
    status: 'M',
    additions: 10,
    deletions: 8,
  },
  {
    path: 'docs/guides/local-development.md',
    displayPath: 'guides/setup.md → guides/local-development.md',
    oldPath: 'docs/guides/setup.md',
    kind: 'page',
    title: 'Local development',
    status: 'R',
    additions: 6,
    deletions: 4,
    similarity: 82,
  },
  {
    path: 'docs/runbooks/database-failover.md',
    displayPath: 'runbooks/database-failover.md',
    kind: 'page',
    title: 'Database failover',
    status: 'A',
    additions: 37,
  },
  { path: 'docs/glossary.md', displayPath: 'glossary.md', kind: 'page', title: 'Glossary', status: 'M', additions: 2 },
  {
    path: 'docs/architecture/diagrams/overview.drawio.svg',
    displayPath: 'architecture/diagrams/',
    kind: 'asset',
    title: 'overview.drawio.svg',
    status: 'M',
    sizeBytes: 18_000,
  },
];

const t = (title: string, path: string, kind: ChangedTreeNode['kind'], extra: Partial<ChangedTreeNode> = {}): ChangedTreeNode => ({
  title,
  path,
  tooltip: path,
  kind,
  changed: extra.status !== undefined || (extra.children?.some((c) => c.changed) ?? false),
  ...extra,
});

/** Tree view of the comparison (shared tree sort: `diagrams` after `Backend services`, see Compare.md note). */
export const COMPARE_TREE: readonly ChangedTreeNode[] = [
  t('Platform docs', 'docs/README.md', 'home'),
  t('adr', 'docs/adr/', 'folder', {
    children: [
      t('Record architecture decisions', 'docs/adr/0001-record-architecture-decisions.md', 'page'),
      t('Use Postgres for events', 'docs/adr/0002-use-postgres-for-events.md', 'page'),
    ],
  }),
  t('Architecture', 'docs/architecture/README.md', 'folderpage', {
    children: [
      t('Backend services', 'docs/architecture/backend.md', 'page', { status: 'M', additions: 10, deletions: 8 }),
      t('diagrams', 'docs/architecture/diagrams/', 'assetfolder', {
        children: [t('overview.drawio.svg', 'docs/architecture/diagrams/overview.drawio.svg', 'asset', { status: 'M', sizeBytes: 18_000 })],
      }),
      t('Web client', 'docs/architecture/web-client.md', 'page'),
    ],
  }),
  t('Getting started', 'docs/getting-started.md', 'page'),
  t('Glossary', 'docs/glossary.md', 'page', { status: 'M', additions: 2 }),
  t('guides', 'docs/guides/', 'folder', {
    children: [
      t('Deploy to production', 'docs/guides/deploy.md', 'page', { status: 'M', additions: 4, deletions: 1 }),
      {
        ...t('Local development', 'docs/guides/local-development.md', 'page', { status: 'R', additions: 6, deletions: 4 }),
        tooltip: 'docs/guides/setup.md → docs/guides/local-development.md',
      },
      t('Testing', 'docs/guides/testing.md', 'page'),
    ],
  }),
  t('Runbooks', 'docs/runbooks/README.md', 'folderpage', {
    children: [
      t('Database failover', 'docs/runbooks/database-failover.md', 'page', { status: 'A', additions: 37 }),
      t('Incident response', 'docs/runbooks/incident-response.md', 'page'),
    ],
  }),
];
