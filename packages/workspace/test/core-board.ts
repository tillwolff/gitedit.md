/** Repository content matching the design boards (PageTree §8, Folder §8, Setup §8) for the in-memory ports. */

const page = (title: string, extra = '') => `---\ntitle: ${title}\n${extra}---\n\n# ${title}\n\nText.\n`;

export const BOARD_FILES: Readonly<Record<string, string>> = {
  'README.md': '# acme/platform\n',
  'AGENTS.md': '# Agents\n',
  '.gitignore': 'node_modules/\n*.local.md\n',
  'docs/README.md': page('Platform docs'),
  'docs/getting-started.md': page('Getting started'),
  'docs/architecture/README.md': page('Architecture'),
  'docs/architecture/diagrams/overview.drawio.svg': '<svg/>',
  // no front matter: title from the H1 (fixture edge case)
  'docs/architecture/backend.md': '# Backend services\n\nServices.\n',
  'docs/architecture/web-client.md': page('Web client'),
  'docs/guides/deploy.md': page('Deploy to production', 'description: Ship a release from main to production.\n'),
  'docs/guides/local-development.md': page('Local development', 'description: Run the platform on your machine with Docker.\n'),
  'docs/guides/testing.md': page('Testing', 'description: Unit, contract and end-to-end tests, and when to run them.\n'),
  'docs/runbooks/README.md': page('Runbooks'),
  'docs/runbooks/database-failover.md': page('Database failover'),
  'docs/runbooks/incident-response.md': page('Incident response'),
  'docs/adr/0001-record-architecture-decisions.md': page('Record architecture decisions'),
  'docs/adr/0002-use-postgres-for-events.md': page('Use Postgres for events'),
  'docs/glossary.md': page('Glossary'),
  'docs/notes.local.md': '# ignored by git\n',
  'apps/web/README.md': '# Web\n',
  'apps/web/src/main.ts': 'export {};\n',
};

/** Uncommitted changes as on the Changes board: backend M, data-model A (untracked, draft), deploy M, pipeline.png A. */
export const BOARD_CHANGES: Readonly<Record<string, string>> = {
  'docs/architecture/backend.md': '# Backend services\n\nServices, now with more.\n',
  'docs/architecture/data-model.md': page('Data model', 'status: draft\ndescription: Tables, events and how they relate.\n'),
  'docs/guides/deploy.md': page('Deploy to production', 'description: Ship a release from main to production.\n') + '\nMore.\n',
  'docs/guides/deploy.assets/pipeline.png': '\u0089PNG',
};

/** Setup board §8: Markdown files per top-level folder (root total 178). */
export function setupBoardFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (folder: string, n: number) => {
    for (let i = 0; i < n; i++) out[`${folder}/doc-${i}.md`] = `# ${folder} ${i}\n`;
  };
  for (const [p, c] of Object.entries(BOARD_FILES)) if (p.startsWith('docs/') && p.endsWith('.md') && !p.endsWith('.local.md')) out[p] = c;
  out['docs/architecture/data-model.md'] = BOARD_CHANGES['docs/architecture/data-model.md']!;
  add('.github', 3);
  add('apps', 61);
  add('infra', 9);
  add('packages', 87);
  out['README.md'] = '# acme/platform\n';
  out['AGENTS.md'] = '# Agents\n';
  out['CONTRIBUTING.md'] = '# Contributing\n';
  out['node_modules/x/README.md'] = '# dependency\n';
  out['.gitignore'] = 'node_modules/\n';
  return out;
}
