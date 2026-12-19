import { describe, expect, it } from 'vitest';
import {
  createPageRenderer,
  defaultClassifyLink,
  describeMermaid,
  gitEditAssetUrl,
  htmlBalance,
  MERMAID_CAPTION,
  replaceEmoji,
  type RenderHooks,
} from '../src/index';
import { extractHeadings, parse } from '@gitedit/markdown';
import { allElements, renderer, testHooks, textOf } from './helpers';

const DEPLOY = `---
title: Deploy to production
description: Ship a release from main to production.
owner: "@platform-team"
status: published
last_reviewed: 2026-09-12
tags: [deploy, operations]
---

# Deploy to production

This guide walks through shipping a release of the platform, from a
merged pull request to production. It takes about 20 minutes and
needs the \`deployer\` role.

> [!WARNING]
> Deploys are frozen on Fridays after 14:00 UTC. Use the
> [hotfix process](../runbooks/incident-response.md) instead.

## Pipeline

Every tag runs through the same pipeline. Staging must pass the smoke
tests before production is updated.

\`\`\`mermaid
flowchart LR
  merge[Merge to main] --> build[Build & test]
  build --> staging[Deploy staging]
  staging --> smoke{Smoke tests}
  smoke -->|pass| prod[Production]
  smoke -.->|fail| rollback[Roll back]
\`\`\`

## Deploy steps

1. Tag the release from \`main\` and push the tag:

   \`\`\`bash
   git tag -a v2.14.0 -m "Release 2.14.0"
   git push origin v2.14.0
   \`\`\`
2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.
3. Run the smoke tests against staging.

## Environments
### Staging
### Production
## Roll back
`;

async function render(text: string, o: { path?: string; hooks?: RenderHooks; rev?: string | null } = {}) {
  const r = o.hooks ? createPageRenderer({ hooks: o.hooks }) : renderer();
  const res = await r.render({ path: o.path ?? 'docs/guides/deploy.md', text, rev: o.rev ?? null, theme: 'light' });
  return { res, html: res.blocks.map((b) => b.html).join('\n') };
}

describe('the Main board page (docs/guides/deploy.md)', () => {
  it('renders title, front matter properties, outline and blocks', async () => {
    const { res } = await render(DEPLOY);
    expect(res.title).toBe('Deploy to production');
    expect(res.frontMatter?.properties.map((p) => [p.key, p.kind, p.display])).toEqual([
      ['title', 'string', 'Deploy to production'],
      ['description', 'string', 'Ship a release from main to production.'],
      ['owner', 'string', '@platform-team'],
      ['status', 'string', 'published'],
      ['last_reviewed', 'date', '2026-09-12'],
      ['tags', 'list', 'deploy, operations'],
    ]);
    expect(res.frontMatter?.pills.map((p) => p.key)).toEqual(['owner', 'status', 'last_reviewed', 'tags']);
    expect(res.outline.map((o) => [o.id, o.level])).toEqual([
      ['deploy-to-production', 1],
      ['pipeline', 2],
      ['deploy-steps', 2],
      ['environments', 2],
      ['staging', 3],
      ['production', 3],
      ['roll-back', 2],
    ]);
    // Front matter is hidden from the body.
    expect(res.blocks.some((b) => b.kind === 'frontmatter')).toBe(false);
    expect(res.blocks.map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'alert',
      'heading',
      'paragraph',
      'mermaid',
      'heading',
      'list',
      'heading',
      'heading',
      'heading',
      'heading',
    ]);
  });

  it('renders the warning alert with title and the link classified as an internal page', async () => {
    const { res } = await render(DEPLOY);
    const alert = res.blocks.find((b) => b.kind === 'alert')!;
    expect(alert.alertType).toBe('WARNING');
    const els = allElements(alert.html);
    const div = els.find((e) => e.tagName === 'div')!;
    expect(div.properties['className']).toEqual(['markdown-alert', 'markdown-alert-warning', 'ge-alert', 'ge-alert--warning']);
    expect(div.properties['role']).toBe('note');
    expect(textOf(els.find((e) => String(e.properties['className']).includes('ge-alert__title'))!)).toBe('Warning');
    expect(textOf(div)).not.toContain('[!WARNING]');
    const link = els.find((e) => e.tagName === 'a')!;
    expect(link.properties).toMatchObject({
      href: '../runbooks/incident-response.md',
      dataLinkKind: 'internal-page',
      dataLinkTarget: 'docs/runbooks/incident-response.md',
    });
    expect(res.links).toContainEqual({
      href: '../runbooks/incident-response.md',
      kind: 'internal-page',
      target: 'docs/runbooks/incident-response.md',
      blockKey: alert.key,
    });
  });

  it('renders the Mermaid block as a figure placeholder with source and the page line', async () => {
    const { res } = await render(DEPLOY);
    const m = res.blocks.find((b) => b.kind === 'mermaid')!;
    expect(m.mermaid?.source.split('\n')[0]).toBe('flowchart LR');
    // Line 25 is the fence (front matter is lines 1-8); the diagram starts on line 26.
    expect(m.mermaid?.startLine).toBe(26);
    const fig = allElements(m.html).find((e) => e.tagName === 'figure')!;
    expect(fig.properties).toMatchObject({ ariaLabel: 'Mermaid diagram', dataLine: '26' });
    expect(textOf(fig)).toContain(MERMAID_CAPTION);
    expect(describeMermaid(m.mermaid!.source)).toBe(
      'Flowchart: Merge to main, then Build and test, then Deploy staging, then Smoke tests. Pass leads to Production, fail leads to Roll back.',
    );
  });

  it('renders the nested bash block with language label, Copy button and syntax colours', async () => {
    const { res } = await render(DEPLOY);
    const list = res.blocks.find((b) => b.kind === 'list')!;
    const els = allElements(list.html);
    expect(textOf(els.find((e) => String(e.properties['className']).includes('ge-code__lang'))!)).toBe('bash');
    const copy = els.find((e) => e.tagName === 'button')!;
    expect(copy.properties).toMatchObject({ type: 'button', ariaLabel: 'Copy code', dataHint: 'Press to copy the code' });
    expect(textOf(copy)).toBe('Copy');
    const pre = els.find((e) => e.tagName === 'pre')!;
    expect(textOf(pre)).toBe('git tag -a v2.14.0 -m "Release 2.14.0"\ngit push origin v2.14.0');
    // The command in the function colour, the string in the string colour (`--ge-syntax-*` tokens, FR-MD-06).
    expect(list.html).toMatch(/color:var\(--ge-syntax-entity\)[^>]*>git</);
    expect(list.html).toMatch(/color:var\(--ge-syntax-string\)[^>]*> "Release 2.14.0"</);
  });

  it('puts source offsets on blocks and nested elements', async () => {
    const { res } = await render(DEPLOY);
    for (const b of res.blocks) {
      const top = allElements(b.html)[0]!;
      expect(Number(top.properties['dataSrcFrom'])).toBe(b.from);
      expect(Number(top.properties['dataSrcTo'])).toBe(b.to);
      expect(DEPLOY.slice(b.from, b.to).length).toBeGreaterThan(0);
    }
    const list = res.blocks.find((b) => b.kind === 'list')!;
    const items = allElements(list.html).filter((e) => e.tagName === 'li');
    expect(items.map((li) => DEPLOY.slice(Number(li.properties['dataSrcFrom']), Number(li.properties['dataSrcFrom']) + 4))).toEqual(['1. T', '2. W', '3. R']);
    const off = await renderer().render({ path: 'x.md', text: DEPLOY, rev: null, theme: 'light', sourceOffsets: false });
    expect(off.blocks.map((b) => b.html).join('')).not.toContain('data-src-');
  });
});

describe('GitHub extensions (FR-MD-02)', () => {
  it('renders all five alert kinds; nested or marker-only blockquotes stay blockquotes', async () => {
    const kinds = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'];
    const { res } = await render(kinds.map((k) => `> [!${k}]\n> Body of ${k}.`).join('\n\n') + '\n\n- > [!NOTE]\n  > nested\n\n> [!NOTE] same line\n');
    const alerts = res.blocks.filter((b) => b.kind === 'alert');
    expect(alerts.map((a) => a.alertType)).toEqual(kinds);
    for (const a of alerts) expect(a.html).toContain(`ge-alert--${a.alertType!.toLowerCase()}`);
    expect(res.blocks.filter((b) => b.kind !== 'alert').every((b) => !b.html.includes('markdown-alert'))).toBe(true);
  });

  it('replaces emoji shortcodes outside code and keeps unknown names', async () => {
    const { html } = await render('Ship it :rocket: :+1: :not_an_emoji: `:tada:`\n\n```\n:tada:\n```\n');
    expect(html).toContain('Ship it 🚀 👍 :not_an_emoji:');
    expect(html).toContain('<code>:tada:</code>');
    expect(html).not.toContain('🎉');
    expect(replaceEmoji(':TADA: :tada:')).toBe(':TADA: 🎉');
  });

  it('numbers footnotes in reference order and renders the section at the end', async () => {
    const { res } = await render('Second[^b] first[^a] again[^b].\n\n[^a]: Note A.\n[^b]: Note B.\n\n## After\n');
    const last = res.blocks[res.blocks.length - 1]!;
    expect(last.kind).toBe('footnoteDefinition');
    const items = allElements(last.html).filter((e) => e.tagName === 'li');
    expect(items.map((e) => e.properties['id'])).toEqual(['user-content-fn-b', 'user-content-fn-a']);
    const refs = allElements(res.blocks[0]!.html).filter((e) => e.tagName === 'a');
    expect(refs.map((e) => [textOf(e), e.properties['href'], e.properties['id']])).toEqual([
      ['1', '#user-content-fn-b', 'user-content-fnref-b'],
      ['2', '#user-content-fn-a', 'user-content-fnref-a'],
      ['1', '#user-content-fn-b', 'user-content-fnref-b-2'],
    ]);
    // Two back references for the note referenced twice.
    expect(allElements(last.html).filter((e) => String(e.properties['className'] ?? '').includes('data-footnote-backref'))).toHaveLength(3);
  });

  it('gives headings the anchors the link checker, quick open and the editor use (images, footnotes)', async () => {
    // Regression: Read slugged `## Setup ![icon](i.png)` as `setup-icon` and footnote headings after the body, while
    // the rest of the app used `setup-` and source order, so links that Checks accepted went nowhere in Read.
    const text = '## Setup ![icon](i.png)\n\n## Setup\n\nSee[^n].\n\n[^n]: ## Setup\n\n## Setup\n';
    const { res, html } = await render(text);
    const expected = extractHeadings(parse(text)).map((h) => h.slug);
    expect(expected).toEqual(['setup-', 'setup', 'setup-1', 'setup-2']);
    expect(res.outline.map((o) => o.id)).toEqual(['setup-', 'setup', 'setup-2']);
    for (const slug of expected) expect(html).toContain(`id="user-content-${slug}"`);
    // The outline still shows the image's alt text.
    expect(res.outline[0]!.text).toBe('Setup icon');
  });

  it('slugs headings like GitHub, across the whole document', async () => {
    const { res } = await render('# Intro\n\n## Intro\n\n> ## Intro\n\n## Ünïcode `code` & more!\n\n## Emoji :tada:\n');
    expect(res.outline.map((o) => o.id)).toEqual(['intro', 'intro-1', 'intro-2', 'ünïcode-code--more', 'emoji-tada']);
    expect(res.outline[4]!.text).toBe('Emoji 🎉');
    const h = allElements(res.blocks[1]!.html).find((e) => e.tagName === 'h2')!;
    expect(h.properties['id']).toBe('user-content-intro-1');
    const anchor = allElements(res.blocks[1]!.html).find((e) => e.tagName === 'a')!;
    expect(anchor.properties).toMatchObject({ href: '#intro-1', ariaLabel: 'Permalink: Intro', dataLinkKind: 'anchor' });
  });

  it('renders task lists with accessible labels and tables with alignment', async () => {
    const { html } = await render('- [ ] todo\n- [x] done\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n');
    const boxes = allElements(html).filter((e) => e.tagName === 'input');
    expect(boxes.map((b) => b.properties['ariaLabel'])).toEqual(['Incomplete task', 'Completed task']);
    expect(boxes.every((b) => b.properties['disabled'] === true)).toBe(true);
    expect(
      allElements(html)
        .filter((e) => e.tagName === 'td')
        .map((e) => e.properties['align']),
    ).toEqual(['left', 'right']);
  });
});

describe('links and assets (FR-MD-07, FR-MD-08)', () => {
  it('classifies links through the hook and reports broken ones', async () => {
    const known = new Set(['docs/guides/setup.md']);
    const hooks: RenderHooks = {
      classifyLink: (from, href) => {
        const c = defaultClassifyLink(from, href);
        return c.kind === 'internal-page' && c.target !== null && !known.has(c.target) ? { kind: 'broken', target: c.target } : c;
      },
      assetUrl: (p, rev) => gitEditAssetUrl('repo', rev, p),
    };
    const { res } = await render(
      '[setup](setup.md) [gone](gone.md) [ext](https://example.com) [mail](mailto:a@b.c) [top](#intro) [pdf](../files/a.pdf) [ref][r]\n\n[r]: ./setup.md#install',
      { hooks },
    );
    expect(res.links.map((l) => [l.href, l.kind, l.target])).toEqual([
      ['setup.md', 'internal-page', 'docs/guides/setup.md'],
      ['gone.md', 'broken', 'docs/guides/gone.md'],
      ['https://example.com', 'external', null],
      ['mailto:a@b.c', 'external', null],
      ['#intro', 'anchor', 'intro'],
      ['../files/a.pdf', 'internal-asset', 'docs/files/a.pdf'],
      ['./setup.md#install', 'internal-page', 'docs/guides/setup.md'],
    ]);
    expect(res.diagnostics).toEqual([expect.objectContaining({ code: 'broken-link', severity: 'warning', line: 1 })]);
    const ext = allElements(res.blocks[0]!.html).find((e) => e.properties['href'] === 'https://example.com')!;
    expect(ext.properties['rel']).toEqual(['noopener', 'noreferrer', 'nofollow']);
  });

  it('rewrites relative and root-relative images to the asset scheme at the revision; holds https back (Q-28)', async () => {
    const { html } = await render(
      '![a](img/a.png) ![b](/assets/b.drawio.svg) ![c](https://cdn.example/c.png) ![d](../../../escape.png) ![e](./diagram.drawio)',
      { rev: 'abc123' },
    );
    const imgs = allElements(html).filter((e) => e.tagName === 'img');
    expect(imgs.map((i) => i.properties['src'])).toEqual([
      'gitedit-asset://acme-platform/abc123/docs/guides/img/a.png',
      'gitedit-asset://acme-platform/abc123/assets/b.drawio.svg',
      undefined,
      undefined,
      'gitedit-asset://acme-platform/abc123/docs/guides/diagram.drawio',
    ]);
    // The remote URL waits in data-remote-src for the DOM commit (setting "Images from other websites").
    expect(imgs[2]!.properties['dataRemoteSrc']).toBe('https://cdn.example/c.png');
    expect(imgs[2]!.properties['alt']).toBe('c');
    expect(imgs[2]!.properties['dataAssetPath']).toBeUndefined();
    expect(imgs[4]!.properties['dataDrawio']).toBe('docs/guides/diagram.drawio');
    expect(imgs.every((i) => i.properties['loading'] === 'lazy')).toBe(true);
    const { res } = await render('![d](../../../escape.png)');
    expect(res.diagnostics[0]).toMatchObject({ code: 'missing-image' });
  });

  it('never emits a remote image URL in src or srcset: Markdown, raw HTML, pictures, links (Q-28, NFR-08)', async () => {
    const md = [
      '![logo](https://cdn.example/logo.png "Logo") ![rel](//cdn.example/rel.png) ![http](http://plain.example/a.png)',
      '',
      '[![badge](https://img.shields.io/badge/ci-passing-green)](https://ci.example)',
      '',
      '<p align="center"><img src="https://cdn.example/raw.png" alt="Raw" width="120"></p>',
      '',
      '<picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.example/dark.png 1x, local@2x.png 2x"><img src="light.png" alt="x"></picture>',
      '',
      '<picture><source media="(prefers-color-scheme: dark)" srcset="dark.png"><img src="https://cdn.example/remote-light.png" alt="y"></picture>',
      '',
      '![ftp](ftp://files.example/a.png) ![js](javascript:alert(1))',
    ].join('\n');
    const { html, res } = await render(md);
    expect(html).not.toMatch(/\s(src|srcset)="(https?:)?\/\//);
    const els = allElements(html);
    const imgs = els.filter((e) => e.tagName === 'img');
    const held = imgs.map((i) => i.properties['dataRemoteSrc'] ?? null);
    expect(held).toEqual([
      'https://cdn.example/logo.png',
      'https://cdn.example/rel.png',
      'http://plain.example/a.png',
      'https://img.shields.io/badge/ci-passing-green',
      'https://cdn.example/raw.png',
      null,
      'https://cdn.example/remote-light.png',
      null,
      null,
    ]);
    expect(imgs[0]!.properties['title']).toBe('Logo');
    expect(imgs[4]!.properties['width']).toBe(120);
    // Linked images stay linked; the placeholder is the DOM commit's business.
    expect(
      els.find((e) => e.tagName === 'a' && e.properties['href'] === 'https://ci.example')?.children.some((c) => c.type === 'element' && c.tagName === 'img'),
    ).toBe(true);
    const sources = els.filter((e) => e.tagName === 'source');
    expect(sources.map((s) => s.properties['srcSet'] ?? null)).toEqual([null, 'gitedit-asset://acme-platform/worktree/docs/guides/dark.png']);
    expect(sources[0]!.properties['dataRemoteSrcset']).toBe(
      'https://cdn.example/dark.png 1x, gitedit-asset://acme-platform/worktree/docs/guides/local%402x.png 2x',
    );
    // Other schemes are not images: the sanitizer drops them.
    expect(imgs.slice(7).map((i) => i.properties['src'])).toEqual([undefined, undefined]);
    expect(res.diagnostics.filter((d) => d.code === 'missing-image')).toEqual([]);
  });

  it('defaultClassifyLink and gitEditAssetUrl', () => {
    expect(defaultClassifyLink('docs/a.md', '#x%20y')).toEqual({ kind: 'anchor', target: 'x y' });
    expect(defaultClassifyLink('docs/a.md', '../README.md')).toEqual({ kind: 'internal-page', target: 'README.md' });
    expect(defaultClassifyLink('docs/a.md', 'guides/')).toEqual({ kind: 'internal-page', target: 'docs/guides' });
    expect(defaultClassifyLink('docs/a.md', '../../x.md')).toEqual({ kind: 'broken', target: null });
    expect(defaultClassifyLink('docs/a.md', 'my%20page.md')).toEqual({ kind: 'internal-page', target: 'docs/my page.md' });
    expect(gitEditAssetUrl('r', null, 'docs/a b.png')).toBe('gitedit-asset://r/worktree/docs/a%20b.png');
  });
});

describe('raw HTML, unknown syntax, extensions', () => {
  it('groups HTML blocks that leave elements open so the content nests like on GitHub', async () => {
    expect(htmlBalance('<details><summary>x</summary>')).toBe(1);
    expect(htmlBalance('</details>')).toBe(-1);
    expect(htmlBalance('<br><img src=x><hr/>')).toBe(0);
    expect(htmlBalance('<div><!-- </div> --><!-- <p>')).toBe(2);
    // Comments are skipped in one pass, not with a lazy regex (CodeQL js/polynomial-redos): linear time on unclosed ones.
    expect(htmlBalance(`<div>${'<!--'.repeat(50_000)}`)).toBe(1);
    const { res } = await render('<details>\n<summary>More</summary>\n\n## Inside\n\nText.\n\n</details>\n\nAfter.\n');
    expect(res.blocks.map((b) => b.kind)).toEqual(['html', 'paragraph']);
    expect(res.blocks[0]!.rawHtml).toBe(true);
    const els = allElements(res.blocks[0]!.html);
    const details = els.find((e) => e.tagName === 'details')!;
    expect(textOf(details)).toContain('Text.');
    // The heading inside keeps its anchor id and offsets.
    const h = els.find((e) => e.tagName === 'h2')!;
    expect(h.properties['id']).toBe('user-content-inside');
    expect(Number(h.properties['dataSrcFrom'])).toBeGreaterThan(0);
    expect(res.outline.map((o) => o.id)).toEqual(['inside']);
  });

  it('shows unknown dialect syntax literally (FR-MD-11)', async () => {
    const { html } = await render('!!! note "MkDocs"\n    admonition body\n\n:::tip\nDocusaurus directive\n:::\n\n{{< hugo shortcode >}}\n');
    expect(textOf(allElements(html)[0]!)).toBe('!!! note "MkDocs"\nadmonition body');
    expect(html).toContain(':::tip');
    expect(html).toContain('{{&#x3C; hugo shortcode >}}');
  });

  it('runs renderer extensions: fence handlers and hast transforms (FR-MD-12)', async () => {
    const r = createPageRenderer({
      hooks: testHooks,
      extensions: [
        {
          name: 'plantuml',
          version: '1',
          fences: { plantuml: async (code) => ({ html: `<svg class="ge-plantuml"><text>${code.length}</text></svg>` }) },
          transform(tree) {
            tree.children.push({ type: 'comment', value: 'ext' });
          },
        },
      ],
    });
    const res = await r.render({ path: 'a.md', text: '```plantuml\n@startuml\nA -> B\n@enduml\n```\n', rev: null, theme: 'light' });
    expect(res.blocks[0]!.html).toContain('<div class="ge-fence ge-fence--plantuml" data-extension="plantuml"');
    expect(res.blocks[0]!.html).toContain('<svg class="ge-plantuml"><text>24</text></svg>');
    expect(res.blocks[0]!.html).toContain('<!--ext-->');
  });

  it('renders fragments (diff cells, merge panes) without offsets', async () => {
    const html = await renderer().renderFragment('**bold** and [x](x.md)', { path: 'docs/a.md', rev: null, theme: 'light' });
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('data-link-kind="internal-page"');
    expect(html).not.toContain('data-src-from');
  });

  it('honours cancellation', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(renderer().render({ path: 'a.md', text: '# A', rev: null, theme: 'light' }, { signal: ac.signal })).rejects.toMatchObject({
      code: 'CANCELLED',
    });
  });

  it('reports a front matter error with the page line and falls back to the H1 / file name for the title', async () => {
    const bad = await render('---\ntitle: [unclosed\n---\n\n# Heading title\n');
    expect(bad.res.frontMatter?.error?.line).toBe(2);
    expect(bad.res.title).toBe('Heading title');
    const none = await render('Just text.', { path: 'docs/guides/release-notes.md' });
    expect(none.res.title).toBe('release-notes');
    expect(none.res.frontMatter).toBeNull();
  });
});
