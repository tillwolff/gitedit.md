// The commit graph of the sample repository.
//
// Commits with a `designSha` appear on the design boards (History, Compare, CommitPicker, MergeStart).
// git cannot produce those exact hashes, so the manifest maps each design hash to the real one.
//
//   main (local)            ... 7d3a1f2 ── M1 ── M2 ── 9c41e07                       (3 commits docs/deploy-guide lacks)
//   origin/main                                        9c41e07 ── X1 ── X2 ── X3    (local main is behind by 3)
//   docs/deploy-guide       7d3a1f2 ── a8f2c61 ── 5b20d4e                            (origin/docs/deploy-guide = 7d3a1f2: ahead 2)
//   docs/adr-template       9c41e07 ── 3f0a9c2 ── e41b2d0                            (origin = 3f0a9c2: ahead 1)
//   docs/runbook-cleanup    7d3a1f2 ── c77e1a4                                       (in sync with origin)
//   origin/docs/api-reference   9c41e07 ── d02f7aa                                   (remote only)
//   origin/feature/search-v2    7d3a1f2 ── S1                                        (remote only)
//   origin/release/3.2          7d3a1f2 ── b19d0f3                                   (remote only)

import { at, encodeText } from './util.mjs';
import * as C from './content.mjs';
import { monorepoFiles, gitEditConfig, frontMatterSchema, apiClientTs } from './monorepo.mjs';
import { overviewDrawio } from './assets.mjs';
import { edgeCaseFiles } from './edge-cases.mjs';
import { syntheticPages } from './synthetic.mjs';

export const PEOPLE = {
  maria: { name: 'Maria Keller', email: 'maria.keller@acme.example', tz: '+0200' },
  jonas: { name: 'Jonas Brandt', email: 'jonas.brandt@acme.example', tz: '+0200' },
  priya: { name: 'Priya Shah', email: 'priya.shah@acme.example', tz: '+0100' },
};

/** The person using the app on this machine ("As Maria Keller" on the Changes board). */
export const LOCAL_USER = PEOPLE.maria;

const t = (s) => encodeText(s);

/**
 * @param {{edgeCases: boolean, pages: number}} opts
 * @returns {{commits: object[], local: Record<string,string>, remote: Record<string,string>, upstream: Record<string,string>, tags: object[]}}
 */
export function buildHistory(opts) {
  const commits = [];
  const c = (key, def) => {
    const author = PEOPLE[def.author];
    const committer = PEOPLE[def.committer ?? def.author];
    const authorAt = at(def.date, author.tz);
    const committerAt = def.committed ? at(def.committed, committer.tz) : at(def.date, committer.tz);
    const ops = [];
    for (const [path, data] of Object.entries(def.put ?? {})) ops.push({ path, data: Buffer.isBuffer(data) ? data : t(data) });
    if (def.putMap) for (const [path, data] of def.putMap) ops.push({ path, data });
    for (const path of def.del ?? []) ops.push({ path, delete: true });
    commits.push({
      key,
      designSha: def.designSha ?? null,
      message: def.message,
      author,
      authorAt,
      committer,
      committerAt,
      parent: def.parent ?? null,
      merge: def.merge ?? null,
      ops,
    });
    return key;
  };

  // --- main, June to September -------------------------------------------------------------
  c('monorepo', { author: 'maria', date: '2026-06-01T09:30', message: 'chore: set up the platform monorepo', putMap: monorepoFiles() });
  let tip = 'monorepo';
  if (opts.pages > 0) {
    tip = c('generated', {
      author: 'maria',
      date: '2026-06-01T11:00',
      parent: tip,
      message: `docs: add generated reference pages\n\n${opts.pages} synthetic pages for performance tests (tools/fixture-repo --pages ${opts.pages}).`,
      putMap: syntheticPages(opts.pages),
    });
  }
  tip = c('docs-home', {
    author: 'maria',
    date: '2026-06-02T14:10',
    parent: tip,
    message: 'docs: add docs home and getting started\n\nAlso adds the GitEdit.md config, with docs/ as the docs root.',
    put: {
      'docs/README.md': C.homePage('first'),
      'docs/getting-started.md': C.gettingStartedPage('first'),
      '.gitedit/config.yml': gitEditConfig,
      '.gitedit/frontmatter.schema.json': frontMatterSchema,
    },
  });
  tip = c('adr-1', {
    author: 'jonas',
    date: '2026-06-09T10:05',
    parent: tip,
    message: 'docs: record architecture decisions',
    put: { 'docs/adr/0001-record-architecture-decisions.md': encodeText(C.adr1Page('base'), { eol: 'crlf' }) },
  });
  tip = c('architecture', {
    author: 'jonas',
    date: '2026-06-16T16:20',
    parent: tip,
    message: 'docs: add architecture overview',
    put: {
      'docs/architecture/README.md': C.architecturePage(1),
      'docs/architecture/backend.md': C.backendPage('old'),
      'docs/architecture/web-client.md': encodeText(C.webClientPage, { bom: true }),
      'docs/architecture/diagrams/overview.drawio.svg': overviewDrawio(1),
    },
  });
  tip = c('adr-2', {
    author: 'jonas',
    date: '2026-06-23T11:00',
    parent: tip,
    message: 'docs: use Postgres for events',
    put: { 'docs/adr/0002-use-postgres-for-events.md': C.adr2Page },
  });
  tip = c('runbooks', {
    author: 'maria',
    date: '2026-06-30T15:45',
    parent: tip,
    message: 'docs: add incident and failover runbooks',
    put: {
      'docs/runbooks/README.md': C.runbooksIndexPage,
      'docs/runbooks/incident-response.md': C.incidentPage('base'),
      'docs/runbooks/database-failover.md': C.failoverPage('base'),
    },
  });
  tip = c('glossary', { author: 'maria', date: '2026-07-07T10:30', parent: tip, message: 'docs: add glossary', put: { 'docs/glossary.md': C.glossaryPage('base') } });
  tip = c('first-deploy-guide', {
    designSha: '0c11b7f',
    author: 'priya',
    date: '2026-07-14T13:20',
    parent: tip,
    message: 'docs: first deploy guide',
    put: { 'docs/deploy.md': C.deployPage('v1') },
  });
  tip = c('setup-guide', {
    author: 'priya',
    date: '2026-07-21T09:50',
    parent: tip,
    message: 'docs: add setup guide',
    put: { 'docs/guides/setup.md': C.localDevPage('setup'), 'docs/getting-started.md': C.gettingStartedPage('setup') },
  });
  const v212 = tip;
  tip = c('overview-v2', {
    author: 'jonas',
    date: '2026-08-05T17:10',
    parent: tip,
    message: 'docs: redraw the architecture overview with search',
    put: { 'docs/architecture/diagrams/overview.drawio.svg': overviewDrawio(2), 'docs/architecture/README.md': C.architecturePage(2) },
  });
  tip = c('smoke-tests', {
    designSha: '91d4c3b',
    author: 'jonas',
    date: '2026-08-11T10:15',
    parent: tip,
    message: 'docs: document staging smoke tests',
    put: { 'docs/deploy.md': C.deployPage('v2') },
  });
  // A pull request merged with a merge commit, so the graph is not linear.
  const testing = c('testing-guide', {
    author: 'jonas',
    date: '2026-08-19T14:30',
    parent: tip,
    message: 'docs: add testing guide',
    put: { 'docs/guides/testing.md': encodeText(C.testingPage('first'), { finalNewline: false }) },
  });
  tip = c('merge-testing-guide', {
    author: 'maria',
    date: '2026-08-20T09:05',
    parent: tip,
    merge: testing,
    message: 'Merge pull request #41 from acme/docs/testing-guide\n\ndocs: add testing guide',
    put: { 'docs/guides/testing.md': encodeText(C.testingPage('first'), { finalNewline: false }) },
  });
  if (opts.edgeCases) {
    tip = c('style-guide', {
      author: 'maria',
      date: '2026-08-25T10:40',
      parent: tip,
      message: 'docs: add a style guide for the docs',
      putMap: edgeCaseFiles(),
    });
  }
  tip = c('move-deploy-guide', {
    designSha: '2e9c0aa',
    author: 'priya',
    date: '2026-08-30T11:05',
    parent: tip,
    message: 'docs: move deploy guide into guides/',
    del: ['docs/deploy.md'],
    put: {
      'docs/guides/deploy.md': C.deployPage('v3'),
      'docs/guides/testing.md': encodeText(C.testingPage('moved'), { finalNewline: false }),
      'docs/README.md': C.homePage('moved'),
    },
  });
  const fork = c('deploy-freeze', {
    designSha: '7d3a1f2',
    author: 'maria',
    date: '2026-09-12T16:25',
    parent: tip,
    message: 'docs: add Friday deploy freeze',
    put: { 'docs/guides/deploy.md': C.deployPage('v4') },
  });

  // --- side branches from the fork point ------------------------------------------------------
  c('release-notes-3.2', {
    designSha: 'b19d0f3',
    author: 'priya',
    committer: 'maria',
    date: '2026-09-14T11:00',
    committed: '2026-09-14T12:30',
    parent: fork,
    message: 'docs: release notes for 3.2',
    put: { 'docs/releases/3.2.md': C.releaseNotes32Page },
  });
  c('merge-failover-runbooks', {
    designSha: 'c77e1a4',
    author: 'jonas',
    date: '2026-09-18T15:30',
    parent: fork,
    message: 'docs: merge failover runbooks',
    put: { 'docs/runbooks/incident-response.md': C.incidentPage('cleanup'), 'docs/runbooks/database-failover.md': C.failoverPage('cleanup') },
  });
  const m1 = c('backend-scaling', {
    author: 'jonas',
    date: '2026-09-21T14:15',
    parent: fork,
    message: 'docs: update backend scaling and service owners',
    put: { 'docs/architecture/backend.md': C.backendPage('new') },
  });
  c('search-v2', {
    author: 'priya',
    date: '2026-09-22T10:10',
    parent: fork,
    message: 'feat(search): prototype v2 ranking',
    put: {
      'packages/search/src/ranking.ts':
        "export function score(doc, now) {\n  const ageDays = (now - doc.updatedAt) / 86400000;\n  return doc.relevance / (1 + ageDays / 30);\n}\n",
    },
  });
  const d1 = c('rename-setup-guide', {
    designSha: 'a8f2c61',
    author: 'priya',
    date: '2026-09-23T17:05',
    committed: '2026-09-24T08:55',
    parent: fork,
    message: 'docs: rename setup guide to local development',
    del: ['docs/guides/setup.md'],
    put: {
      'docs/guides/local-development.md': C.localDevPage('localdev'),
      'docs/getting-started.md': C.gettingStartedPage('localdev'),
      'docs/glossary.md': C.glossaryPage('mine'),
    },
  });
  const d2 = c('link-hotfix-process', {
    designSha: '5b20d4e',
    author: 'jonas',
    date: '2026-09-24T11:42',
    parent: d1,
    message: 'docs: link hotfix process from deploy guide',
    put: { 'docs/guides/deploy.md': C.deployPage('head') },
  });
  const m2 = c('release-dashboard', {
    author: 'priya',
    date: '2026-09-25T10:30',
    parent: m1,
    message: 'docs: point deploy guide at the release dashboard',
    put: { 'docs/guides/deploy.md': C.deployPage('theirs'), 'docs/glossary.md': C.glossaryPage('theirs') },
  });
  const m3 = c('runbooks-index', {
    designSha: '9c41e07',
    author: 'maria',
    date: '2026-09-27T09:20',
    parent: m2,
    message: 'docs: update runbooks index',
    put: { 'docs/runbooks/incident-response.md': C.incidentPage('indexed'), 'docs/runbooks/database-failover.md': C.failoverPage('indexed') },
  });
  c('api-reference', {
    designSha: 'd02f7aa',
    author: 'jonas',
    date: '2026-09-26T18:05',
    committed: '2026-09-27T11:30',
    parent: m3,
    message: 'docs: add API reference skeleton',
    put: { 'docs/api/README.md': C.apiReferencePage },
  });
  const a1 = c('adr-numbering', {
    designSha: '3f0a9c2',
    author: 'maria',
    date: '2026-09-26T15:00',
    committed: '2026-09-27T16:10',
    parent: m3,
    message: 'docs: explain ADR numbering',
    put: { 'docs/adr/0001-record-architecture-decisions.md': encodeText(C.adr1Page('numbering'), { eol: 'crlf' }) },
  });
  c('adr-template', {
    designSha: 'e41b2d0',
    author: 'maria',
    date: '2026-09-27T16:40',
    parent: a1,
    message: 'docs: add ADR template',
    put: { '.gitedit/templates/adr.md': C.adrTemplate },
  });
  // origin/main moved on after Maria last pulled: local main is 3 behind.
  const x1 = c('getting-started-typos', {
    author: 'priya',
    date: '2026-09-28T09:12',
    parent: m3,
    message: 'docs: fix typos in getting started',
    put: { 'docs/getting-started.md': C.gettingStartedPage('setup', true) },
  });
  const x2 = c('api-retries', {
    author: 'jonas',
    date: '2026-09-28T14:40',
    parent: x1,
    message: 'fix(api): retry idempotent requests',
    put: { 'apps/api/src/client.ts': apiClientTs('retry') },
  });
  c('adr-search-indexing', {
    author: 'maria',
    date: '2026-09-29T10:05',
    parent: x2,
    message: 'docs: add ADR for search indexing',
    put: { 'docs/adr/0003-index-search-in-postgres.md': C.adr3Page },
  });

  // Order by committer time; parents must come first in the fast-import stream.
  commits.sort((a, b) => a.committerAt.epoch - b.committerAt.epoch);
  const seen = new Set();
  for (const k of commits) {
    for (const p of [k.parent, k.merge]) if (p && !seen.has(p)) throw new Error(`commit ${k.key} comes before its parent ${p}`);
    seen.add(k.key);
  }

  return {
    commits,
    local: {
      main: m3,
      'docs/deploy-guide': d2,
      'docs/adr-template': 'adr-template',
      'docs/runbook-cleanup': 'merge-failover-runbooks',
    },
    remote: {
      main: 'adr-search-indexing',
      'docs/deploy-guide': fork,
      'docs/adr-template': a1,
      'docs/runbook-cleanup': 'merge-failover-runbooks',
      'docs/api-reference': 'api-reference',
      'feature/search-v2': 'search-v2',
      'release/3.2': 'release-notes-3.2',
    },
    upstream: {
      main: 'main',
      'docs/deploy-guide': 'docs/deploy-guide',
      'docs/adr-template': 'docs/adr-template',
      'docs/runbook-cleanup': 'docs/runbook-cleanup',
    },
    tags: [
      { name: 'v2.12.0', target: v212, annotated: false },
      {
        name: 'v2.13.0',
        target: fork,
        annotated: true,
        tagger: PEOPLE.maria,
        taggerAt: at('2026-09-15T09:00', PEOPLE.maria.tz),
        message: 'Release 2.13.0\n',
      },
    ],
    currentBranch: 'docs/deploy-guide',
  };
}

/** HEAD reflog entries for "Recent" branches on the BranchPicker board (main 2 days ago, docs/adr-template 3 days ago). */
export const CHECKOUTS = [
  { from: 'main', to: 'docs/deploy-guide', when: '2026-09-24T12:10' },
  { from: 'docs/deploy-guide', to: 'docs/adr-template', when: '2026-09-27T15:55' },
  { from: 'docs/adr-template', to: 'main', when: '2026-09-28T09:30' },
  { from: 'main', to: 'docs/deploy-guide', when: '2026-09-30T09:05' },
];

/** Times of the operations the --state options run on top of the checkout. */
export const STATE_TIMES = {
  commitStaged: '2026-09-30T10:12',
  stash: '2026-09-30T10:18',
  merge: '2026-09-30T10:20',
};

export const STAGED_COMMIT_MESSAGE = 'docs: explain the deploy pipeline';
