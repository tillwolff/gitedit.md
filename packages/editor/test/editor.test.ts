import { describe, expect, it } from 'vitest';
import { INPUT_RULES, SLASH_ITEMS, filterSlashItems, mathPreviewFrom, mermaidPreviewFrom } from '../src/index';
import { moveSlashIndex } from '../src/internal/slash';
import { normalizeUri, resolveRelative } from '../src/internal/context';

describe('slash menu items (Edit.md §4.3)', () => {
  it('has the 16 designed items in order', () => {
    expect(SLASH_ITEMS.map((i) => i.label)).toEqual([
      'Heading 1',
      'Heading 2',
      'Heading 3',
      'Bulleted list',
      'Numbered list',
      'Task list',
      'Quote',
      'Divider',
      'Table',
      'Code block',
      'Alert',
      'Details',
      'Mermaid diagram',
      'Math',
      'Image or file',
      'draw.io diagram',
    ]);
    expect(SLASH_ITEMS.filter((i) => i.group === 'Text')).toHaveLength(8);
  });

  it('filters by prefix, then substring', () => {
    expect(filterSlashItems('head').map((i) => i.id)).toEqual(['h1', 'h2', 'h3']);
    expect(filterSlashItems('diag').map((i) => i.id)).toEqual(['mermaid', 'drawio']);
    expect(filterSlashItems('')).toHaveLength(16);
    expect(filterSlashItems('zzz')).toEqual([]);
  });

  it('arrow keys move down the list and across the two columns', () => {
    const items = [...SLASH_ITEMS];
    expect(moveSlashIndex(items, 0, 'ArrowDown')).toBe(1);
    expect(moveSlashIndex(items, 0, 'ArrowUp')).toBe(15);
    expect(moveSlashIndex(items, 2, 'ArrowRight')).toBe(10); // Heading 3 → Alert (same row)
    expect(moveSlashIndex(items, 10, 'ArrowLeft')).toBe(2);
    const filtered = filterSlashItems('head');
    expect(moveSlashIndex(filtered, 1, 'ArrowRight')).toBe(1);
  });

  it('lists the input rules of FR-EDIT-04', () => {
    expect(INPUT_RULES.map((r) => r.trigger)).toEqual(['# ', '- ', '1. ', '- [ ] ', '> ', '```', '---', '**bold**', '`code`']);
  });
});

describe('page-relative paths', () => {
  it('resolves images and links against the page', () => {
    expect(resolveRelative('docs/guides/deploy.md' as never, '../assets/a.png')).toBe('docs/assets/a.png');
    expect(resolveRelative('docs/guides/deploy.md' as never, 'img/b%20c.png')).toBe('docs/guides/img/b c.png');
    expect(resolveRelative('docs/guides/deploy.md' as never, '/docs/x.png')).toBe('docs/x.png');
    expect(resolveRelative('docs/guides/deploy.md' as never, 'https://x.dev/a.png')).toBeNull();
    expect(resolveRelative('README.md' as never, '../../etc/passwd')).toBeNull();
  });
});

describe('host adapters for @gitedit/render', () => {
  it('maps a MermaidRenderer and a MathRenderer to the preview callbacks', async () => {
    const preview = mermaidPreviewFrom(
      {
        render: async (req) =>
          req.source.includes('bad')
            ? { error: { message: 'Parse error', line: 12, diagramLine: 2 } }
            : { svg: `<svg data-theme="${req.theme}"/>`, ariaLabel: 'Flowchart' },
      },
      { theme: () => 'dark' },
    );
    expect(await preview('flowchart LR', { signal: new AbortController().signal })).toEqual({ svg: '<svg data-theme="dark"/>', ariaLabel: 'Flowchart' });
    expect(await preview('bad', { signal: new AbortController().signal })).toEqual({ error: { message: 'Parse error', line: 2 } });
    const math = mathPreviewFrom({ renderInline: (t) => `i:${t}`, renderDisplay: (t) => `d:${t}` });
    expect(math('x', true)).toBe('d:x');
    expect(math('x', false)).toBe('i:x');
  });
});

describe('normalizeUri (as micromark)', () => {
  it('keeps exactly the characters micromark keeps and encodes every other ASCII character (CodeQL: overly permissive range)', () => {
    const kept = "!#$&'()*+,-./0123456789:;=?@ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz~";
    for (let code = 0; code < 128; code++) {
      const c = String.fromCharCode(code);
      if (c === '%') continue;
      expect(normalizeUri(`a${c}b`), `character ${code}`).toBe(`a${kept.includes(c) ? c : encodeURIComponent(c)}b`);
    }
  });
});
