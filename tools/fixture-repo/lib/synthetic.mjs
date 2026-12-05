// Large synthetic docs tree for the NFR-02 performance test (--pages N).
// Deterministic for a given N: the same N always gives the same files.

import { mulberry32, encodeText } from './util.mjs';

export const SYNTHETIC_ROOT = 'docs/generated';

const AREAS = [
  'billing', 'identity', 'deployments', 'observability', 'storage', 'networking', 'search',
  'notifications', 'analytics', 'compliance', 'mobile', 'integrations', 'payments', 'scheduling',
  'messaging', 'reporting', 'security', 'catalog', 'checkout', 'support',
];
const VERBS = [
  'configure', 'monitor', 'migrate', 'debug', 'scale', 'secure', 'test', 'deploy', 'rotate',
  'archive', 'import', 'export', 'audit', 'tune', 'restore', 'troubleshoot', 'enable', 'disable',
];
const NOUNS = [
  'webhooks', 'api-keys', 'quotas', 'workers', 'queues', 'caches', 'tokens', 'alerts', 'dashboards',
  'replicas', 'backups', 'indexes', 'schemas', 'feature-flags', 'rate-limits', 'certificates',
  'regions', 'tenants', 'events', 'retries', 'timeouts', 'logs', 'traces', 'budgets', 'exports',
];
const OWNERS = ['@platform-team', '@sre-team', '@web-team', '@search-team', '@billing-team', '@data-team'];
const TAGS = ['how-to', 'reference', 'concept', 'operations', 'api', 'security', 'performance', 'onboarding'];
const WORDS = (
  'the service stores each request in a queue and a worker picks it up within seconds when the load ' +
  'grows the pool scales out and the dashboard shows the current lag every change is reviewed before ' +
  'it reaches production and the team on call gets an alert if the error rate goes above the budget'
).split(' ');

function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Build N pages under docs/generated/ (N counts every Markdown file, folder pages included).
 * Nesting: generated/<area>/<topic>/<page>.md, some topics with README.md (folder pages), some plain
 * folders, and some pages with their own child folder (depth 4).
 * @returns {Map<string, Buffer>}
 */
export function syntheticPages(n) {
  const rnd = mulberry32(0x5eed ^ n);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const files = new Map();
  let count = 0;

  const sentence = () => {
    const len = int(8, 18);
    const start = int(0, WORDS.length - len);
    return cap(WORDS.slice(start, start + len).join(' ')) + '.';
  };
  const paragraph = () => Array.from({ length: int(2, 4) }, sentence).join(' ');
  const date = () => `2026-${String(int(1, 9)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`;
  const status = () => {
    const r = rnd();
    return r < 0.85 ? 'published' : r < 0.95 ? 'draft' : 'deprecated';
  };

  const page = (title, { siblings = [], depthToDocs }) => {
    const tags = Array.from(new Set([pick(TAGS), pick(TAGS)])).join(', ');
    const L = [
      '---',
      `title: ${title}`,
      `description: ${sentence()}`,
      `owner: "${pick(OWNERS)}"`,
      `status: ${status()}`,
      `last_reviewed: ${date()}`,
      `tags: [${tags}]`,
      '---',
      '',
      `# ${title}`,
      '',
      paragraph(),
    ];
    const sections = int(2, 4);
    for (let s = 0; s < sections; s += 1) {
      L.push('', `## ${cap(pick(VERBS))} ${pick(NOUNS).replace(/-/g, ' ')}`, '', paragraph());
      const r = rnd();
      if (r < 0.25) L.push('', '```bash', `acme ${pick(VERBS)} ${pick(NOUNS)} --env staging`, '```');
      else if (r < 0.4) L.push('', '| Setting | Default |', '| --- | --- |', `| \`${pick(NOUNS)}.limit\` | ${int(1, 500)} |`);
      else if (r < 0.55) L.push('', `- ${sentence()}`, `- ${sentence()}`);
    }
    if (siblings.length) {
      const s = pick(siblings);
      L.push('', `See also [${s.title}](${s.href}).`);
    }
    L.push('', `Back to the [platform docs](${'../'.repeat(depthToDocs)}README.md).`);
    return encodeText(L.join('\n') + '\n');
  };

  const add = (path, buf) => {
    files.set(path, buf);
    count += 1;
  };

  add(
    `${SYNTHETIC_ROOT}/README.md`,
    encodeText(
      [
        '---',
        'title: Generated reference',
        `description: ${n} generated pages for performance tests.`,
        'owner: "@platform-team"',
        'status: published',
        '---',
        '',
        '# Generated reference',
        '',
        'Synthetic pages created by `tools/fixture-repo/create.mjs --pages`.',
        '',
      ].join('\n'),
    ),
  );

  for (let a = 0; count < n; a += 1) {
    const areaSlug = AREAS[a % AREAS.length] + (a >= AREAS.length ? `-${Math.floor(a / AREAS.length) + 1}` : '');
    const areaDir = `${SYNTHETIC_ROOT}/${areaSlug}`;
    if (count < n) add(`${areaDir}/README.md`, page(cap(areaSlug.replace(/-/g, ' ')), { depthToDocs: 2 }));
    const topics = int(6, 16);
    for (let t = 0; t < topics && count < n; t += 1) {
      const topicSlug = `${pick(NOUNS)}-${t + 1}`;
      const topicDir = `${areaDir}/${topicSlug}`;
      if (rnd() < 0.6 && count < n) add(`${topicDir}/README.md`, page(cap(topicSlug.replace(/-/g, ' ')), { depthToDocs: 3 }));
      const pages = int(8, 40);
      const names = [];
      for (let p = 0; p < pages; p += 1) {
        let slug = `${pick(VERBS)}-${pick(NOUNS)}`;
        while (names.some((x) => x.slug === slug)) slug += `-${p}`;
        // About 6% of the pages have child pages: they are folder pages (<slug>/README.md).
        const kids = rnd() < 0.06 ? int(2, 5) : 0;
        names.push({ slug, kids, title: cap(slug.replace(/-/g, ' ')) });
      }
      const siblings = names.map((x) => ({ title: x.title, href: x.kids ? `${x.slug}/README.md` : `${x.slug}.md` }));
      for (const x of names) {
        if (count >= n) break;
        if (!x.kids) {
          add(`${topicDir}/${x.slug}.md`, page(x.title, { siblings, depthToDocs: 3 }));
          continue;
        }
        const up = siblings.map((s) => ({ title: s.title, href: `../${s.href}` }));
        add(`${topicDir}/${x.slug}/README.md`, page(x.title, { siblings: up, depthToDocs: 4 }));
        for (let k = 0; k < x.kids && count < n; k += 1) {
          const kslug = `${pick(VERBS)}-${pick(NOUNS)}-${k + 1}`;
          add(
            `${topicDir}/${x.slug}/${kslug}.md`,
            page(cap(kslug.replace(/-/g, ' ')), { siblings: [{ title: x.title, href: 'README.md' }], depthToDocs: 4 }),
          );
        }
      }
    }
  }
  return files;
}
