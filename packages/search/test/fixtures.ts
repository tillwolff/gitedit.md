import type { FullTextDocument, QuickOpenPageEntry } from '../src/index';

/** design-specs/QuickOpen.md §8: the board's PAGES, HEADINGS and RECENT (paths are relative to `docs/`). */
const PAGES: [title: string, path: string][] = [
  ['Platform docs', 'README.md'],
  ['Getting started', 'getting-started.md'],
  ['Architecture', 'architecture/README.md'],
  ['Backend services', 'architecture/backend.md'],
  ['Data model', 'architecture/data-model.md'],
  ['Web client', 'architecture/web-client.md'],
  ['Deploy to production', 'guides/deploy.md'],
  ['Local development', 'guides/local-development.md'],
  ['Testing', 'guides/testing.md'],
  ['Runbooks', 'runbooks/README.md'],
  ['Incident response', 'runbooks/incident-response.md'],
  ['Database failover', 'runbooks/database-failover.md'],
  ['Record architecture decisions', 'adr/0001-record-architecture-decisions.md'],
  ['Use Postgres for events', 'adr/0002-use-postgres-for-events.md'],
  ['Glossary', 'glossary.md'],
];

const HEADINGS: [text: string, pageTitle: string][] = [
  ['Pipeline', 'Deploy to production'],
  ['Deploy steps', 'Deploy to production'],
  ['Environments', 'Deploy to production'],
  ['Roll back', 'Deploy to production'],
  ['Hotfixes', 'Incident response'],
  ['Roll back a deploy', 'Incident response'],
  ['Start the services', 'Local development'],
  ['Seed the database', 'Local development'],
  ['Failover checklist', 'Database failover'],
];

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export const BOARD_PAGES: QuickOpenPageEntry[] = PAGES.map(([title, path]) => ({
  title,
  path: `docs/${path}`,
  headings: [
    { text: title, anchor: slug(title), level: 1 },
    ...HEADINGS.filter(([, page]) => page === title).map(([text]) => ({ text, anchor: slug(text), level: 2 })),
  ],
}));

export const BOARD_RECENT = ['docs/guides/deploy.md', 'docs/architecture/backend.md', 'docs/guides/local-development.md', 'docs/runbooks/incident-response.md'];

export const BOARD_CURRENT_PAGE = 'docs/guides/deploy.md';

// --- synthetic corpus for the benchmark --------------------------------------------------------------------------

const VOCAB = (
  'deploy production backend services database failover incident response runbook kubernetes cluster monitoring alerts ' +
  'pipeline release testing local development architecture data model web client auth oauth token cache queue worker ' +
  'schema migration backup restore gateway api events postgres redis metrics logging tracing security policy onboarding ' +
  'glossary overview guide reference troubleshooting configuration network storage billing invoices payments search index ' +
  'scheduler cron jobs batch stream kafka topic consumer producer frontend design system tokens accessibility review ' +
  'checklist template roadmap quarterly planning retro postmortem sla slo error budget dashboard grafana prometheus loki ' +
  'terraform helm chart secrets vault rotation certificates tls dns cdn edge latency throughput capacity scaling autoscaler ' +
  'Übersicht Schlüssel Bereitstellung Datenbank Konfiguration 設定 デプロイ データベース'
).split(/\s+/);

const COMMON_HEADINGS = ['Overview', 'Prerequisites', 'Steps', 'See also', 'Troubleshooting', 'Rollback', 'Configuration', 'FAQ', 'Examples', 'Next steps'];

/** Deterministic synthetic docs corpus: `n` pages, 1–4 folder levels, 0–8 headings each (about half of them common). */
export function syntheticCorpus(n: number, seed = 1): QuickOpenPageEntry[] {
  let s = seed >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);
  const out: QuickOpenPageEntry[] = [];
  for (let i = 0; i < n; i++) {
    const dirs = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => `${pick(VOCAB).toLowerCase()}${rnd() < 0.3 ? `-${Math.floor(rnd() * 50)}` : ''}`);
    const words = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(VOCAB));
    const title = cap(words.join(' '));
    const path = `docs/${dirs.join('/')}/${words.join('-').toLowerCase()}-${i}.md`;
    const headings = Array.from({ length: Math.floor(rnd() * 9) }, (_, j) => {
      const text = rnd() < 0.5 ? pick(COMMON_HEADINGS) : cap(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(VOCAB)).join(' '));
      return { text, anchor: `${slug(text)}-${j}`, level: 2 + Math.floor(rnd() * 2) };
    });
    out.push({ path, title, headings });
  }
  return out;
}

// --- synthetic corpus for the full-text benchmark ----------------------------------------------------------------

const SYLLABLES = 'ka ri to mel an dor vex pli sun ar te qua lo ni ber gas fon ul tra sem pe chi rov dal ix'.split(' ');

/**
 * Deterministic synthetic page bodies for the full-text benchmark: `n` pages of about `words` words each, drawn from
 * the quick-open vocabulary plus 20,000 generated words with a Zipf-like distribution (a few words occur everywhere,
 * most are rare), split into paragraphs under 2–8 headings. About a fifth of the pages carry tags and a status.
 */
export function syntheticFullTextCorpus(n: number, words = 700, seed = 3): FullTextDocument[] {
  let s = seed >>> 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  const generated = Array.from({ length: 20_000 }, () =>
    Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => SYLLABLES[Math.floor(rnd() * SYLLABLES.length)]!).join(''),
  );
  const vocab = [...'the a to of and in is for on with that it be as by this are or from'.split(' '), ...VOCAB, ...generated];
  // Zipf-ish: index = floor(V ^ u) - 1 skews toward the front.
  const word = () => vocab[Math.min(vocab.length - 1, Math.floor(Math.pow(vocab.length, rnd())) - 1)]!;
  const pages = syntheticCorpus(n, seed);
  return pages.map((p, i) => {
    const parts: string[] = [p.title];
    const headings: { offset: number; text: string; anchor: string }[] = [];
    let len = p.title.length + 1;
    const sections = Math.max(1, p.headings?.length ?? 0);
    for (let h = 0; h < sections; h++) {
      const ht = p.headings?.[h];
      if (ht) {
        headings.push({ offset: len, text: ht.text, anchor: ht.anchor });
        parts.push(ht.text);
        len += ht.text.length + 1;
      }
      const para = Array.from({ length: Math.floor(words / sections) }, word).join(' ') + '.';
      parts.push(para);
      len += para.length + 1;
    }
    const tagged = i % 5 === 0;
    return {
      path: p.path,
      title: p.title,
      text: parts.join('\n'),
      headings,
      ...(tagged ? { tags: [pickFrom(['ops', 'api', 'guide', 'security'], i)], status: pickFrom(['draft', 'published', 'review'], i) } : {}),
    };
  });
}

const pickFrom = <T>(xs: readonly T[], i: number): T => xs[i % xs.length]!;
