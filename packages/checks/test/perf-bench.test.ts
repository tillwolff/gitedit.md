import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createSpeller, decodeDictionary } from '@gitedit/spell';
import { dictionaryPaths, ensureDictionaries } from '@gitedit/spell/dictionaries';
import { LIVE_RULES, checkPage, createSpellingEngine } from '../src/index';
import { ctxOf, fakeEngine } from './helpers';

/**
 * Cost of one page (NFR-08: checks run in a worker and must keep whole-repository runs fast). Prints the medians
 * (`--silent=false`); the bounds are loose so a loaded machine does not fail the suite, `GITEDIT_BENCH_STRICT=1`
 * tightens them.
 */

const STRICT = process.env['GITEDIT_BENCH_STRICT'] === '1';

function bigPage(sections: number): string {
  const out: string[] = ['---', 'title: Big page', 'description: A long page for the benchmark.', '---', '', '# Big page', ''];
  for (let i = 0; i < sections; i++) {
    out.push(
      `## Section ${i}`,
      '',
      `Every tag runs through the same pipline ${i}. See the [guide](guide-${i % 7}.md#steps) and [the docs](../docs/page.md) for more.`,
      'Build logs are kept in Github Actions for 90 days, and the the release notes link to them. Use `npm run build` first.  ',
      '',
      '- First item with **bold** text and _emphasis_ inside a list.',
      `- Second item linking to <https://example.com/${i}> and https://example.org/x.`,
      '',
      '```js',
      `const x${i} = require('pipline');`,
      '```',
      '',
      '| Name | Value |',
      '| --- | --- |',
      `| key${i} | value with words |`,
      '',
      `![Diagram ${i}](images/diagram-${i}.png)`,
      '',
    );
  }
  return out.join('\n');
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

describe('checkPage performance', () => {
  const files = [
    'docs/page.md',
    'docs/guides/big.md',
    ...Array.from({ length: 7 }, (_, i) => `docs/guides/guide-${i}.md`),
    ...Array.from({ length: 2000 }, (_, i) => `docs/other/file-${i}.md`),
  ];
  const headings = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`docs/guides/guide-${i}.md`, ['steps', 'setup']]));
  const config = JSON.stringify({ terminology: [{ use: 'GitHub', avoid: ['Github', 'github'] }] });

  it.each([
    ['8 KB', 8],
    ['80 KB', 80],
  ])('checks a %s page with every rule on', (_label, kb) => {
    const text = bigPage(Math.ceil((kb * 1024) / 560));
    const engine = fakeEngine();
    const ctx = ctxOf({ files, headings, config, spelling: process.env['BENCH_NO_SPELL'] ? null : engine });
    const times: number[] = [];
    let count = 0;
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      count = checkPage({ path: 'docs/guides/big.md', text }, ctx).length;
      times.push(performance.now() - t0);
    }
    const m = median(times.slice(2));
    console.log(`checkPage ${(text.length / 1024).toFixed(0)} KB: median ${m.toFixed(1)} ms, ${count} problems`);
    expect(count).toBeGreaterThan(0);
    // About 3 ms per 8 KB is parsing alone; all rules together stay well under 10x that.
    expect(m).toBeLessThan((STRICT ? 25 : 80) * (kb / 8));
  });
});

/**
 * The checks while typing (F31, FR-CHECK-23, D-57): the open page is checked again with `LIVE_RULES` after each pause in typing,
 * in the checks worker. Real English (US) dictionary, the repository's own documentation as the page. The first check
 * of a page fills the engine's verdict cache; after that each check sees one changed word.
 */
describe('checks while typing performance (F31, D-57)', () => {
  // Two long English documents of the repository, together about 100 KB.
  const source = ['../../../docs/security/web-review-brief.md', '../../../apps/desktop/README.md']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n?/g, '\n'))
    .join('\n');
  const pageOf = (kb: number) => {
    const end = source.indexOf('\n\n', kb * 1024);
    return source.slice(0, end < 0 ? source.length : end + 1);
  };

  it.each([
    ['8 KB', 8],
    ['80 KB', 80],
  ])(
    'checks a %s page with the live rules after each edit',
    async (_label, kb) => {
      await ensureDictionaries({ langs: ['en-US'], log: () => {} });
      const p = dictionaryPaths('en-US');
      const speller = createSpeller(decodeDictionary(new Uint8Array(readFileSync(p.aff)), new Uint8Array(readFileSync(p.dic))), { lang: 'en-US' });
      const engine = createSpellingEngine({ load: () => speller, defaultLanguages: ['en-US'] });
      const ctx = ctxOf({ spelling: engine, rules: new Set(LIVE_RULES) });
      const full = ctxOf({ spelling: engine });
      let text = pageOf(kb);
      const t0 = performance.now();
      checkPage({ path: 'docs/page.md', text }, ctx);
      const first = performance.now() - t0;
      const times: number[] = [];
      const fullTimes: number[] = [];
      let count = 0;
      for (let i = 0; i < 9; i++) {
        // One more word typed in the middle of the page, as between two pauses in typing.
        const at = text.indexOf(' ', Math.floor(text.length / 2) + i * 13);
        text = `${text.slice(0, at)} wrod${i}x${text.slice(at)}`;
        const t1 = performance.now();
        count = checkPage({ path: 'docs/page.md', text }, ctx).length;
        times.push(performance.now() - t1);
        const t2 = performance.now();
        checkPage({ path: 'docs/page.md', text }, full);
        fullTimes.push(performance.now() - t2);
      }
      const m = median(times.slice(2));
      console.log(
        `live checks ${(text.length / 1024).toFixed(0)} KB: first ${first.toFixed(1)} ms, then median ${m.toFixed(1)} ms (every rule: ${median(fullTimes.slice(2)).toFixed(1)} ms), ${count} problems`,
      );
      expect(count).toBeGreaterThan(0);
      // Parsing is most of it (about 3 ms per 8 KB); the worker does it off the typing path.
      expect(m).toBeLessThan((STRICT ? 15 : 60) * (kb / 8));
    },
    60_000,
  );
});
