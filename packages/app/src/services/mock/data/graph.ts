/**
 * Git graph fixture (Git graph board, section 8): Platform docs with `main`, `docs/deploy-guide` (checked out, 2
 * ahead), `docs/runbooks`, the remote-only `docs/search-service`, the merged and deleted `docs/glossary` and the tag
 * `v2.13.0`. Newest first, children before parents. Diff lines use the board's markup: `' '` context, `'-'` / `'+'`
 * removed / added, `[-…-]` / `{+…+}` word changes, `['@', oldStart, newStart, context]` hunk headers.
 */
import { parseWordDiff, type SourceDiffRow } from '@gitedit/diff';
import type { GraphBranchView, GraphRefView } from '../../types';
import { sha } from './pages';

export type MockDiffLine = string | readonly ['@', number, number, string];

export interface MockGraphFile {
  readonly title: string;
  /** Repository path (`docs/…`). */
  readonly path: string;
  readonly oldPath?: string;
  readonly status: 'M' | 'A' | 'D' | 'R';
  readonly diff: readonly MockDiffLine[];
}

export interface MockGraphCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly authorName: string;
  readonly date: string;
  readonly subject: string;
  readonly body: string;
  readonly refs: readonly Omit<GraphRefView, 'current'>[];
  readonly files: readonly MockGraphFile[];
}

const GLOSSARY: readonly MockDiffLine[] = [
  ['@', 18, 18, 'Glossary'],
  ' **SLA**: Service level agreement, the promise we make to customers.',
  ' ',
  '+**SLO**: Service level objective, the internal target behind an SLA.',
  '+',
  '+**p95**: The latency that 95% of requests stay under.',
  '+',
  ' **Staging**: The environment every release passes through first.',
];

const branch = (name: string, local: boolean, remote: boolean): Omit<GraphRefView, 'current'> => ({
  name,
  kind: 'branch',
  local,
  remote: remote ? 'origin' : null,
});

export const MOCK_GRAPH_COMMITS: readonly MockGraphCommit[] = [
  {
    sha: sha('5b20d4e'),
    parents: [sha('a41f9e0')],
    authorName: 'Jonas Brandt',
    date: '2026-09-24T10:42:00Z',
    subject: 'docs: link hotfix process from deploy guide',
    body: 'The Friday freeze note now points to the hotfix process, so on-call engineers find it without searching.',
    refs: [branch('docs/deploy-guide', true, false)],
    files: [
      {
        title: 'Deploy to production',
        path: 'docs/guides/deploy.md',
        status: 'M',
        diff: [
          ['@', 11, 11, 'Deploy to production'],
          ' ',
          ' > [!WARNING]',
          '-> Deploys are frozen on Fridays after 14:00 UTC.',
          '+> Deploys are frozen on Fridays after 14:00 UTC.{+ Use the [hotfix process](../runbooks/hotfix.md) instead.+}',
          ' ',
          ' ## Deploy steps',
        ],
      },
      {
        title: 'Hotfix process',
        path: 'docs/runbooks/hotfix.md',
        status: 'M',
        diff: [
          ['@', 1, 1, 'Hotfix process'],
          ' # Hotfix process',
          ' ',
          '+Use this process when a fix must ship during a deploy freeze.',
          '+It is linked from [Deploy to production](../guides/deploy.md).',
          '+',
          ' ## Who can approve',
          ' ',
          ' A hotfix needs one approval from the on-call lead.',
        ],
      },
    ],
  },
  {
    sha: sha('a41f9e0'),
    parents: [sha('7d3a1f2')],
    authorName: 'Maria Keller',
    date: '2026-09-23T16:05:00Z',
    subject: 'docs: fix links to moved guides',
    body: '',
    refs: [],
    files: [
      {
        title: 'Getting started',
        path: 'docs/getting-started.md',
        status: 'M',
        diff: [
          ['@', 8, 8, 'Getting started'],
          ' ## Next steps',
          ' ',
          '-- Read the [deploy guide](deploy.md).',
          '-- Set up your machine with [local [-setup-]]([-setup.md-]).',
          '+- Read the [deploy guide]({+guides/+}deploy.md).',
          '+- Set up your machine with [local {+development+}]({+guides/local-development.md+}).',
          ' - Browse the [architecture overview](architecture/README.md).',
        ],
      },
    ],
  },
  {
    sha: sha('c9e04b7'),
    parents: [sha('6a2e118')],
    authorName: 'Ana Ruiz',
    date: '2026-09-22T09:18:00Z',
    subject: 'docs: draft search service page',
    body: '',
    refs: [{ ...branch('docs/search-service', false, true), remoteOnly: true }],
    files: [
      {
        title: 'Search service',
        path: 'docs/architecture/search.md',
        status: 'A',
        diff: [
          ['@', 0, 1, ''],
          '+---',
          '+owner: "@search-team"',
          '+status: draft',
          '+---',
          '+',
          '+# Search service',
          '+',
          '+The search service indexes every published page and answers',
          '+queries from the web client.',
          '+',
          '+## Index updates',
          '+',
          '+Pages are re-indexed on each merge to `main`.',
        ],
      },
      {
        title: 'Architecture',
        path: 'docs/architecture/README.md',
        status: 'M',
        diff: [['@', 9, 9, 'Architecture'], ' - [Backend services](backend.md)', ' - [Web client](web-client.md)', '+- [Search service](search.md)', ' '],
      },
    ],
  },
  {
    sha: sha('e8b1c22'),
    parents: [sha('91d4c3b')],
    authorName: 'Priya Shah',
    date: '2026-09-19T14:51:00Z',
    subject: 'runbooks: add database failover runbook',
    body: 'Covers the events cluster only. The other clusters follow in a separate page.',
    refs: [branch('docs/runbooks', true, true)],
    files: [
      {
        title: 'Database failover',
        path: 'docs/runbooks/database-failover.md',
        status: 'A',
        diff: [
          ['@', 0, 1, ''],
          '+# Database failover',
          '+',
          '+Follow these steps when the primary database is unreachable',
          '+for more than 2 minutes.',
          '+',
          '+## Steps',
          '+',
          '+1. Page the database on-call.',
          '+2. Promote the replica:',
          '+',
          '+   ```bash',
          '+   patronictl failover events',
          '+   ```',
          '+',
          '+3. Point the gateway at the new primary.',
        ],
      },
      {
        title: 'Runbooks',
        path: 'docs/runbooks/README.md',
        status: 'M',
        diff: [['@', 4, 4, 'Runbooks'], ' ', ' - [Incident response](incident-response.md)', '+- [Database failover](database-failover.md)', ' '],
      },
    ],
  },
  {
    sha: sha('7d3a1f2'),
    parents: [sha('2e9c0aa')],
    authorName: 'Maria Keller',
    date: '2026-09-12T11:30:00Z',
    subject: 'docs: add Friday deploy freeze',
    body: '',
    refs: [branch('docs/deploy-guide', false, true)],
    files: [
      {
        title: 'Deploy to production',
        path: 'docs/guides/deploy.md',
        status: 'M',
        diff: [
          ['@', 1, 1, 'Deploy to production'],
          ' ---',
          ' owner: "@platform-team"',
          ' status: published',
          '-last_reviewed: [-2026-08-30-]',
          '+last_reviewed: {+2026-09-12+}',
          ' ---',
          ' ',
          ' # Deploy to production',
          ' ',
          ' This guide walks through shipping a release. It takes about',
          ' 20 minutes and needs the `deployer` role.',
          ' ',
          '+> [!WARNING]',
          '+> Deploys are frozen on Fridays after 14:00 UTC.',
          '+',
          ' ## Deploy steps',
        ],
      },
    ],
  },
  {
    sha: sha('4fa0c19'),
    parents: [sha('2e9c0aa'), sha('b72e5d3')],
    authorName: 'Priya Shah',
    date: '2026-09-10T17:02:00Z',
    subject: "Merge branch 'docs/glossary' into main",
    body: '',
    refs: [branch('main', true, true)],
    files: [{ title: 'Glossary', path: 'docs/glossary.md', status: 'M', diff: GLOSSARY }],
  },
  {
    sha: sha('b72e5d3'),
    parents: [sha('2e9c0aa')],
    authorName: 'Jonas Brandt',
    date: '2026-09-09T15:44:00Z',
    subject: 'glossary: define p95 and SLO',
    body: '',
    refs: [],
    files: [{ title: 'Glossary', path: 'docs/glossary.md', status: 'M', diff: GLOSSARY }],
  },
  {
    sha: sha('2e9c0aa'),
    parents: [sha('91d4c3b')],
    authorName: 'Priya Shah',
    date: '2026-08-30T10:12:00Z',
    subject: 'docs: move deploy guide into guides/',
    body: '',
    refs: [],
    files: [
      {
        title: 'Deploy to production',
        path: 'docs/guides/deploy.md',
        oldPath: 'docs/deploy.md',
        status: 'R',
        diff: [
          ['@', 1, 1, 'Deploy to production'],
          ' ---',
          ' owner: "@platform-team"',
          ' status: published',
          '-last_reviewed: [-2026-08-11-]',
          '+last_reviewed: {+2026-08-30+}',
          ' ---',
        ],
      },
      {
        title: 'Platform docs',
        path: 'docs/README.md',
        status: 'M',
        diff: [
          ['@', 5, 5, 'Platform docs'],
          ' ## Guides',
          ' ',
          '-- [Deploy to production](deploy.md)',
          '+- [Deploy to production]({+guides/+}deploy.md)',
          ' - [Local setup](setup.md)',
        ],
      },
    ],
  },
  {
    sha: sha('91d4c3b'),
    parents: [sha('6a2e118')],
    authorName: 'Jonas Brandt',
    date: '2026-08-11T13:27:00Z',
    subject: 'docs: document staging smoke tests',
    body: '',
    refs: [{ name: 'v2.13.0', kind: 'tag', local: false, remote: null }],
    files: [
      {
        title: 'Deploy to production',
        path: 'docs/deploy.md',
        status: 'M',
        diff: [
          ['@', 1, 1, 'Deploy to production'],
          ' ---',
          ' owner: "@platform-team"',
          ' status: published',
          '-last_reviewed: [-2026-07-14-]',
          '+last_reviewed: {+2026-08-11+}',
          ' ---',
          ['@', 14, 14, 'Deploy steps'],
          ' 1. Tag the release from `main` and push the tag.',
          ' 2. Watch the deploy job in CI.',
          '-3. [-Check staging.-]',
          '+3. {+Run the smoke tests against staging:+}',
          '+',
          '+   ```bash',
          '+   make smoke ENV=staging',
          '+   ```',
        ],
      },
    ],
  },
  {
    sha: sha('6a2e118'),
    parents: [sha('0c11b7f')],
    authorName: 'Ana Ruiz',
    date: '2026-07-28T08:56:00Z',
    subject: 'docs: add ADR 0002, use Postgres for events',
    body: '',
    refs: [],
    files: [
      {
        title: 'Use Postgres for events',
        path: 'docs/adr/0002-use-postgres-for-events.md',
        status: 'A',
        diff: [
          ['@', 0, 1, ''],
          '+# 2. Use Postgres for events',
          '+',
          '+Status: accepted',
          '+',
          '+## Context',
          '+',
          '+Services publish events that other services read later.',
          '+',
          '+## Decision',
          '+',
          '+Store events in Postgres instead of running a separate broker.',
        ],
      },
    ],
  },
  {
    sha: sha('0c11b7f'),
    parents: [],
    authorName: 'Priya Shah',
    date: '2026-07-14T12:00:00Z',
    subject: 'docs: first deploy guide',
    body: '',
    refs: [],
    files: [
      {
        title: 'Deploy to production',
        path: 'docs/deploy.md',
        status: 'A',
        diff: [
          ['@', 0, 1, ''],
          '+---',
          '+owner: "@platform-team"',
          '+status: published',
          '+last_reviewed: 2026-07-14',
          '+---',
          '+',
          '+# Deploy to production',
          '+',
          '+This guide walks through shipping a release. It takes about',
          '+20 minutes and needs the `deployer` role.',
          '+',
          '+## Deploy steps',
          '+',
          '+1. Tag the release from `main` and push the tag.',
          '+2. Watch the deploy job in CI.',
          '+3. Check staging.',
        ],
      },
    ],
  },
];

/** The side panel's branch list (current branch first in Local; ahead count from the status bar). */
export const MOCK_GRAPH_BRANCHES: readonly Omit<GraphBranchView, 'isCurrent'>[] = [
  { name: 'docs/deploy-guide', ref: 'docs/deploy-guide', kind: 'local', tipSha: sha('5b20d4e'), ahead: 2, behind: 0 },
  { name: 'docs/runbooks', ref: 'docs/runbooks', kind: 'local', tipSha: sha('e8b1c22'), ahead: 0, behind: 0 },
  { name: 'main', ref: 'main', kind: 'local', tipSha: sha('4fa0c19'), ahead: 0, behind: 0 },
  { name: 'main', ref: 'origin/main', kind: 'remote', remote: 'origin', tipSha: sha('4fa0c19') },
  { name: 'docs/deploy-guide', ref: 'origin/docs/deploy-guide', kind: 'remote', remote: 'origin', tipSha: sha('7d3a1f2') },
  { name: 'docs/runbooks', ref: 'origin/docs/runbooks', kind: 'remote', remote: 'origin', tipSha: sha('e8b1c22') },
  { name: 'docs/search-service', ref: 'origin/docs/search-service', kind: 'remote', remote: 'origin', tipSha: sha('c9e04b7'), remoteOnly: true },
  { name: 'v2.13.0', ref: 'v2.13.0', kind: 'tag', tipSha: sha('91d4c3b') },
];

export const MOCK_GRAPH_INDEX: ReadonlyMap<string, MockGraphCommit> = new Map(MOCK_GRAPH_COMMITS.map((c) => [c.sha, c]));

/** A fixture diff as source rows (word changes kept) plus both texts (for the rendered diff) and line counts. */
export function mockGraphDiff(file: MockGraphFile): {
  readonly rows: SourceDiffRow[];
  readonly oldText: string;
  readonly newText: string;
  readonly additions: number;
  readonly deletions: number;
} {
  const rows: SourceDiffRow[] = [];
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let o = 0;
  let n = 0;
  let id = 0;
  let additions = 0;
  let deletions = 0;
  const strip = (markup: string, side: 'old' | 'new') =>
    parseWordDiff(markup)
      .filter((s) => s.op !== (side === 'old' ? 'add' : 'del'))
      .map((s) => s.text)
      .join('');
  file.diff.forEach((d, i) => {
    if (typeof d !== 'string') {
      let oc = 0;
      let nc = 0;
      for (let j = i + 1; j < file.diff.length && typeof file.diff[j] === 'string'; j++) {
        const k = (file.diff[j] as string)[0];
        if (k !== '+') oc++;
        if (k !== '-') nc++;
      }
      o = d[1];
      n = d[2];
      rows.push({ kind: 'hunk', id: `h${++id}`, header: `@@ -${d[1]},${oc} +${d[2]},${nc} @@`, context: d[3] });
      return;
    }
    const k = d[0];
    const text = d.slice(1);
    if (k === ' ') {
      rows.push({ kind: 'ctx', id: `l${++id}`, oldNo: o++, newNo: n++, runs: [{ op: '', text }] });
      oldLines.push(text);
      newLines.push(text);
    } else if (k === '-') {
      deletions++;
      rows.push({ kind: 'del', id: `l${++id}`, oldNo: o++, newNo: null, runs: parseWordDiff(text) });
      oldLines.push(strip(text, 'old'));
    } else {
      additions++;
      rows.push({ kind: 'add', id: `l${++id}`, oldNo: null, newNo: n++, runs: parseWordDiff(text) });
      newLines.push(strip(text, 'new'));
    }
  });
  return { rows, oldText: oldLines.join('\n'), newText: newLines.join('\n'), additions, deletions };
}
