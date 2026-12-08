import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createFullTextIndex, foldKey, parseFullTextQuery, tokenize, type FullTextDocument, type SearchHit } from '../src/index';
import { maxTypos, typoDistance } from '../src/fuzzy';

/** FR-SRCH-01 / D-32: full-text index, query syntax, ranking, snippets, filters. */

const DEPLOY: FullTextDocument = {
  path: 'docs/guides/deploy.md',
  title: 'Deploy to production',
  text: [
    'Deploy to production',
    'Every merge to main builds a release candidate. Production deploys are manual and need one approval.',
    'Pipeline',
    'The pipeline runs tests, builds the image and pushes it to the registry.',
    'Roll back',
    'To roll back, redeploy the previous image tag. Rollbacks take about two minutes.',
  ].join('\n'),
  headings: [
    { offset: 0, text: 'Deploy to production', anchor: 'deploy-to-production' },
    { offset: 122, text: 'Pipeline', anchor: 'pipeline' },
    { offset: 204, text: 'Roll back', anchor: 'roll-back' },
  ],
  tags: ['deploy', 'Operations'],
  status: 'published',
};

const FAILOVER: FullTextDocument = {
  path: 'docs/runbooks/database-failover.md',
  title: 'Database failover',
  text: 'Database failover\nPromote the replica when the primary is down. Then redeploy the backend so it picks up the new host.',
  tags: ['operations'],
  status: 'draft',
};

const GLOSSARY: FullTextDocument = {
  path: 'docs/glossary.md',
  title: 'Glossary',
  text: 'Glossary\nDeployment: a release running in an environment.\nÜbersicht: overview (German).\nデプロイ手順を確認します。',
};

const LOCAL: FullTextDocument = {
  path: 'docs/guides/local-development.md',
  title: 'Local development',
  text: 'Local development\nStart the services with docker compose. Seed the database before the first run.',
  status: 'Draft',
};

const corpus = () => {
  const index = createFullTextIndex();
  for (const d of [DEPLOY, FAILOVER, GLOSSARY, LOCAL]) index.upsert(d);
  return index;
};

const paths = (hits: readonly SearchHit[]) => hits.map((h) => h.path);
/** Snippet with marks in [brackets]. */
const marked = (h: SearchHit) => h.marks.reduceRight((s, m) => `${s.slice(0, m.from)}[${s.slice(m.from, m.to)}]${s.slice(m.to)}`, h.snippet);

describe('tokenizer', () => {
  it('splits word runs and keeps offsets into the original text', () => {
    expect(tokenize('Roll-back v2.13, now!')).toEqual([
      { key: 'roll', from: 0, to: 4 },
      { key: 'back', from: 5, to: 9 },
      { key: 'v2', from: 10, to: 12 },
      { key: '13', from: 13, to: 15 },
      { key: 'now', from: 17, to: 20 },
    ]);
  });

  it('folds case, diacritics and compatibility forms', () => {
    expect(foldKey('Übersicht')).toBe('ubersicht');
    expect(foldKey('Ｔｅｓｔ')).toBe('test');
    expect(foldKey('ﬁle')).toBe('file');
    expect(foldKey('café')).toBe(foldKey('café'));
  });

  it('segments Han and Kana runs into words, plain parts of a mixed run stay whole', () => {
    const keys = tokenize('API設計とデプロイ手順').map((t) => t.key);
    expect(keys[0]).toBe('api');
    expect(keys).toContain('デプロイ');
    expect(keys.length).toBeGreaterThan(3);
  });

  it('cuts very long runs', () => {
    expect(tokenize('a'.repeat(500))[0]!.key).toHaveLength(64);
  });

  it('offsets always cover the token text (property)', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 80 }), (s) => {
        let last = 0;
        for (const t of tokenize(s)) {
          expect(t.from).toBeGreaterThanOrEqual(last);
          expect(t.to).toBeGreaterThan(t.from);
          expect(t.key.length).toBeGreaterThan(0);
          last = t.to;
        }
      }),
    );
  });
});

describe('query syntax', () => {
  it('parses words, phrases, multi-token words and exclusions', () => {
    expect(parseFullTextQuery('Deploy "roll back" roll-back -draft -"old notes"').terms).toEqual([
      { keys: ['deploy'], prefix: true, exclude: false },
      { keys: ['roll', 'back'], prefix: false, exclude: false },
      { keys: ['roll', 'back'], prefix: true, exclude: false },
      { keys: ['draft'], prefix: true, exclude: true },
      { keys: ['old', 'notes'], prefix: false, exclude: true },
    ]);
  });

  it('ignores punctuation-only words and treats a lone exclusion as a word', () => {
    expect(parseFullTextQuery(' ... ').terms).toEqual([]);
    expect(parseFullTextQuery('-draft').terms).toEqual([{ keys: ['draft'], prefix: true, exclude: false }]);
    expect(parseFullTextQuery('"unclosed phrase').terms).toEqual([{ keys: ['unclosed', 'phrase'], prefix: false, exclude: false }]);
  });
});

describe('full-text query', () => {
  it('ANDs words and ranks title matches first', () => {
    const r = corpus().query('redeploy');
    expect(paths(r.hits).sort()).toEqual([DEPLOY.path, FAILOVER.path].sort());
    expect(r.total).toBe(2);
    expect(paths(corpus().query('redeploy backend').hits)).toEqual([FAILOVER.path]);
    expect(paths(corpus().query('database').hits)[0]).toBe(FAILOVER.path);
  });

  it('matches prefixes, below exact matches', () => {
    const r = corpus().query('deploy');
    expect(paths(r.hits)).toEqual([DEPLOY.path, GLOSSARY.path]);
    expect(marked(r.hits[1]!)).toContain('[Deployment]');
    expect(paths(corpus().query('depl').hits)).toContain(GLOSSARY.path);
  });

  it('ignores case and diacritics', () => {
    expect(paths(corpus().query('ubersicht').hits)).toEqual([GLOSSARY.path]);
    expect(paths(corpus().query('ÜBERSICHT').hits)).toEqual([GLOSSARY.path]);
  });

  it('finds Japanese words', () => {
    expect(paths(corpus().query('デプロイ').hits)).toEqual([GLOSSARY.path]);
  });

  it('requires phrases to be adjacent and in order', () => {
    expect(paths(corpus().query('"roll back"').hits)).toEqual([DEPLOY.path]);
    expect(paths(corpus().query('"back roll"').hits)).toEqual([]);
    expect(paths(corpus().query('roll-back').hits)).toEqual([DEPLOY.path]);
    expect(paths(corpus().query('"previous image"').hits)).toEqual([DEPLOY.path]);
    expect(paths(corpus().query('"image previous"').hits)).toEqual([]);
  });

  it('excludes pages with a negated word or phrase', () => {
    expect(paths(corpus().query('redeploy -replica').hits)).toEqual([DEPLOY.path]);
    expect(paths(corpus().query('redeploy -"previous image"').hits)).toEqual([FAILOVER.path]);
  });

  it('returns nothing for an empty query without filters', () => {
    expect(corpus().query('   ')).toEqual({ query: '   ', hits: [], total: 0, searched: false });
    expect(corpus().query('zzzq').searched).toBe(true);
  });

  it('cancels with CANCELLED', () => {
    const ac = new AbortController();
    ac.abort();
    expect(() => corpus().query('deploy', {}, { signal: ac.signal })).toThrowError(expect.objectContaining({ code: 'CANCELLED' }));
  });

  it('limits hits but counts every match', () => {
    const r = corpus().query('the', {}, { limit: 1 });
    expect(r.hits).toHaveLength(1);
    expect(r.total).toBe(3);
  });
});

describe('word forms and typos (F36)', () => {
  it('finds other forms of a word, ranked below the word itself', () => {
    // "deployed" occurs nowhere; "deploy", "deploys" and "Deployment" are its forms.
    const r = corpus().query('deployed');
    expect(paths(r.hits)).toEqual([DEPLOY.path, GLOSSARY.path]);
    expect(marked(r.hits[0]!)).toContain('[deploys]');
    expect(marked(r.hits[1]!)).toContain('[Deployment]');
    // "builds" finds "build" and "building"; the page with the word itself ranks first.
    const index = createFullTextIndex();
    index.upsert({ path: 'a.md', title: 'A', text: 'We are building the site.' });
    index.upsert({ path: 'b.md', title: 'B', text: 'Every merge builds a release.' });
    expect(paths(index.query('builds').hits)).toEqual(['b.md', 'a.md']);
    expect(paths(index.query('build').hits)).toEqual(['b.md', 'a.md']);
  });

  it('groups German forms on pages in German, by front matter or the query languages', () => {
    const index = createFullTextIndex();
    index.upsert({ path: 'de.md', title: 'Häuser', text: 'Alle Häuser der Straße.', lang: 'de-DE' });
    index.upsert({ path: 'en.md', title: 'Notes', text: 'The tester ran the tests.' });
    expect(paths(index.query('Haus').hits)).toEqual(['de.md']);
    expect(paths(index.query('Strassen').hits)).toEqual(['de.md']);
    // English page: the German stemmer would group "tester" with "test"; the English one does not.
    expect(index.query('testers').hits.map((h) => marked(h))).toEqual([expect.stringContaining('[tester]')]);
    expect(marked(index.query('testers').hits[0]!)).not.toContain('[tests]');
    expect(marked(index.query('testers', {}, { languages: ['de'] }).hits[0]!)).toContain('[tests]');
    // A page in a language without a stemmer groups nothing, whatever the query's languages are.
    index.upsert({ path: 'fr.md', title: 'Fr', text: 'Les deploys.', lang: 'fr' });
    expect(paths(index.query('deployed', {}, { languages: ['en', 'de'] }).hits)).toEqual([]);
  });

  it('matches words a typo away when the word occurs nowhere', () => {
    const r = corpus().query('pipelien');
    expect(paths(r.hits)).toEqual([DEPLOY.path]);
    expect(r.hits[0]!.heading?.marks).toEqual([{ from: 0, to: 8 }]);
    expect(paths(corpus().query('replcia').hits)).toEqual([FAILOVER.path]);
    // A word start, while the word is still typed.
    expect(paths(corpus().query('registr').hits)).toEqual([DEPLOY.path]);
    expect(paths(corpus().query('regstr').hits)).toEqual([DEPLOY.path]);
    // Short words and numbers get no typos; a word that occurs is never widened.
    expect(corpus().query('tst').total).toBe(0);
    expect(corpus().query('3000').total).toBe(0);
    expect(paths(corpus().query('primary').hits)).toEqual([FAILOVER.path]);
    // A form only German groups does not count on an English page: the typo does.
    const index = createFullTextIndex();
    index.upsert({ path: 'a.md', title: 'A', text: 'Die Häuser am See.' });
    expect(marked(index.query('Häusern').hits[0]!)).toContain('[Häuser]');
  });

  it('does not widen quoted phrases or exclusions', () => {
    expect(corpus().query('"deployed"').total).toBe(0);
    expect(corpus().query('"pipelien"').total).toBe(0);
    expect(paths(corpus().query('redeploy -replicas').hits).sort()).toEqual([DEPLOY.path, FAILOVER.path].sort());
  });

  it('keeps the documents it was given', () => {
    const index = corpus();
    expect(index.get(FAILOVER.path)).toEqual({ ...FAILOVER, headings: [], lang: null });
    expect(index.get('nope.md')).toBeUndefined();
  });
});

describe('snippets', () => {
  it('marks matched tokens and names the heading the snippet sits under', () => {
    const h = corpus().query('previous image').hits[0]!;
    expect(marked(h)).toContain('redeploy the [previous] [image] tag');
    expect(h.heading).toEqual({ text: 'Roll back', anchor: 'roll-back', marks: [] });
    expect(h.matches).toBe(3);
  });

  it('marks a match in a heading on the heading and shows the section below it, never the previous section', () => {
    const h = corpus().query('roll back').hits[0]!;
    expect(h.heading).toEqual({
      text: 'Roll back',
      anchor: 'roll-back',
      marks: [
        { from: 0, to: 4 },
        { from: 5, to: 9 },
      ],
    });
    expect(marked(h)).toBe('To [roll] [back], redeploy the previous image tag. [Rollbacks] take about two minutes.');
    const p = corpus().query('pipeline').hits[0]!;
    expect(p.heading?.marks).toEqual([{ from: 0, to: 8 }]);
    expect(marked(p)).toMatch(/^The \[pipeline\] runs tests/);
  });

  it('prefers the window with the most distinct terms', () => {
    const h = corpus().query('registry image').hits[0]!;
    expect(marked(h)).toContain('[image] and pushes it to the [registry]');
    expect(h.heading?.anchor).toBe('pipeline');
  });

  it('cuts at word boundaries with ellipses and keeps one line', () => {
    const long: FullTextDocument = { path: 'a.md', title: 'A', text: `${'alpha beta gamma '.repeat(30)}needle\n${'delta epsilon '.repeat(30)}` };
    const index = createFullTextIndex();
    index.upsert(long);
    const h = index.query('needle').hits[0]!;
    expect(h.snippet.startsWith('…')).toBe(true);
    expect(h.snippet.endsWith('…')).toBe(true);
    expect(h.snippet).not.toContain('\n');
    expect(h.snippet.length).toBeLessThanOrEqual(164);
    expect(h.snippet).toMatch(/^…[a-z]/);
    expect(h.snippet).toMatch(/[a-z]…$/);
    expect(marked(h)).toContain('[needle]');
    expect(h.heading).toBeNull();
  });

  it('highlights the title and shows the start of the page for title-only matches', () => {
    const index = createFullTextIndex();
    index.upsert({ path: 'b.md', title: 'Onboarding checklist', text: 'Welcome aboard. Read this first.' });
    const h = index.query('checklist').hits[0]!;
    expect(h.titleMarks).toEqual([{ from: 11, to: 20 }]);
    expect(h.snippet).toBe('Welcome aboard. Read this first.');
    expect(h.marks).toEqual([]);
    expect(h.matches).toBe(0);
  });

  it('marks point at matching text in the snippet (property)', () => {
    const word = fc.constantFrom('deploy', 'image', 'roll', 'back', 'tests', 'the', 'pipe', 'de');
    fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 3 }), (words) => {
        for (const h of corpus().query(words.join(' ')).hits) {
          let last = -1;
          for (const m of h.marks) {
            expect(m.from).toBeGreaterThan(last);
            expect(m.to).toBeLessThanOrEqual(h.snippet.length);
            const keys = tokenize(h.snippet.slice(m.from, m.to)).map((t) => t.key);
            expect(keys.some((k) => words.some((w) => k.startsWith(foldKey(w))))).toBe(true);
            last = m.to;
          }
        }
      }),
    );
  });
});

describe('filters and facets', () => {
  it('filters by folder, tag and status (case-insensitive, any of)', () => {
    const index = corpus();
    expect(paths(index.query('the', { pathPrefix: 'docs/guides' }).hits).sort()).toEqual([DEPLOY.path, LOCAL.path].sort());
    expect(paths(index.query('the', { pathPrefix: 'docs/guides/' }).hits)).toHaveLength(2);
    expect(paths(index.query('the', { pathPrefix: 'docs/guide' }).hits)).toEqual([]);
    expect(paths(index.query('the', { tags: ['OPERATIONS'] }).hits).sort()).toEqual([DEPLOY.path, FAILOVER.path].sort());
    expect(paths(index.query('the', { status: ['draft'] }).hits).sort()).toEqual([FAILOVER.path, LOCAL.path].sort());
    expect(paths(index.query('the', { status: ['draft'], tags: ['operations'] }).hits)).toEqual([FAILOVER.path]);
  });

  it('lists every page matching the filters when the query is empty', () => {
    const r = corpus().query('', { status: ['draft'] });
    expect(r.searched).toBe(true);
    expect(r.hits.map((h) => h.title)).toEqual(['Database failover', 'Local development']);
    // The first line repeats the title (the H1): the snippet starts below it.
    expect(r.hits[0]!.snippet.startsWith('Promote the replica')).toBe(true);
  });

  it('counts tags and statuses over the corpus, first spelling wins', () => {
    expect(corpus().facets()).toEqual({
      tags: [
        { value: 'Operations', count: 2 },
        { value: 'deploy', count: 1 },
      ],
      statuses: [
        { value: 'draft', count: 2 },
        { value: 'published', count: 1 },
      ],
    });
  });
});

describe('updates', () => {
  it('replaces a page on upsert and forgets it on remove', () => {
    const index = corpus();
    index.upsert({ ...FAILOVER, text: 'Database failover\nCall the on-call engineer.', tags: [], status: null });
    expect(paths(index.query('replica').hits)).toEqual([]);
    expect(paths(index.query('engineer').hits)).toEqual([FAILOVER.path]);
    expect(index.facets().statuses).toEqual([
      { value: 'Draft', count: 1 },
      { value: 'published', count: 1 },
    ]);
    index.remove(FAILOVER.path);
    expect(index.has(FAILOVER.path)).toBe(false);
    expect(paths(index.query('engineer').hits)).toEqual([]);
    expect(index.size).toBe(3);
    index.remove('missing.md');
    expect(index.size).toBe(3);
  });

  it('finds words added after the vocabulary snapshot, by prefix too', () => {
    const index = corpus();
    expect(index.query('deploy').total).toBe(2);
    index.upsert({ path: 'new.md', title: 'New', text: 'Zebrafish deployability notes' });
    expect(paths(index.query('zebra').hits)).toEqual(['new.md']);
    expect(index.query('deploy').total).toBe(3);
    index.remove('new.md');
    expect(index.query('zebra').total).toBe(0);
  });

  it('agrees with a brute-force scan after random edits (property)', () => {
    const words = ['alpha', 'alps', 'beta', 'gamma', 'delta', 'alphabet'];
    const op = fc.record({
      path: fc.constantFrom('a.md', 'b.md', 'c.md', 'd.md'),
      words: fc.array(fc.constantFrom(...words), { maxLength: 6 }),
      del: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(op, { maxLength: 30 }), fc.constantFrom('al', 'alpha', 'beta gam', 'delta', 'alps beta'), (ops, q) => {
        const index = createFullTextIndex();
        const model = new Map<string, string>();
        for (const o of ops) {
          if (o.del) {
            index.remove(o.path);
            model.delete(o.path);
          } else {
            const text = o.words.join(' ');
            index.upsert({ path: o.path, title: 'T', text });
            model.set(o.path, text);
          }
        }
        const qs = q.split(' ');
        // A word matches by prefix; a word that starts no word anywhere matches words (and word starts) a typo away.
        const all = [...model.values()].flatMap((text) => text.split(' '));
        const matches = (w: string, t: string) => (all.some((x) => x.startsWith(w)) ? t.startsWith(w) : typoDistance(w, t, maxTypos(w.length)).start >= 0);
        const expected = [...model].filter(([, text]) => qs.every((w) => text.split(' ').some((t) => matches(w, t)))).map(([p]) => p);
        expect(paths(index.query(q).hits).sort()).toEqual(expected.sort());
      }),
    );
  });
});
