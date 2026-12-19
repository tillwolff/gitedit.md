/** Welcome and Setup fixtures (design-specs/Welcome.md §8, Setup.md §8). */
import type { DocsRootCandidate, DocsRootPreview } from '@gitedit/workspace';
import type { RecentRepository } from '../../types';

/** The mock clock: the design's "today" (late September 2026). */
export const MOCK_NOW = '2026-09-28T10:00:00Z';

export const MOCK_REPO = {
  id: 'repo-acme-platform',
  displayName: 'acme/platform',
  absPath: '/home/maria/src/platform',
  displayPath: '~/src/platform',
  docsRoot: 'docs',
} as const;

export const MOCK_RECENT: readonly RecentRepository[] = [
  {
    id: MOCK_REPO.id,
    displayName: 'acme/platform',
    absPath: MOCK_REPO.absPath,
    displayPath: '~/src/platform',
    docsRoot: 'docs',
    docsRootLabel: 'docs/',
    lastBranch: 'docs/deploy-guide',
    lastOpenedAt: '2026-09-28T08:00:00Z',
  },
  {
    id: 'repo-acme-design-system',
    displayName: 'acme/design-system',
    absPath: '/home/maria/src/design-system',
    displayPath: '~/src/design-system',
    docsRoot: 'docs',
    docsRootLabel: 'docs/',
    lastBranch: 'main',
    lastOpenedAt: '2026-09-27T16:30:00Z',
  },
  {
    id: 'repo-acme-handbook',
    displayName: 'acme/handbook',
    absPath: '/home/maria/notes/handbook',
    displayPath: '~/notes/handbook',
    docsRoot: null,
    docsRootLabel: 'repo root',
    lastBranch: 'main',
    lastOpenedAt: '2026-09-21T12:00:00Z',
  },
  {
    id: 'repo-acme-mobile',
    displayName: 'acme/mobile',
    absPath: '/home/maria/src/mobile',
    displayPath: '~/src/mobile',
    docsRoot: 'docs/adr',
    docsRootLabel: 'docs/adr/',
    lastBranch: 'release/3.2',
    lastOpenedAt: '2026-09-14T09:00:00Z',
  },
];

/**
 * The web app's "Repositories in this browser" (WebStart board): the same repositories, shown with their git host
 * (`displayPath`) as the web app shows them.
 */
export const MOCK_WEB_RECENT: readonly RecentRepository[] = MOCK_RECENT.slice(0, 3).map((r, i) => ({
  ...r,
  displayPath: i === 2 ? 'gitlab.com' : 'github.com',
}));

/** A folder that exists but has no docs root configured yet: opening it goes to Setup. */
export const MOCK_UNCONFIGURED_FOLDER = '/home/maria/src/platform-fresh';
/** A folder that is not a git repository: opening it offers `git init`. */
export const MOCK_NOT_A_REPO = '/home/maria/Downloads/notes';

export const MOCK_DOCS_ROOT_CANDIDATES: readonly DocsRootCandidate[] = [
  { id: 'root', path: '', label: '/ (repo root)', markdownFileCount: 178, suggested: false },
  { id: 'github', path: '.github', label: '.github/', markdownFileCount: 3, suggested: false },
  { id: 'apps', path: 'apps', label: 'apps/', markdownFileCount: 61, suggested: false },
  { id: 'docs', path: 'docs', label: 'docs/', markdownFileCount: 15, suggested: true },
  { id: 'infra', path: 'infra', label: 'infra/', markdownFileCount: 9, suggested: false },
  { id: 'packages', path: 'packages', label: 'packages/', markdownFileCount: 87, suggested: false },
];

export function mockDocsRootPreview(root: string): DocsRootPreview {
  const count = MOCK_DOCS_ROOT_CANDIDATES.find((c) => c.path === root)?.markdownFileCount ?? 0;
  if (root !== 'docs') return { root, pageCount: count, nodes: null };
  return {
    root,
    pageCount: 15,
    nodes: [
      { kind: 'page', title: 'Platform docs', meta: 'README.md', depth: 0 },
      { kind: 'folder', title: 'adr', meta: '2 pages', depth: 0 },
      { kind: 'folderPage', title: 'Architecture', meta: 'README.md + 3', depth: 0 },
      { kind: 'page', title: 'Getting started', meta: 'getting-started.md', depth: 0 },
      { kind: 'page', title: 'Glossary', meta: 'glossary.md', depth: 0 },
      { kind: 'folder', title: 'guides', meta: '3 pages', depth: 0 },
      { kind: 'folderPage', title: 'Runbooks', meta: 'README.md + 2', depth: 0 },
    ],
  };
}
