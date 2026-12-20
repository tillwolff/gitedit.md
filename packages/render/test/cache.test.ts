import { describe, expect, it } from 'vitest';
import { parse } from '@gitedit/markdown';
import { renderer } from './helpers';

const PAGE = '# Title\n\nFirst paragraph.\n\n## Section\n\nSecond paragraph with [link](other.md).\n\n```ts\nconst a = 1\n```\n\nThird paragraph.\n';

describe('block cache (NFR-03)', () => {
  it('re-renders only changed blocks; keys of unchanged blocks are stable', async () => {
    const r = renderer();
    const a = await r.render({ path: 'docs/a.md', text: PAGE, rev: null, theme: 'light' });
    expect(r.stats).toMatchObject({ hits: 0, misses: a.blocks.length });
    const edited = PAGE.replace('First paragraph.', 'First paragraph, edited.');
    const b = await r.render({ path: 'docs/a.md', text: edited, rev: null, theme: 'light' });
    expect(r.stats).toMatchObject({ hits: a.blocks.length - 1, misses: 1 });
    expect(b.blocks.map((x) => x.key).filter((k) => !a.blocks.some((y) => y.key === k))).toHaveLength(1);
    // Blocks after the edit moved: same key, new offsets in their HTML.
    const third = b.blocks[b.blocks.length - 1]!;
    expect(third.key).toBe(a.blocks[a.blocks.length - 1]!.key);
    expect(third.from).toBe(a.blocks[a.blocks.length - 1]!.from + ', edited'.length);
    expect(third.html).toContain(`data-src-from="${third.from}"`);
    // An identical render is all hits.
    await r.render({ path: 'docs/a.md', text: edited, rev: null, theme: 'light' });
    expect(r.stats.misses).toBe(0);
  });

  it('heading slugs depend on the whole document: an edit elsewhere changes the key of a later duplicate heading', async () => {
    const r = renderer();
    const text = '## Setup\n\nText.\n\n## Setup\n';
    const a = await r.render({ path: 'a.md', text, rev: null, theme: 'light' });
    expect(a.blocks[2]!.html).toContain('user-content-setup-1');
    const b = await r.render({ path: 'a.md', text: text.replace('## Setup\n\nText', '## Install\n\nText'), rev: null, theme: 'light' });
    expect(b.blocks[2]!.html).toContain('id="user-content-setup"');
    // The second heading is now `setup` (not `setup-1`): a new key, served by the HTML cached for the first heading.
    expect(b.blocks[2]!.key).toBe(a.blocks[0]!.key);
    expect(r.stats).toMatchObject({ misses: 1, hits: 2 });
  });

  it('link classification and revision are part of the key', async () => {
    let broken = false;
    const r = renderer({
      hooks: {
        classifyLink: (_from, href) => (broken ? { kind: 'broken', target: null } : { kind: 'internal-page', target: href }),
        assetUrl: (p, rev) => `asset://${rev ?? 'wt'}/${p}`,
      },
    });
    const text = '[x](x.md)\n\n![i](i.png)\n';
    await r.render({ path: 'a.md', text, rev: null, theme: 'light' });
    broken = true;
    const b = await r.render({ path: 'a.md', text, rev: null, theme: 'light' });
    expect(b.blocks[0]!.html).toContain('data-link-kind="broken"');
    expect(r.stats).toMatchObject({ misses: 1, hits: 1 });
    const c = await r.render({ path: 'a.md', text, rev: 'abc', theme: 'light' });
    expect(c.blocks[1]!.html).toContain('asset://abc/i.png');
  });

  it('duplicate blocks get unique keys; clearCache drops everything', async () => {
    const r = renderer();
    const res = await r.render({ path: 'a.md', text: 'Same.\n\n---\n\nSame.\n\n---\n', rev: null, theme: 'light' });
    const keys = res.blocks.map((b) => b.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[2]).toBe(`${keys[0]}~2`);
    r.clearCache();
    await r.render({ path: 'a.md', text: 'Same.', rev: null, theme: 'light' });
    expect(r.stats.hits).toBe(0);
  });

  it('reuses a parse from the caller', async () => {
    const r = renderer();
    const parsed = parse(PAGE);
    const res = await r.render({ path: 'a.md', text: PAGE, parsed, rev: null, theme: 'light' });
    expect(res.blocks).toHaveLength(6);
  });
});
