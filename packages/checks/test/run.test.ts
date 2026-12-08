import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parse } from '@gitedit/markdown';
import { checkPage, externalUrlsOf, hash53, parseChecksConfig, problemId, RULES, type Problem } from '../src/index';
import { ctxOf, fakeEngine, only } from './helpers';

/** Running checks on a page (CONTRACTS 3.5; FR-CHECK-01, FR-CHECK-02, FR-CHECK-19). */

const PAGE = [
  '---',
  'title: Deploy guide',
  '---',
  '',
  '# Deploy',
  '',
  'The the pipline goes to [hotfix](hotfix.md). Github is TODO.  ',
  '',
  '### Skipped',
  '',
  '![](img.png)',
  '',
].join('\n');

const CONFIG = JSON.stringify({ terminology: [{ use: 'GitHub', avoid: ['Github'] }] });
const run = (text = PAGE, extra: Parameters<typeof ctxOf>[0] = {}) =>
  checkPage({ path: 'docs/deploy.md', text }, ctxOf({ config: CONFIG, spelling: fakeEngine(), ...extra }));

describe('checkPage', () => {
  it('returns every rule’s problems sorted by (from, rule) with category, severity, line, column and quote', () => {
    const ps = run();
    expect(ps.map((p) => [p.line, p.column, p.rule, p.severity, p.category])).toEqual([
      [7, 1, 'spelling/repeated-word', 'warning', 'spelling'],
      [7, 9, 'spelling/misspelled', 'warning', 'spelling'],
      [7, 25, 'link/broken-internal', 'error', 'links'],
      [7, 46, 'terms/glossary', 'warning', 'spelling'],
      [7, 56, 'leftovers/todo', 'info', 'leftovers'],
      [7, 61, 'structure/trailing-whitespace', 'info', 'structure'],
      [9, 1, 'structure/heading-skip', 'warning', 'structure'],
      [11, 1, 'a11y/image-alt', 'warning', 'accessibility'],
      [11, 1, 'link/missing-image', 'error', 'links'],
    ]);
    for (const p of ps) {
      expect(p.page).toBe('docs/deploy.md');
      expect(PAGE.slice(p.from, p.to)).toBe(p.quote.exact);
      expect(PAGE.slice(0, p.from).endsWith(p.quote.prefix)).toBe(true);
      expect(PAGE.slice(p.to).startsWith(p.quote.suffix)).toBe(true);
      // Plain sentences in the app's words: no requirement, decision or rule ids.
      expect(p.message).not.toMatch(/FR-|NFR-|\bD-\d/);
      for (const r of RULES) expect(p.message).not.toContain(r.id);
    }
  });

  it('gives deterministic ids: same text, same ids; unrelated edits keep the other ids', () => {
    const a = run();
    expect(run().map((p) => p.id)).toEqual(a.map((p) => p.id));
    const b = run(`${PAGE}\nAnother pipline here.\n`);
    for (const p of a) expect(b.find((q) => q.id === p.id)).toMatchObject({ rule: p.rule, quote: { exact: p.quote.exact } });
    expect(new Set(b.map((p) => p.id)).size).toBe(b.length);
    // The second "pipline" has occurrence index 1.
    const second = b.filter((p) => p.quote.exact === 'pipline');
    expect(second.map((p) => p.id)).toEqual([
      problemId('spelling/misspelled', 'docs/deploy.md', 'pipline', 0),
      problemId('spelling/misspelled', 'docs/deploy.md', 'pipline', 1),
    ]);
  });

  it('property: ids are unique and stable across runs for any text', () => {
    const piece = fc.constantFrom('the the ', 'pipline ', 'Github ', '[x](missing.md) ', '  \n', '\n\n# H\n\n', '### H3\n', 'TODO ', '![](a.png) ', 'word ');
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 20 }).map((a) => a.join('')),
        (text) => {
          const ids = run(text).map((p) => p.id);
          expect(new Set(ids).size).toBe(ids.length);
          expect(run(text).map((p) => p.id)).toEqual(ids);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('honours ignore globs, checks: false, front matter rules and checks.json rules', () => {
    expect(run(PAGE, { config: JSON.stringify({ ignore: ['docs/*.md'] }) })).toEqual([]);
    expect(run(PAGE.replace('title: Deploy guide', 'title: Deploy guide\nchecks: false'))).toEqual([]);
    const fm = run(PAGE.replace('title: Deploy guide', 'title: Deploy guide\nchecks:\n  spelling: false\n  rules:\n    link/broken-internal: info'));
    expect(fm.filter((p) => p.category === 'spelling')).toEqual([]);
    expect(only(fm, 'link/broken-internal')[0]!.severity).toBe('info');
    const off = run(PAGE, { config: JSON.stringify({ rules: { structure: 'off', 'a11y/image-alt': 'error' } }) });
    expect(off.filter((p) => p.category === 'structure')).toEqual([]);
    expect(only(off, 'a11y/image-alt')[0]!.severity).toBe('error');
  });

  it('drops problems in gitedit-ignore regions by category, rule id or rule prefix', () => {
    const text =
      'Wrongg the the.\n\n<!-- gitedit-ignore spelling/repeated-word, link -->\n\nWrongg the the [x](missing.md).\n\n<!-- gitedit-ignore-end -->\n\n<!-- gitedit-ignore -->\n\nTODO the the.\n';
    const ps = run(text).map((p) => [p.line, p.rule]);
    expect(ps).toEqual([
      [1, 'spelling/misspelled'],
      [1, 'spelling/repeated-word'],
      [5, 'spelling/misspelled'],
    ]);
  });

  it('drops problems the local "ignore once" store knows', () => {
    const all = run();
    const ignoredId = all[1]!.id;
    const rest = run(PAGE, { ignored: (p: Problem) => p.id === ignoredId });
    expect(rest.map((p) => p.id)).toEqual(all.filter((p) => p.id !== ignoredId).map((p) => p.id));
  });

  it('reuses a parse passed with the page, and ignores one for another text', () => {
    const doc = parse(PAGE);
    expect(checkPage({ path: 'docs/deploy.md', text: PAGE, doc }, ctxOf({ config: CONFIG, spelling: fakeEngine() }))).toEqual(run());
    const stale = parse('# Other\n');
    expect(checkPage({ path: 'docs/deploy.md', text: PAGE, doc: stale }, ctxOf({ config: CONFIG, spelling: fakeEngine() }))).toEqual(run());
  });

  it('reports a missing dictionary per language and checks nothing else when none is installed', () => {
    const ps = run('Wrongg words.\n', { spelling: fakeEngine({ installed: [], defaultLanguages: ['en-US', 'de-DE'] }) });
    expect(only(ps, 'spelling/dictionary-missing').map((p) => p.data?.lang)).toEqual(['en-US', 'de-DE']);
    expect(only(ps, 'spelling/misspelled')).toEqual([]);
  });

  it('an unclosed ignore region at the top covers page-level problems too', () => {
    const ps = run('<!-- gitedit-ignore -->\n\nWrongg the the.\n', { spelling: fakeEngine({ installed: [] }) });
    expect(ps).toEqual([]);
  });

  it('throws CANCELLED when the signal is aborted', () => {
    const ac = new AbortController();
    ac.abort();
    expect(() => checkPage({ path: 'a.md', text: PAGE }, ctxOf(), ac.signal)).toThrowError(expect.objectContaining({ code: 'CANCELLED' }));
  });

  it('never throws on odd input and keeps every problem in range', () => {
    const odd = ['', '\n', '---\n', '---\n---\n', '# \n', '[', '![', '<<<<<<<', '```', '| a |\n|', '\u0000', '😀'.repeat(50), '&#0;', '\\'];
    for (const text of odd) {
      for (const p of run(text, { inbound: () => 0 })) {
        expect(p.from).toBeLessThanOrEqual(p.to);
        expect(p.to).toBeLessThanOrEqual(text.length);
        expect(p.from < p.to || (p.from === 0 && p.to === 0)).toBe(true);
      }
    }
  });

  it('every rule in the catalogue has a unique id and complete Settings texts', () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    for (const r of RULES) {
      expect(r.title.length).toBeGreaterThan(3);
      expect(r.description).toMatch(/\.$/);
      expect(r.id).toMatch(/^(link|spelling|terms|grammar|structure|a11y|safety|leftovers)\/[a-z0-9-]+$/);
    }
  });
});

describe('externalUrlsOf', () => {
  it('lists http(s) URLs once, without fragments, in document order, minus ignored domains and regions', () => {
    const text = [
      '[a](https://one.dev/x#frag) <https://two.dev/> https://three.dev/p and www.four.dev',
      '![img](http://five.dev/i.png) <a href="https://six.dev/">six</a> [dup](https://one.dev/x)',
      '[ref]: https://seven.dev/ "t"',
      '',
      '[skip](mailto:a@b.c) [local](page.md) [ex](https://example.com/x) [cred](https://u:p@eight.dev/)',
      '',
      '<!-- gitedit-ignore links -->',
      '[ignored](https://nine.dev/)',
      '<!-- gitedit-ignore-end -->',
      '',
      '`https://code.dev/` and',
      '',
      '```',
      'https://fenced.dev/',
      '```',
    ].join('\n');
    const config = parseChecksConfig(null).config;
    expect(externalUrlsOf({ path: 'docs/a.md', text }, config)).toEqual([
      'https://one.dev/x',
      'https://two.dev/',
      'https://three.dev/p',
      'http://www.four.dev',
      'http://five.dev/i.png',
      'https://six.dev/',
      'https://seven.dev/',
    ]);
  });

  it('is empty when the external rules are off or the page opts out', () => {
    const off = parseChecksConfig(JSON.stringify({ rules: { 'link/external-broken': 'off', 'link/external-redirect': 'off' } })).config;
    expect(externalUrlsOf({ path: 'a.md', text: '<https://x.dev/>' }, off)).toEqual([]);
    expect(externalUrlsOf({ path: 'a.md', text: '---\nchecks: false\n---\n<https://x.dev/>' }, parseChecksConfig(null).config)).toEqual([]);
  });
});

describe('hash53', () => {
  it('is deterministic and spreads', () => {
    expect(hash53('abc')).toBe(hash53('abc'));
    expect(hash53('abc')).toMatch(/^[0-9a-f]{14}$/);
    expect(hash53('abc')).not.toBe(hash53('abd'));
    const seen = new Set(Array.from({ length: 5000 }, (_, i) => hash53(`rule\u0000page\u0000word${i}\u00000`)));
    expect(seen.size).toBe(5000);
  });
});
