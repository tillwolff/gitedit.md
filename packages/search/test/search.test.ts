import { describe, expect, it } from 'vitest';
import { createQuickOpenIndex, highlightRanges, highlightSegments, parseQuickOpenQuery, type QuickOpenMatch, type QuickOpenResults } from '../src/index';
import { BOARD_CURRENT_PAGE, BOARD_PAGES, BOARD_RECENT } from './fixtures';

const boardIndex = () => {
  const index = createQuickOpenIndex({ root: 'docs' });
  index.setPages(BOARD_PAGES);
  index.setRecentPaths(BOARD_RECENT);
  return index;
};

const titles = (ms: readonly QuickOpenMatch[]) => ms.map((m) => m.item.title);
/** Board notation: matched characters in [brackets]. */
const marked = (m: QuickOpenMatch) => m.ranges.reduceRight((s, r) => `${s.slice(0, r.from)}[${s.slice(r.from, r.to)}]${s.slice(r.to)}`, m.item.title);
const run = (q: string, currentPage: string | null = BOARD_CURRENT_PAGE): QuickOpenResults => boardIndex().search(q, { currentPage });

describe('quick open query', () => {
  it('parses the # prefix', () => {
    expect(parseQuickOpenQuery('  Depl ')).toEqual({ headingsOnly: false, q: 'depl', text: 'Depl' });
    expect(parseQuickOpenQuery('#roll')).toEqual({ headingsOnly: true, q: 'roll', text: 'roll' });
    expect(parseQuickOpenQuery('#')).toEqual({ headingsOnly: true, q: '', text: '' });
    expect(parseQuickOpenQuery('# Roll ')).toEqual({ headingsOnly: true, q: 'roll', text: 'Roll' });
  });
});

describe('quick open: the board table (QuickOpen.md §4.3)', () => {
  it('"" lists the 4 recent pages in recency order, without highlights or headings', () => {
    const r = run('');
    expect(r.mode).toBe('recent');
    expect(titles(r.pages)).toEqual(['Deploy to production', 'Backend services', 'Local development', 'Incident response']);
    expect(r.pages.map((p) => p.item.path)).toEqual(BOARD_RECENT);
    expect(r.pages.every((p) => p.highlight.length === 0 && p.matched === 'none')).toBe(true);
    expect(r.headings).toEqual([]);
    expect(r.total).toBe(4);
    expect(r.create).toBeNull();
  });

  it('"depl" (board default): 1 page + 2 headings', () => {
    const r = run('depl');
    expect(r.mode).toBe('search');
    expect(r.pages.map(marked)).toEqual(['[Depl]oy to production']);
    expect(r.pages[0]!.item.path).toBe('docs/guides/deploy.md');
    expect(r.headings.map(marked)).toEqual(['[Depl]oy steps', 'Roll back a [depl]oy']);
    expect(r.headings.map((h) => h.item.pageTitle)).toEqual(['Deploy to production', 'Incident response']);
    expect(r.headings[0]!.item.anchor).toBe('deploy-steps');
    expect(r.total).toBe(3);
  });

  it('"#" lists the current page outline (headings only)', () => {
    const r = run('#');
    expect(r.mode).toBe('headings');
    expect(r.pages).toEqual([]);
    expect(titles(r.headings)).toEqual(['Pipeline', 'Deploy steps', 'Environments', 'Roll back']);
    expect(r.headings.every((h) => h.item.pageTitle === 'Deploy to production')).toBe(true);
    expect(r.total).toBe(4);
    expect(r.create).toBeNull();
  });

  it('"#roll" and "roll" find the two roll-back headings', () => {
    for (const q of ['#roll', 'roll']) {
      const r = run(q);
      expect(r.pages).toEqual([]);
      expect(r.headings.map(marked)).toEqual(['[Roll] back', '[Roll] back a deploy']);
      expect(r.headings.map((h) => h.item.pageTitle)).toEqual(['Deploy to production', 'Incident response']);
      expect(r.total).toBe(2);
    }
    expect(run('#roll').mode).toBe('headings');
  });

  it('"arch": title matches first, then path-only matches without highlight, plus the fuzzy heading', () => {
    const r = run('arch');
    // Board order (toy scorer): Architecture, Backend services, Data model, Web client, Record architecture decisions.
    // Ours ranks the title match "Record architecture decisions" above the path-only matches (title over path).
    expect(titles(r.pages)).toEqual(['Architecture', 'Record architecture decisions', 'Backend services', 'Data model', 'Web client']);
    expect(r.pages.map(marked)).toEqual(['[Arch]itecture', 'Record [arch]itecture decisions', 'Backend services', 'Data model', 'Web client']);
    expect(r.pages.slice(2).every((p) => p.matched === 'path' && p.highlight.length === 0 && p.pathHighlight.length === 4)).toBe(true);
    expect(r.pages[2]!.pathHighlight).toEqual([5, 6, 7, 8]); // "docs/[arch]itecture/backend.md"
    expect(r.headings.map(marked)).toEqual(['F[a]ilove[r] [ch]ecklist']);
    expect(r.total).toBe(6);
  });

  it('"data": two pages and one heading', () => {
    const r = run('data');
    expect(r.pages.map(marked)).toEqual(['[Data] model', '[Data]base failover']);
    expect(r.headings.map(marked)).toEqual(['Seed the [data]base']);
    expect(r.headings[0]!.item.pageTitle).toBe('Local development');
    expect(r.total).toBe(3);
  });

  it('"runbok": fuzzy matches on the title and on paths', () => {
    const r = run('runbok');
    expect(titles(r.pages)).toEqual(['Runbooks', 'Incident response', 'Database failover']);
    expect(r.pages[0]!.matched).toBe('title');
    expect(r.pages.slice(1).every((p) => p.matched === 'path' && p.highlight.length === 0)).toBe(true);
    expect(r.headings).toEqual([]);
    expect(r.total).toBe(3);
  });

  it('"guides/": path-only matches', () => {
    const r = run('guides/');
    expect(titles(r.pages)).toEqual(['Deploy to production', 'Local development', 'Testing']);
    expect(r.pages.every((p) => p.matched === 'path' && p.highlight.length === 0)).toBe(true);
    expect(r.total).toBe(3);
  });

  it('"test": the prefix match first, the loose fuzzy match after it', () => {
    const r = run('test');
    expect(r.pages.map(marked)).toEqual(['[Test]ing', 'Use Pos[t]gr[es] for even[t]s']);
    expect(r.total).toBe(2);
  });

  it('"Rollout plan": no results, offers to create the page in the current folder', () => {
    const r = run('Rollout plan');
    expect(r.total).toBe(0);
    expect(r.create).toEqual({ title: 'Rollout plan', folder: 'docs/guides', label: 'guides/' });
    expect(r.createTarget).toEqual({ folder: 'docs/guides', label: 'guides/' });
  });

  it('"#zz": no results and no create action in headings mode (spec proposal)', () => {
    const r = run('#zz');
    expect(r.mode).toBe('headings');
    expect(r.total).toBe(0);
    expect(r.create).toBeNull();
  });
});

describe('quick open: ranking and context', () => {
  it('exact title beats prefix beats word start', () => {
    const index = createQuickOpenIndex();
    index.setPages([
      { path: 'a.md', title: 'Production deploy notes' },
      { path: 'b.md', title: 'Deploy to production' },
      { path: 'c.md', title: 'Deploy' },
    ]);
    expect(titles(index.search('deploy').pages)).toEqual(['Deploy', 'Deploy to production', 'Production deploy notes']);
  });

  it('the title outranks an equally good path match', () => {
    const index = createQuickOpenIndex();
    index.setPages([
      { path: 'guides/setup.md', title: 'Setup' },
      { path: 'setup/index.md', title: 'Index' },
    ]);
    const r = index.search('setup');
    expect(titles(r.pages)).toEqual(['Setup', 'Index']);
    expect(r.pages.map((p) => p.matched)).toEqual(['title', 'path']);
  });

  it('recordVisit boosts recently opened pages and feeds "Recent pages"', () => {
    const index = createQuickOpenIndex();
    index.setPages([
      { path: 'x/alpha-notes.md', title: 'Alpha notes' },
      { path: 'y/alpha-notebook.md', title: 'Alpha notebook' },
    ]);
    expect(titles(index.search('alpha').pages)).toEqual(['Alpha notes', 'Alpha notebook']);
    index.recordVisit('y/alpha-notebook.md');
    expect(titles(index.search('alpha').pages)).toEqual(['Alpha notebook', 'Alpha notes']);
    index.recordVisit('x/alpha-notes.md');
    expect(index.recentPaths()).toEqual(['x/alpha-notes.md', 'y/alpha-notebook.md']);
    expect(titles(index.search('').pages)).toEqual(['Alpha notes', 'Alpha notebook']);
    // An explicit recent list wins over the recorded history.
    expect(titles(index.search('', { recentPaths: ['y/alpha-notebook.md', 'gone.md'] }).pages)).toEqual(['Alpha notebook']);
  });

  it('the current page context boosts its folder and its headings', () => {
    const index = createQuickOpenIndex();
    index.setPages([
      { path: 'a/setup-guide.md', title: 'Setup guide', headings: [{ text: 'Install', anchor: 'install', level: 2 }] },
      { path: 'b/setup-guide.md', title: 'Setup guide', headings: [{ text: 'Install', anchor: 'install', level: 2 }] },
    ]);
    expect(index.search('setup', { currentPage: 'b/other.md' }).pages.map((p) => p.item.path)).toEqual(['b/setup-guide.md', 'a/setup-guide.md']);
    expect(index.search('install', { currentPage: 'b/setup-guide.md' }).headings.map((h) => h.item.path)).toEqual(['b/setup-guide.md', 'a/setup-guide.md']);
    expect(index.search('install').headings.map((h) => h.item.path)).toEqual(['a/setup-guide.md', 'b/setup-guide.md']);
  });

  it('multi-word queries may split across title and path', () => {
    const r = run('deploy guides');
    expect(r.pages[0]!.item.title).toBe('Deploy to production');
    expect(marked(r.pages[0]!)).toBe('[Deploy] to production');
    expect(r.pages[0]!.pathHighlight.length).toBeGreaterThan(0);
  });

  it('matching ignores case and diacritics; highlights stay on the displayed text', () => {
    const index = createQuickOpenIndex();
    index.setPages([{ path: 'de/uebersicht.md', title: 'Übersicht der Dienste' }]);
    const r = index.search('uber');
    expect(r.pages.map(marked)).toEqual(['[Über]sicht der Dienste']);
  });

  it('applies limits (5 pages, 4 headings by default) and custom limits', () => {
    const index = createQuickOpenIndex();
    index.setPages(
      Array.from({ length: 20 }, (_, i) => ({ path: `p${i}.md`, title: `Page ${i}`, headings: [{ text: `Page heading ${i}`, anchor: `h${i}`, level: 2 }] })),
    );
    const r = index.search('page');
    expect(r.pages).toHaveLength(5);
    expect(r.headings).toHaveLength(4);
    expect(r.total).toBe(9);
    const s = index.search('page', { pageLimit: 2, headingLimit: 0 });
    expect(s.pages).toHaveLength(2);
    expect(s.headings).toHaveLength(0);
    expect(index.search('', { recentPaths: ['p1.md', 'p2.md', 'p3.md', 'p4.md', 'p5.md'] }).pages).toHaveLength(4);
  });

  it('skips a level-1 heading that repeats the page title', () => {
    const r = run('#deploy to');
    expect(r.headings.every((h) => h.item.title !== 'Deploy to production')).toBe(true);
  });

  it('create target: current folder relative to the docs root, the docs root otherwise', () => {
    expect(run('zzzz', 'docs/README.md').create).toEqual({ title: 'zzzz', folder: 'docs', label: 'docs/' });
    expect(run('zzzz', null).create).toEqual({ title: 'zzzz', folder: 'docs', label: 'docs/' });
    expect(run('zzzz', 'CHANGELOG.md').create).toEqual({ title: 'zzzz', folder: 'docs', label: 'docs/' });
    const plain = createQuickOpenIndex();
    expect(plain.search('zzzz').create).toEqual({ title: 'zzzz', folder: '', label: '/' });
    expect(plain.search('zzzz', { currentPage: 'a/b/c.md' }).create).toEqual({ title: 'zzzz', folder: 'a/b', label: 'a/b/' });
  });
});

describe('quick open: incremental updates', () => {
  it('upserts, removes and renames pages and headings', () => {
    const index = boardIndex();
    expect(index.size).toEqual({ pages: 15, headings: 9 });
    index.update({ upsert: [{ path: 'docs/guides/rollout.md', title: 'Rollout plan', headings: [{ text: 'Phases', anchor: 'phases', level: 2 }] }] });
    expect(titles(run2(index, 'rollout').pages)).toEqual(['Rollout plan']);
    expect(titles(run2(index, '#phases').headings)).toEqual(['Phases']);

    // Retitle a page that lives in the snapshot.
    index.update({ upsert: [{ path: 'docs/glossary.md', title: 'Terms and definitions' }] });
    expect(run2(index, 'glossary').pages.map((p) => p.matched)).toEqual(['path']);
    expect(titles(run2(index, 'terms').pages)).toEqual(['Terms and definitions']);

    // Remove a page with headings.
    index.update({ remove: ['docs/runbooks/incident-response.md'] });
    expect(titles(run2(index, 'hotfix').headings)).toEqual([]);
    expect(titles(run2(index, '#roll').headings)).toEqual(['Roll back']);
    expect(index.size).toEqual({ pages: 15, headings: 8 });

    // A rename keeps the visit history.
    index.recordVisit('docs/guides/rollout.md');
    index.update({
      remove: ['docs/guides/rollout.md'],
      upsert: [{ path: 'docs/plans/rollout.md', title: 'Rollout plan' }],
      renames: [{ from: 'docs/guides/rollout.md', to: 'docs/plans/rollout.md' }],
    });
    expect(index.recentPaths()[0]).toBe('docs/plans/rollout.md');
    expect(run2(index, '').pages[0]!.item.path).toBe('docs/plans/rollout.md');
  });

  it('stays correct across snapshot compaction (many updates)', () => {
    const index = createQuickOpenIndex();
    index.setPages(Array.from({ length: 100 }, (_, i) => ({ path: `p/${i}.md`, title: `Old title ${i}` })));
    for (let i = 0; i < 100; i++) index.update({ upsert: [{ path: `p/${i}.md`, title: `New name ${i}` }] });
    for (let i = 0; i < 300; i++) index.update({ upsert: [{ path: `q/${i}.md`, title: `Extra ${i}` }] });
    expect(index.size.pages).toBe(400);
    expect(index.search('old title').pages.filter((p) => p.matched === 'title')).toEqual([]);
    expect(titles(index.search('new name 42').pages)[0]).toBe('New name 42');
    expect(titles(index.search('extra 299').pages)[0]).toBe('Extra 299');
  });

  it('setItems accepts flat items', () => {
    const index = createQuickOpenIndex();
    index.setItems([
      { kind: 'page', title: 'Deploy to production', path: 'docs/guides/deploy.md' },
      { kind: 'heading', title: 'Deploy steps', path: 'docs/guides/deploy.md', anchor: 'deploy-steps', level: 2, pageTitle: 'Deploy to production' },
    ]);
    const r = index.search('depl');
    expect(titles(r.pages)).toEqual(['Deploy to production']);
    expect(r.headings[0]!.item).toEqual({
      kind: 'heading',
      title: 'Deploy steps',
      path: 'docs/guides/deploy.md',
      anchor: 'deploy-steps',
      level: 2,
      pageTitle: 'Deploy to production',
    });
  });
});

describe('highlight helpers', () => {
  it('merges indices into ranges and segments', () => {
    expect(highlightRanges([3, 0, 1, 2, 7, 9, 8])).toEqual([
      { from: 0, to: 4 },
      { from: 7, to: 10 },
    ]);
    expect(highlightSegments('Deploy steps', [0, 1, 2, 3])).toEqual([
      { text: 'Depl', match: true },
      { text: 'oy steps', match: false },
    ]);
    expect(highlightSegments('abc', [])).toEqual([{ text: 'abc', match: false }]);
    expect(highlightSegments('', [])).toEqual([{ text: '', match: false }]);
  });

  it('never splits a surrogate pair and drops out-of-range indices', () => {
    const t = 'a😀b';
    expect(highlightRanges([1], t)).toEqual([{ from: 1, to: 3 }]);
    expect(highlightRanges([2], t)).toEqual([{ from: 1, to: 3 }]);
    expect(highlightRanges([9, -1], t)).toEqual([]);
  });
});

function run2(index: ReturnType<typeof createQuickOpenIndex>, q: string): QuickOpenResults {
  return index.search(q, { currentPage: BOARD_CURRENT_PAGE });
}
