import { describe, expect, it } from 'vitest';
import { decodeHead, extractPageMeta, findH1, type MetaProfile } from '../src/index';

const P: MetaProfile = { titleSource: 'frontmatter-h1-filename', orderKey: 'order' };
const m = (text: string, p: MetaProfile = P) => extractPageMeta(text, p);

describe('page metadata (FR-TREE-03 titles, FR-TREE-04 order, FR-TREE-14 drafts)', () => {
  it('front matter title wins over the H1, then the H1, then nothing (file name)', () => {
    expect(m('---\ntitle: Deploy to production\n---\n\n# Deploy\n')).toMatchObject({ title: 'Deploy to production', titleSource: 'frontmatter' });
    expect(m('# Backend services\n\nText.\n')).toMatchObject({ title: 'Backend services', titleSource: 'h1' });
    expect(m('Just text.\n')).toMatchObject({ title: null, titleSource: null });
    expect(m('---\ntitle: ""\n---\n# From H1\n')).toMatchObject({ title: 'From H1', titleSource: 'h1' });
  });

  it('honours titleSource', () => {
    const text = '---\ntitle: FM\n---\n# H1\n';
    expect(m(text, { ...P, titleSource: 'h1-filename' }).title).toBe('H1');
    expect(m(text, { ...P, titleSource: 'filename' }).title).toBeNull();
  });

  it('reads quoted, commented and numeric front matter values', () => {
    const r = m(`---\ntitle: "Deploy: \\"prod\\""   # shown in tree\ndescription: 'It''s the guide.'\norder: 3\nstatus: draft\nsidebar_position: "7"\n---\n`);
    expect(r).toEqual({ title: 'Deploy: "prod"', titleSource: 'frontmatter', description: "It's the guide.", order: 3, draft: true });
    expect(m('---\nsidebar_position: "7"\n---\n', { ...P, orderKey: 'sidebar_position' }).order).toBe(7);
    expect(m('---\ndraft: true\n---\n').draft).toBe(true);
    expect(m('---\nstatus: published\n---\n').draft).toBe(false);
  });

  it('falls back to a YAML parse for block scalars and nested values of wanted keys only', () => {
    expect(m('---\ntitle: >\n  Folded\n  title\ntags:\n  - a\n---\n').title).toBe('Folded title');
    expect(m('---\ntags:\n  - a\n  - b\ntitle: Flat\n---\n').title).toBe('Flat');
    expect(m('---\ntitle: [broken\n---\n# H\n').title).toBe('H');
  });

  it('ignores a front matter block that is not closed or not at the start', () => {
    expect(m('---\ntitle: Open\n# Heading\n').title).toBe('Heading');
    expect(m('\n---\ntitle: Late\n---\n# Heading\n').title).toBe('Heading');
  });

  it('finds ATX and setext H1s, skipping code fences, comments and other levels', () => {
    expect(findH1('## Two\n# One #\n')).toBe('One');
    expect(findH1('#NoSpace\n# Real\n')).toBe('Real');
    expect(findH1('```md\n# not a heading\n```\n# After fence\n')).toBe('After fence');
    expect(findH1('~~~~\n# x\n~~~\n# still code\n~~~~\n# Out\n')).toBe('Out');
    expect(findH1('<!--\n# hidden\n-->\n# Shown\n')).toBe('Shown');
    expect(findH1('Setext title\nover two lines\n===\n')).toBe('Setext title over two lines');
    expect(findH1('- item\n===\n# Atx\n')).toBe('Atx');
    expect(findH1('    # indented code\n# Real\n')).toBe('Real');
    expect(findH1('#\n# Second\n')).toBe('Second');
    expect(findH1('Para\n\n---\n')).toBeNull();
  });

  it('strips inline markup from headings', () => {
    expect(findH1('# **Deploy** to _production_ with `make` [docs](x.md)\n')).toBe('Deploy to production with make docs');
    expect(findH1('# Logo ![alt](l.png) here\n')).toMatch(/^Logo (alt )?here$/); // image alt text: @gitedit/markdown decides
    expect(findH1('# Caf&eacute; &amp; Bar \\*not em\\*\n')).toBe('Café & Bar *not em*');
    expect(findH1('# A <span>b</span> c\n')).toBe('A b c');
  });

  it('decodes heads: BOM, CRLF, truncation at a line break, binary', () => {
    const enc = new TextEncoder();
    expect(decodeHead(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('# Title\r\nText\r\n')]))).toBe('# Title\nText\n');
    const long = enc.encode(`# Café\n${'é'.repeat(100)}\n`);
    expect(decodeHead(long, 12)).toBe('# Café\n');
    expect(decodeHead(new Uint8Array([0, 1, 2, 3]))).toBeNull();
    expect(m(decodeHead(enc.encode('---\r\ntitle: CRLF page\r\n---\r\n'))!).title).toBe('CRLF page');
  });
});
