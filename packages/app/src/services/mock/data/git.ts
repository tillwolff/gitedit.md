/**
 * Git fixtures (design-specs/StatusBar.md, Branch.md, BranchPicker.md, CommitPicker.md, Changes.md, History.md).
 * People: Jonas Brandt, Priya Shah, Maria Keller.
 */
import type { BranchListItem, ChangeEntry, CommitSummary, PageHistoryEntry, PickerBranch } from '../../types';
import { sha } from './pages';

const commit = (sha: string, subject: string, authorName: string, date: string): CommitSummary => ({
  sha,
  shortSha: sha.slice(0, 7),
  subject,
  authorName,
  date,
});
const full = sha;

export const MOCK_GIT = {
  currentBranch: 'docs/deploy-guide',
  headSha: full('5b20d4e'),
  ahead: 2,
  behind: 0,
  lastFetchedAt: '2026-09-28T09:56:00Z',
  defaultBranch: 'main',
  protectedBranches: ['main'],
  identity: { name: 'Maria Keller', email: 'maria@acme.dev' },
  hooks: ['pre-commit'],
  commitMessage: 'docs: explain the deploy pipeline',
} as const;

export const MOCK_BRANCHES: { readonly recent: BranchListItem[]; readonly local: BranchListItem[]; readonly remote: BranchListItem[] } = {
  recent: [
    { name: 'main', kind: 'local', isCurrent: false, isProtected: true, ahead: 0, behind: 3, lastActivity: '2026-09-26T10:00:00Z' },
    {
      name: 'docs/adr-template',
      kind: 'local',
      isCurrent: false,
      isProtected: false,
      ahead: 1,
      behind: 0,
      remoteCopy: { name: 'origin/docs/adr-template', remote: 'origin' },
      lastActivity: '2026-09-25T10:00:00Z',
    },
  ],
  local: [
    {
      name: 'docs/deploy-guide',
      kind: 'local',
      isCurrent: true,
      isProtected: false,
      ahead: 2,
      behind: 0,
      remoteCopy: { name: 'origin/docs/deploy-guide', remote: 'origin' },
      lastActivity: '2026-09-28T10:00:00Z',
    },
    { name: 'main', kind: 'local', isCurrent: false, isProtected: true, ahead: 0, behind: 3, lastActivity: '2026-09-26T10:00:00Z' },
    {
      name: 'docs/adr-template',
      kind: 'local',
      isCurrent: false,
      isProtected: false,
      ahead: 1,
      behind: 0,
      remoteCopy: { name: 'origin/docs/adr-template', remote: 'origin' },
      lastActivity: '2026-09-25T10:00:00Z',
    },
    {
      name: 'docs/runbook-cleanup',
      kind: 'local',
      isCurrent: false,
      isProtected: false,
      ahead: 0,
      behind: 0,
      remoteCopy: { name: 'origin/docs/runbook-cleanup', remote: 'origin' },
      lastActivity: '2026-09-18T10:00:00Z',
    },
  ],
  remote: [
    {
      name: 'origin/docs/api-reference',
      kind: 'remote',
      remote: 'origin',
      isCurrent: false,
      isProtected: false,
      lastActivity: '2026-09-26T12:00:00Z',
      lastAuthorShortName: 'Jonas',
    },
    {
      name: 'origin/feature/search-v2',
      kind: 'remote',
      remote: 'origin',
      isCurrent: false,
      isProtected: false,
      lastActivity: '2026-09-22T12:00:00Z',
      lastAuthorShortName: 'Priya',
    },
    {
      name: 'origin/release/3.2',
      kind: 'remote',
      remote: 'origin',
      isCurrent: false,
      isProtected: false,
      lastActivity: '2026-09-14T12:00:00Z',
      lastAuthorShortName: 'Maria',
    },
  ],
};

/** `worktrees` option (not on the boards): local branches checked out in other folders of acme/platform. */
export const MOCK_GONE_WORKTREE = '/home/maria/src/platform-old-draft';
export const MOCK_WORKTREE_BRANCHES: readonly BranchListItem[] = [
  {
    name: 'docs/release-notes',
    kind: 'local',
    isCurrent: false,
    isProtected: false,
    ahead: 1,
    behind: 0,
    lastActivity: '2026-09-27T10:00:00Z',
    worktree: { absPath: '/home/maria/src/platform-release-notes', displayPath: '~/src/platform-release-notes' },
  },
  {
    name: 'docs/old-draft',
    kind: 'local',
    isCurrent: false,
    isProtected: false,
    lastActivity: '2026-08-02T10:00:00Z',
    worktree: { absPath: MOCK_GONE_WORKTREE, displayPath: '~/src/platform-old-draft', missing: true },
  },
];

const c9c41 = commit(full('9c41e07'), 'docs: update runbooks index', 'Maria Keller', '2026-09-27T11:05:00Z');
const c7d3a = commit(full('7d3a1f2'), 'docs: add Friday deploy freeze', 'Maria Keller', '2026-09-12T14:40:00Z');
const c2e9c = commit(full('2e9c0aa'), 'docs: move deploy guide into guides/', 'Priya Shah', '2026-08-30T10:20:00Z');
const c91d4 = commit(full('91d4c3b'), 'docs: document staging smoke tests', 'Jonas Brandt', '2026-08-11T16:00:00Z');
const c0c11 = commit(full('0c11b7f'), 'docs: first deploy guide', 'Priya Shah', '2026-07-14T08:45:00Z');
const c5b20 = commit(full('5b20d4e'), 'docs: link hotfix process from deploy guide', 'Jonas Brandt', '2026-09-24T15:12:00Z');
const ca8f2 = commit(full('a8f2c61'), 'docs: rename setup guide to local development', 'Priya Shah', '2026-09-23T09:30:00Z');

/** CommitPicker fixture (CommitPicker.md §8), log order. */
export const MOCK_PICKER_BRANCHES: readonly PickerBranch[] = [
  { name: 'main', group: 'Local', isCurrent: false, tipSha: c9c41.sha, cursor: null, commits: [c9c41, c7d3a, c2e9c, c91d4, c0c11] },
  { name: 'docs/deploy-guide', group: 'Local', isCurrent: true, tipSha: c5b20.sha, cursor: null, commits: [c5b20, ca8f2, c9c41, c7d3a, c2e9c] },
  {
    name: 'docs/adr-template',
    group: 'Local',
    isCurrent: false,
    tipSha: full('e41b2d0'),
    cursor: null,
    commits: [
      commit(full('e41b2d0'), 'docs: add ADR template', 'Maria Keller', '2026-09-27T09:00:00Z'),
      commit(full('3f0a9c2'), 'docs: explain ADR numbering', 'Maria Keller', '2026-09-26T09:00:00Z'),
      c9c41,
    ],
  },
  {
    name: 'docs/runbook-cleanup',
    group: 'Local',
    isCurrent: false,
    tipSha: full('c77e1a4'),
    cursor: null,
    commits: [commit(full('c77e1a4'), 'docs: merge failover runbooks', 'Jonas Brandt', '2026-09-18T09:00:00Z'), c7d3a],
  },
  {
    name: 'origin/docs/api-reference',
    group: 'Remote',
    isCurrent: false,
    tipSha: full('d02f7aa'),
    cursor: null,
    commits: [commit(full('d02f7aa'), 'docs: add API reference skeleton', 'Jonas Brandt', '2026-09-26T12:00:00Z'), c9c41],
  },
  {
    name: 'origin/release/3.2',
    group: 'Remote',
    isCurrent: false,
    tipSha: full('b19d0f3'),
    cursor: null,
    commits: [commit(full('b19d0f3'), 'docs: release notes for 3.2', 'Priya Shah', '2026-09-14T12:00:00Z'), c7d3a],
  },
];

export const MOCK_COMMIT_INDEX: ReadonlyMap<string, CommitSummary> = new Map(MOCK_PICKER_BRANCHES.flatMap((b) => b.commits).map((c) => [c.sha, c]));

/** History of docs/guides/deploy.md (History.md §8), newest first. */
export const MOCK_DEPLOY_HISTORY: readonly PageHistoryEntry[] = [
  { kind: 'uncommitted', subject: 'Uncommitted changes', pathAtCommit: 'docs/guides/deploy.md', pendingSummary: 'Staged in the working tree' },
  {
    kind: 'commit',
    sha: c5b20.sha,
    shortSha: '5b20d4e',
    subject: c5b20.subject,
    authorName: 'Jonas Brandt',
    date: c5b20.date,
    pathAtCommit: 'docs/guides/deploy.md',
  },
  {
    kind: 'commit',
    sha: c7d3a.sha,
    shortSha: '7d3a1f2',
    subject: c7d3a.subject,
    authorName: 'Maria Keller',
    date: c7d3a.date,
    pathAtCommit: 'docs/guides/deploy.md',
  },
  {
    kind: 'commit',
    sha: c2e9c.sha,
    shortSha: '2e9c0aa',
    subject: c2e9c.subject,
    authorName: 'Priya Shah',
    date: c2e9c.date,
    pathAtCommit: 'docs/guides/deploy.md',
    renamedFrom: 'docs/deploy.md',
  },
  { kind: 'commit', sha: c91d4.sha, shortSha: '91d4c3b', subject: c91d4.subject, authorName: 'Jonas Brandt', date: c91d4.date, pathAtCommit: 'docs/deploy.md' },
  { kind: 'commit', sha: c0c11.sha, shortSha: '0c11b7f', subject: c0c11.subject, authorName: 'Priya Shah', date: c0c11.date, pathAtCommit: 'docs/deploy.md' },
];

/** Changes groups (Changes.md §8). Pages written by the editor join `unstaged` (D-36: every edit is on disk). */
export const MOCK_CHANGE_SEED: { readonly unstaged: ChangeEntry[]; readonly staged: ChangeEntry[] } = {
  unstaged: [
    {
      path: 'docs/architecture/backend.md',
      displayPath: 'architecture/backend.md',
      title: 'Backend services',
      isAsset: false,
      pagePath: 'docs/architecture/backend.md',
      status: 'M',
      added: 2,
      removed: 1,
    },
    {
      path: 'docs/architecture/data-model.md',
      displayPath: 'architecture/data-model.md',
      title: 'Data model',
      isAsset: false,
      pagePath: 'docs/architecture/data-model.md',
      status: 'A',
      added: 41,
    },
  ],
  staged: [
    {
      path: 'docs/guides/deploy.md',
      displayPath: 'guides/deploy.md',
      title: 'Deploy to production',
      isAsset: false,
      pagePath: 'docs/guides/deploy.md',
      status: 'M',
      added: 18,
      removed: 3,
    },
    {
      path: 'docs/guides/deploy.assets/pipeline.png',
      displayPath: 'guides/deploy.assets/',
      title: 'pipeline.png',
      isAsset: true,
      pagePath: 'docs/guides/deploy.md',
      status: 'A',
      sizeBytes: 86_016,
    },
  ],
};
