/** Merge fixtures (design-specs/MergeStart.md §8, Merge.md §8): main (theirs) into docs/deploy-guide (mine). */
import type { ConflictRegion, Resolution } from '@gitedit/diff';

export interface MockConflictPage {
  readonly path: string;
  readonly displayPath: string;
  readonly title: string;
  /** Result skeleton: clean text chunks and region placeholders `{{region:<id>}}`. */
  readonly skeleton: string;
  readonly regions: readonly ConflictRegion[];
  readonly initial: Readonly<Record<string, Resolution | null>>;
}

const highlights = (text: string, words: readonly string[]) =>
  words.map((w) => {
    const from = text.indexOf(w);
    return { from, to: from + w.length };
  });

const step = (n: string, where: string, time: string) => `${n} Watch the **deploy-staging** job ${where}. It takes about ${time}.`;
const MINE2 = step('2.', 'in CI', '8 minutes');
const THEIRS2 = step('2.', 'in the release dashboard', '12 minutes');

const INTRO_MINE = `This guide walks through shipping a release of the platform, from a
merged pull request to production. It takes about 20 minutes and
needs the \`deployer\` role.`;
const INTRO_THEIRS = `This guide walks through shipping a release. It takes about 20
minutes and needs the \`deployer\` and \`release-manager\` roles.`;

export const MOCK_MERGE_PAGES: readonly MockConflictPage[] = [
  {
    path: 'docs/guides/deploy.md',
    displayPath: 'guides/deploy.md',
    title: 'Deploy to production',
    skeleton: `# Deploy to production

{{region:deploy-1}}

> [!WARNING]
> Deploys are frozen on Fridays after 14:00 UTC. Use the
> [hotfix process](../runbooks/incident-response.md) instead.

## Deploy steps

1. Tag the release from \`main\` and push the tag:

   \`\`\`bash
   git tag -a v2.14.0 -m "Release 2.14.0"
   git push origin v2.14.0
   \`\`\`
{{region:deploy-2}}
3. Run the smoke tests against staging.
4. Promote the build to production once the smoke tests pass.
`,
    regions: [
      {
        id: 'deploy-1',
        index: 1,
        contextHeading: 'Deploy to production',
        summaryLabel: 'Intro and warning',
        startLine: 12,
        base: 'This guide walks through shipping a release. It takes about 20\nminutes and needs the `deployer` role.',
        mine: INTRO_MINE,
        theirs: INTRO_THEIRS,
        mineHighlights: highlights(INTRO_MINE, [' of the platform, from a\nmerged pull request to production']),
        theirsHighlights: highlights(INTRO_THEIRS, ['and `release-manager` roles']),
      },
      {
        id: 'deploy-2',
        index: 2,
        contextHeading: 'Deploy steps',
        summaryLabel: null,
        startLine: 43,
        base: '2. Watch the deploy job in CI.',
        mine: MINE2,
        theirs: THEIRS2,
        mineHighlights: highlights(MINE2, ['in CI', '8 minutes']),
        theirsHighlights: highlights(THEIRS2, ['in the release dashboard', '12 minutes']),
      },
    ],
    initial: { 'deploy-1': { kind: 'mine' }, 'deploy-2': null },
  },
  {
    path: 'docs/glossary.md',
    displayPath: 'glossary.md',
    title: 'Glossary',
    skeleton: `# Glossary

{{region:glossary-1}}

**Smoke test**: a short test run against a fresh deploy.
`,
    regions: [
      {
        id: 'glossary-1',
        index: 1,
        contextHeading: 'Glossary',
        summaryLabel: null,
        startLine: 3,
        base: '**Deploy freeze**: a window without deploys.',
        mine: '**Deploy freeze**: a window in which no production deploys happen.',
        theirs: '**Deploy freeze**: Fridays after 14:00 UTC; use the hotfix process instead.',
        mineHighlights: highlights('**Deploy freeze**: a window in which no production deploys happen.', ['a window in which no production deploys happen']),
        theirsHighlights: highlights('**Deploy freeze**: Fridays after 14:00 UTC; use the hotfix process instead.', [
          'Fridays after 14:00 UTC; use the hotfix process instead',
        ]),
      },
    ],
    initial: { 'glossary-1': null },
  },
];

export const MOCK_MERGE_CLEAN = [
  {
    path: 'docs/architecture/backend.md',
    displayPath: 'architecture/backend.md',
    title: 'Backend services',
    kind: 'page' as const,
    pagePath: 'docs/architecture/backend.md',
    status: 'M' as const,
    additions: 10,
    deletions: 8,
  },
  {
    path: 'docs/runbooks/incident-response.md',
    displayPath: 'runbooks/incident-response.md',
    title: 'Incident response',
    kind: 'page' as const,
    pagePath: 'docs/runbooks/incident-response.md',
    status: 'M' as const,
    additions: 3,
    deletions: 1,
  },
  {
    path: 'docs/runbooks/database-failover.md',
    displayPath: 'runbooks/database-failover.md',
    title: 'Database failover',
    kind: 'page' as const,
    pagePath: 'docs/runbooks/database-failover.md',
    status: 'A' as const,
    additions: 37,
    deletions: 0,
  },
];

/**
 * Not on the boards (`mergeAssets`): images merged with the pages, which the page tree hides by default. One merged
 * cleanly, one changed on both branches and needs a whole-file choice.
 */
export const MOCK_MERGE_CLEAN_ASSETS = [
  {
    path: 'docs/runbooks/incident-response.assets/escalation.png',
    displayPath: 'runbooks/incident-response.assets/',
    title: 'escalation.png',
    kind: 'asset' as const,
    pagePath: 'docs/runbooks/incident-response.md',
    status: 'A' as const,
    additions: 0,
    deletions: 0,
  },
];

export const MOCK_MERGE_FILE_CONFLICTS = [
  { path: 'docs/guides/deploy.assets/pipeline.png', displayPath: 'guides/deploy.assets/pipeline.png', title: 'pipeline.png' },
];
