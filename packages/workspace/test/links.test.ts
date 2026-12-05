import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { buildSourceMap, parse, type LinkRef } from '@gitedit/markdown';
import { applyEdits, decode, encode } from '@gitedit/text';
import {
  brokenLinkFix,
  brokenLinkMessage,
  createLinkIndex,
  linkEditsForFile,
  mapPrefix,
  relativeLinkTo,
  resolveHref,
  rewriteDestination,
  targetPathOfRaw,
  type LinkTarget,
} from '../src/index';

const files = new Set([
  'docs/README.md',
  'docs/glossary.md',
  'docs/guides/deploy.md',
  'docs/guides/deploy.assets/pipeline.png',
  'docs/guides/setup.md',
  'docs/other dir/My Page.md',
  'docs/runbooks/README.md',
  'docs/style-guide/examples/café.md',
]);
const dirs = new Set([
  '',
  'docs',
  'docs/guides',
  'docs/guides/deploy.assets',
  'docs/other dir',
  'docs/runbooks',
  'docs/style-guide',
  'docs/style-guide/examples',
]);
const exists = (p: string) => {
  if (files.has(p)) return true;
  if (dirs.has(p)) return 'dir' as const;
  for (const f of files) if (f.toLowerCase() === p.toLowerCase()) return { caseMismatch: f };
  return false;
};
const anchors = (p: string) => (p === 'docs/guides/deploy.md' ? ['deploy-steps', 'roll-back'] : p === 'docs/glossary.md' ? [] : undefined);
const r = (from: string, href: string): LinkTarget => resolveHref(from, href, exists, anchors);

describe('resolveHref (one resolver: navigation, checker, backlinks, rewriting)', () => {
  it('resolves relative, ./, ../ and root-relative paths like GitHub', () => {
    expect(r('docs/guides/deploy.md', 'setup.md')).toEqual({ kind: 'page', path: 'docs/guides/setup.md', anchor: null, exists: true });
    expect(r('docs/guides/deploy.md', './setup.md')).toMatchObject({ path: 'docs/guides/setup.md', exists: true });
    expect(r('docs/guides/deploy.md', '../glossary.md')).toMatchObject({ kind: 'page', path: 'docs/glossary.md', exists: true });
    expect(r('docs/guides/deploy.md', '/docs/glossary.md')).toMatchObject({ kind: 'page', path: 'docs/glossary.md', exists: true });
    expect(r('docs/guides/deploy.md', 'deploy.assets/pipeline.png')).toEqual({ kind: 'asset', path: 'docs/guides/deploy.assets/pipeline.png', exists: true });
  });

  it('decodes %20, keeps anchors, strips queries, and finds folders', () => {
    expect(r('docs/README.md', 'other%20dir/My%20Page.md#top')).toMatchObject({ kind: 'page', path: 'docs/other dir/My Page.md', anchor: 'top', exists: true });
    expect(r('docs/README.md', 'guides/deploy.md?plain=1#deploy-steps')).toMatchObject({ path: 'docs/guides/deploy.md', anchor: 'deploy-steps' });
    expect(r('docs/README.md', 'style-guide/examples/caf%C3%A9.md')).toMatchObject({ path: 'docs/style-guide/examples/café.md', exists: true });
    expect(r('docs/README.md', 'runbooks/')).toEqual({ kind: 'folder', path: 'docs/runbooks', exists: true });
    expect(r('docs/README.md', 'guides')).toEqual({ kind: 'folder', path: 'docs/guides', exists: true });
    expect(r('docs/README.md', 'nowhere/')).toEqual({ kind: 'folder', path: 'docs/nowhere', exists: false });
  });

  it('classifies external links, same-page anchors and escapes', () => {
    expect(r('docs/README.md', 'https://spec.commonmark.org/')).toEqual({ kind: 'external', url: 'https://spec.commonmark.org/' });
    expect(r('docs/README.md', 'mailto:docs@example.com')).toMatchObject({ kind: 'external' });
    expect(r('docs/README.md', '//cdn.example.com/x.png')).toMatchObject({ kind: 'external' });
    expect(r('docs/guides/deploy.md', '#roll-back')).toEqual({ kind: 'anchor', anchor: 'roll-back', slugExists: true });
    expect(r('docs/guides/deploy.md', '#user-content-roll-back')).toMatchObject({ slugExists: true });
    expect(r('docs/guides/deploy.md', '#Roll-Back')).toMatchObject({ slugExists: true });
    expect(r('docs/guides/deploy.md', '#rollback-plan')).toMatchObject({ kind: 'anchor', slugExists: false });
    expect(r('docs/README.md', '../../../etc/passwd')).toEqual({ kind: 'outside', path: null });
    expect(r('docs/README.md', '')).toMatchObject({ kind: 'page', path: 'docs/README.md', exists: true });
  });

  it('matches case-sensitively and reports case mismatches (Q-17)', () => {
    expect(r('docs/style-guide/links.md', '../Glossary.md')).toEqual({
      kind: 'page',
      path: 'docs/Glossary.md',
      anchor: null,
      exists: false,
      caseMismatch: 'docs/glossary.md',
    });
    expect(r('docs/guides/deploy.md', 'Deploy.assets/pipeline.png')).toMatchObject({
      kind: 'asset',
      exists: false,
      caseMismatch: 'docs/guides/deploy.assets/pipeline.png',
    });
  });
});

const md = (text: string) => buildSourceMap(parse(text, { rawSyntax: 'none' }));

const SAMPLE = [
  '---',
  'title: Guide',
  '---',
  '',
  '# Guide',
  '',
  'See [setup](./setup.md#install "Setup page") and [spaced](<../other dir/My Page.md>) and [enc](../other%20dir/My%20Page.md#top).',
  'Ref [style][ref] and collapsed [ref][] and ![img](guide.assets/shot.png).',
  'Inline `[not a link](setup.md)` and <https://example.com> and <img src="guide.assets/pic.png" width="200">.',
  '',
  '```md',
  '[fenced](setup.md)',
  '```',
  '',
  '[ref]: setup.md#config  "Title"',
  '',
  '| a | b |',
  '|---|---|',
  '| [cell](./setup.md) | x |',
  '',
].join('\n');

describe('rewriting (destination-only splices, FR-LINK-02)', () => {
  const link = (text: string, dest: string): LinkRef => {
    const m = md(text);
    const l = m.links.find((x) => x.dest === dest);
    if (!l) throw new Error(`no link ${dest}`);
    return l;
  };

  it('keeps the author style: ./, anchors, queries, titles, angle brackets, %20', () => {
    const text = '[a](./setup.md#install "T") [b](<../other dir/My Page.md>) [c](../other%20dir/My%20Page.md?x=1#top) [d](/docs/guides/setup.md)';
    expect(rewriteDestination(link(text, './setup.md#install'), 'docs/guides/deploy.md', 'docs/guides/setup.md', 'docs/guides/install.md')).toBe(
      './install.md#install',
    );
    expect(rewriteDestination(link(text, '../other dir/My Page.md'), 'docs/guides/deploy.md', 'docs/other dir/My Page.md', 'docs/other dir/Our Page.md')).toBe(
      '../other dir/Our Page.md',
    );
    expect(
      rewriteDestination(link(text, '../other%20dir/My%20Page.md?x=1#top'), 'docs/guides/deploy.md', 'docs/other dir/My Page.md', 'docs/other dir/Our Page.md'),
    ).toBe('../other%20dir/Our%20Page.md?x=1#top');
    expect(rewriteDestination(link(text, '/docs/guides/setup.md'), 'docs/guides/deploy.md', 'docs/guides', 'docs/handbook')).toBe('/docs/handbook/setup.md');
    // unaffected
    expect(rewriteDestination(link(text, './setup.md#install'), 'docs/guides/deploy.md', 'docs/glossary.md', 'docs/terms.md')).toBeNull();
  });

  it('rebases relative links inside a moved file (foo.md → foo/README.md)', () => {
    const text = '[s](./setup.md) [g](../glossary.md) ![p](deploy.assets/pipeline.png) [me](deploy.md#x) [root](/docs/glossary.md) [ext](https://x.y)';
    const map = (p: string) =>
      mapPrefix(mapPrefix(p, 'docs/guides/deploy.md', 'docs/guides/deploy/README.md'), 'docs/guides/deploy.assets', 'docs/guides/deploy/deploy.assets');
    const { edits } = linkEditsForFile(text, md(text), 'docs/guides/deploy.md', 'docs/guides/deploy/README.md', map);
    expect(applyEdits(text, edits)).toBe(
      '[s](../setup.md) [g](../../glossary.md) ![p](deploy.assets/pipeline.png) [me](README.md#x) [root](/docs/glossary.md) [ext](https://x.y)',
    );
  });

  it('rewrites HTML src/href/srcset and reference definitions, never code or autolinks', () => {
    const map = (p: string) => mapPrefix(p, 'docs/guides/guide.assets', 'docs/guides/guide/guide.assets');
    const { edits, count } = linkEditsForFile(SAMPLE, md(SAMPLE), 'docs/guides/guide.md', 'docs/guides/guide/README.md', map);
    const out = applyEdits(SAMPLE, edits);
    expect(count).toBe(5);
    expect(out).toContain(
      'See [setup](../setup.md#install "Setup page") and [spaced](<../../other dir/My Page.md>) and [enc](../../other%20dir/My%20Page.md#top).',
    );
    expect(out).toContain('![img](guide.assets/shot.png)');
    expect(out).toContain('<img src="guide.assets/pic.png" width="200">');
    expect(out).toContain('Inline `[not a link](setup.md)` and <https://example.com>');
    expect(out).toContain('[fenced](setup.md)');
    expect(out).toContain('[ref]: ../setup.md#config  "Title"');
    expect(out).toContain('| [cell](../setup.md) | x |');
    const srcset = '<picture><source srcset="a.png 1x, b.png 2x"><img src="a.png"></picture>\n';
    const s = linkEditsForFile(srcset, md(srcset), 'docs/x.md', 'docs/sub/x.md', (p) => p);
    expect(applyEdits(srcset, s.edits)).toBe('<picture><source srcset="../a.png 1x, ../b.png 2x"><img src="../a.png"></picture>\n');
  });

  it('encodes new segments in the style of the old destination', () => {
    const t = '[a](<old name.md>) [b](old%20name.md) [c](old.md) [d](caf%C3%A9.md)';
    const map = (p: string) =>
      p === 'docs/old name.md' ? 'docs/new (1).md' : p === 'docs/old.md' ? 'docs/new name.md' : p === 'docs/café.md' ? 'docs/thé.md' : p;
    const out = applyEdits(t, linkEditsForFile(t, md(t), 'docs/x.md', 'docs/x.md', map).edits);
    expect(out).toBe('[a](<new (1).md>) [b](new%20%281%29.md) [c](new%20name.md) [d](th%C3%A9.md)');
  });

  it('keeps trailing slashes of folder links and follows case-mismatched links', () => {
    const t = '[r](../runbooks/) [g](../Glossary.md)';
    const map = (p: string) => mapPrefix(mapPrefix(p, 'docs/runbooks', 'docs/ops/runbooks'), 'docs/glossary.md', 'docs/terms.md');
    const actualPath = (p: string) => (p === 'docs/Glossary.md' ? 'docs/glossary.md' : null);
    const out = applyEdits(t, linkEditsForFile(t, md(t), 'docs/guides/a.md', 'docs/guides/a.md', map, { actualPath }).edits);
    expect(out).toBe('[r](../ops/runbooks/) [g](../terms.md)');
  });

  it('changes no byte outside destination ranges (property, LF and CRLF)', () => {
    const segment = fc.constantFrom(
      'setup.md',
      './setup.md',
      '../glossary.md',
      '<a b.md>',
      'a%20b.md',
      'deploy.assets/x.png',
      'https://x.y',
      '#top',
      'sub/',
      '/docs/x.md',
    );
    const piece = fc.oneof(
      segment.map((d) => `[t](${d})`),
      segment.map((d) => `![i](${d} "title")`),
      segment.map((d) => `<img src="${d.replace(/[<>]/g, '')}">`),
      fc.constantFrom('text ', '`[code](setup.md)` ', '\n\n', '* item\n', '> quote [q](setup.md)\n', '\n```\n[f](setup.md)\n```\n'),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 12 }), fc.boolean(), (pieces, crlf) => {
        const canonical = pieces.join(' ');
        const bytes = new TextEncoder().encode(crlf ? canonical.replace(/\n/g, '\r\n') : canonical);
        const { text, encoding } = decode(bytes);
        const map = (p: string) => mapPrefix(mapPrefix(p, 'docs/guides/setup.md', 'docs/setup/start.md'), 'docs/guides', 'docs/handbook');
        const before = md(text);
        const { edits } = linkEditsForFile(text, before, 'docs/guides/page.md', 'docs/handbook/page.md', map);
        // Every splice is exactly a destination range: no other byte can change.
        const ranges = new Set([...before.links, ...before.definitions].filter((l) => l.destRange).map((l) => `${l.destRange!.from}:${l.destRange!.to}`));
        for (const e of edits) {
          expect(ranges.has(`${e.from}:${e.to}`)).toBe(true);
          expect(e.insert).not.toMatch(/[\n\r]/);
        }
        // Every rewritten link still points at its (moved) target from the new location.
        const out = applyEdits(text, edits);
        const after = md(out);
        expect(after.links.length).toBe(before.links.length);
        const pairs = before.links.map((a, i) => {
          const b = after.links[i]!;
          const ta =
            a.dest === null || a.kind === 'autolink' || a.kind === 'literal' ? null : targetPathOfRaw('docs/guides/page.md', a.dest, a.kind === 'html');
          return ta === null
            ? { got: b.dest, want: a.dest }
            : { got: targetPathOfRaw('docs/handbook/page.md', b.dest ?? '', b.kind === 'html'), want: map(ta) };
        });
        expect(pairs.map((x) => x.got)).toEqual(pairs.map((x) => x.want));
        // Through the codec, CRLF files keep CRLF everywhere.
        const written = new TextDecoder().decode(encode(out, encoding));
        expect(crlf && /(^|[^\r])\n/.test(written)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});

describe('link index (backlinks, broken links, headings)', () => {
  const index = () => {
    const ix = createLinkIndex();
    const pages: Record<string, string> = {
      'docs/README.md': '# Docs\n\n- [Deploy](guides/deploy.md)\n- [Runbooks](runbooks/)\n- ![Pipeline](guides/deploy.assets/pipeline.png)\n',
      'docs/glossary.md': '# Glossary\n\nSee [deploy steps][d].\n\n[d]: guides/deploy.md#deploy-steps "Steps"\n',
      'docs/guides/deploy.md':
        '# Deploy to production\n\n## Deploy steps\n\n## Roll back\n\n[Setup](./setup.md) · [Back](#roll-back) · [Nowhere](#nowhere) · <a href="../glossary.md">Glossary</a>\n',
      'docs/guides/setup.md':
        '# Setup\n\n[Deploy](deploy.md#rollback-plan) · [Missing](onboarding.md) · ![Old](deploy.assets/logo.png) · [Case](../Glossary.md) · [Out](../../../x.md)\n',
      'docs/runbooks/README.md': '# Runbooks\n\n[Home](../README.md)\n',
    };
    for (const [p, t] of Object.entries(pages)) ix.update(p, md(t));
    ix.setFiles([...Object.keys(pages), 'docs/guides/deploy.assets/pipeline.png']);
    ix.setComplete(true);
    return ix;
  };

  it('lists backlinks of pages, folder pages (via folder links) and assets, including definitions', () => {
    const ix = index();
    expect(ix.backlinks('docs/guides/deploy.md').map((b) => [b.from, b.link.kind, b.link.dest])).toEqual([
      ['docs/README.md', 'inline', 'guides/deploy.md'],
      ['docs/glossary.md', 'reference', 'guides/deploy.md#deploy-steps'],
      ['docs/guides/setup.md', 'inline', 'deploy.md#rollback-plan'],
    ]);
    expect(ix.backlinks('docs/runbooks/README.md').map((b) => b.from)).toEqual(['docs/README.md']);
    expect(ix.backlinks('docs/guides/deploy.assets/pipeline.png').map((b) => [b.from, b.link.image])).toEqual([['docs/README.md', true]]);
    // case-mismatched links count as backlinks (they work on Windows and macOS)
    expect(
      ix
        .backlinks('docs/glossary.md')
        .map((b) => b.from)
        .sort(),
    ).toEqual(['docs/guides/deploy.md', 'docs/guides/setup.md']);
    expect(
      ix
        .backlinksUnder('docs/guides')
        .map((b) => b.from)
        .sort(),
    ).toEqual([
      'docs/README.md',
      'docs/README.md',
      'docs/glossary.md',
      'docs/guides/deploy.md',
      'docs/guides/setup.md',
      'docs/guides/setup.md',
      'docs/guides/setup.md',
    ]);
  });

  it('reports broken links with reasons (FR-LINK-03) and headings', () => {
    const ix = index();
    const broken = ix.brokenLinks().map((b) => [b.from, b.link.dest, b.reason]);
    expect(broken).toEqual([
      ['docs/guides/deploy.md', '#nowhere', 'missing-anchor'],
      ['docs/guides/setup.md', 'deploy.md#rollback-plan', 'missing-anchor'],
      ['docs/guides/setup.md', 'onboarding.md', 'missing-file'],
      ['docs/guides/setup.md', 'deploy.assets/logo.png', 'missing-file'],
      ['docs/guides/setup.md', '../Glossary.md', 'case-mismatch'],
      ['docs/guides/setup.md', '../../../x.md', 'outside-scope'],
    ]);
    expect(ix.brokenLinks('docs/guides/deploy.md')).toHaveLength(1);
    expect(ix.headings('docs/guides/deploy.md').map((h) => h.slug)).toEqual(['deploy-to-production', 'deploy-steps', 'roll-back']);
    expect(ix.resolve('docs/guides/deploy.md', 'setup.md')).toMatchObject({ kind: 'page', exists: true });
    ix.remove('docs/guides/setup.md');
    expect(ix.resolve('docs/guides/deploy.md', 'setup.md')).toMatchObject({ kind: 'page', exists: true }); // still in the file list
    ix.setFiles(['docs/README.md']);
    expect(ix.resolve('docs/guides/deploy.md', 'setup.md')).toMatchObject({ kind: 'page', exists: false });
  });

  it('describes broken links and fixes case mismatches (Q-17)', () => {
    const ix = index();
    const broken = ix.brokenLinks('docs/guides/setup.md');
    expect(broken.map(brokenLinkMessage)).toEqual([
      'Link to "deploy.md#rollback-plan": that page has no heading "#rollback-plan".',
      'Link to "onboarding.md": the page does not exist.',
      'Image to "deploy.assets/logo.png": the file does not exist.',
      'Link to "../Glossary.md" only works on Windows and macOS: the file is "glossary.md". It breaks on GitHub.',
      'Link to "../../../x.md" points outside the repository.',
    ]);
    const cm = broken.find((b) => b.reason === 'case-mismatch')!;
    const text =
      '# Setup\n\n[Deploy](deploy.md#rollback-plan) · [Missing](onboarding.md) · ![Old](deploy.assets/logo.png) · [Case](../Glossary.md) · [Out](../../../x.md)\n';
    const fix = brokenLinkFix(cm)!;
    expect(text.slice(0, fix.from) + fix.insert + text.slice(fix.to)).toContain('[Case](../glossary.md)');
    expect(brokenLinkFix(broken[0]!)).toBeNull();
    expect(relativeLinkTo('docs/guides/deploy.md', 'docs/other dir/My Page (2).md')).toBe('../other%20dir/My%20Page%20\\(2\\).md');
    expect(relativeLinkTo('docs/guides/deploy.md', 'docs/runbooks/README.md')).toBe('../runbooks/README.md');
  });

  it('reports a folder link in another letter case as a case mismatch, with a fix that keeps the slash and anchor (Q-17)', () => {
    // Regression: folder targets dropped the case mismatch, so `Sub/` for `docs/sub/` was a folder that "does not exist".
    const ix = createLinkIndex();
    ix.setFiles(['docs/page.md', 'docs/sub/README.md', 'docs/sub/a.md']);
    const text = '[a](Sub/) [b](Sub) [c](Sub/#intro) [d](Nowhere/)\n';
    ix.update('docs/page.md', md(text));
    ix.setComplete(true);
    expect(ix.resolve('docs/page.md', 'Sub/')).toEqual({ kind: 'folder', path: 'docs/Sub', exists: false, caseMismatch: 'docs/sub' });
    const broken = ix.brokenLinks();
    expect(broken.map((b) => [b.link.dest, b.reason])).toEqual([
      ['Sub/', 'case-mismatch'],
      ['Sub', 'case-mismatch'],
      ['Sub/#intro', 'case-mismatch'],
      ['Nowhere/', 'missing-file'],
    ]);
    expect(brokenLinkMessage(broken[0]!)).toBe('Link to "Sub/" only works on Windows and macOS: the folder is "sub". It breaks on GitHub.');
    expect(broken.slice(0, 3).map((b) => brokenLinkFix(b)?.insert)).toEqual(['sub/', 'sub', 'sub/#intro']);
    expect(brokenLinkFix(broken[3]!)).toBeNull();
  });

  it('does not report assets before the file list is known, nor unindexed pages before the cold index completes', () => {
    const ix = createLinkIndex();
    ix.update('docs/a.md', md('![x](x.png) [b](b.md)\n'));
    expect(ix.filesKnown).toBe(false);
    expect(ix.brokenLinks()).toEqual([]);
    ix.setComplete(true);
    expect(ix.brokenLinks().map((b) => b.link.dest)).toEqual(['b.md']);
  });

  it('applies a docs-root scope', () => {
    const ix = createLinkIndex({ scope: 'docs' });
    ix.update('docs/a.md', md('[agents](../AGENTS.md)\n'));
    ix.setFiles(['docs/a.md', 'AGENTS.md']);
    expect(ix.resolve('docs/a.md', '../AGENTS.md')).toEqual({ kind: 'outside', path: 'AGENTS.md' });
    expect(ix.brokenLinks()).toEqual([]);
  });
});
