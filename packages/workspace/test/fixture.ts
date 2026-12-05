import type { TreeSpecRoot } from '../src/index';

/** The PageTree board fixture (design-specs/PageTree.md §8). */
export const PAGE_TREE_FIXTURE: TreeSpecRoot = {
  docsRoot: 'docs',
  title: 'Platform docs',
  children: [
    { kind: 'page', name: 'getting-started.md', title: 'Getting started' },
    {
      kind: 'folderPage',
      name: 'architecture',
      title: 'Architecture',
      children: [
        { kind: 'assetFolder', name: 'diagrams', children: [{ kind: 'asset', name: 'overview.drawio.svg', sizeBytes: 18_000 }] },
        { kind: 'page', name: 'backend.md', title: 'Backend services', status: 'M' },
        { kind: 'page', name: 'data-model.md', title: 'Data model', status: 'A' },
        { kind: 'page', name: 'web-client.md', title: 'Web client' },
      ],
    },
    {
      kind: 'plainFolder',
      name: 'guides',
      children: [
        {
          kind: 'assetFolder',
          name: 'deploy.assets',
          ownerPage: 'docs/guides/deploy.md',
          children: [{ kind: 'asset', name: 'pipeline.png', status: 'A', sizeBytes: 84_000 }],
        },
        { kind: 'page', name: 'deploy.md', title: 'Deploy to production', status: 'M' },
        { kind: 'page', name: 'local-development.md', title: 'Local development' },
        { kind: 'page', name: 'testing.md', title: 'Testing' },
      ],
    },
    {
      kind: 'folderPage',
      name: 'runbooks',
      title: 'Runbooks',
      children: [
        { kind: 'page', name: 'database-failover.md', title: 'Database failover' },
        { kind: 'page', name: 'incident-response.md', title: 'Incident response' },
      ],
    },
    {
      kind: 'plainFolder',
      name: 'adr',
      children: [
        { kind: 'page', name: '0001-record-architecture-decisions.md', title: 'Record architecture decisions' },
        { kind: 'page', name: '0002-use-postgres-for-events.md', title: 'Use Postgres for events' },
      ],
    },
    { kind: 'page', name: 'glossary.md', title: 'Glossary' },
  ],
};
