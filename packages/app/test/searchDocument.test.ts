import { describe, expect, it } from 'vitest';
import { searchDocument } from '../src/workers/searchDocument';

/** FR-SRCH-01: what the full-text index sees of a page. */
describe('searchDocument', () => {
  const MD = [
    '---',
    'title: Deploy guide',
    'tags: [deploy, Operations]',
    'status: published',
    '---',
    '',
    '# Deploy to production',
    '',
    'Read the [API reference](../reference/api.md "API") and **bold** _words_.',
    '',
    '## Steps',
    '',
    '- Run `pnpm build`',
    '- Check [the dashboard][dash]',
    '',
    '> [!NOTE]',
    '> Quoted ~~old~~ text.',
    '',
    '| Column | Value |',
    '| --- | --- |',
    '| a | b |',
    '',
    '```sh',
    'kubectl rollout status',
    '```',
    '',
    '<details><summary>Logs</summary><!-- hidden comment --></details>',
    '',
    '## Steps',
    '',
    '[dash]: https://grafana.example.com',
    '',
  ].join('\n');

  it('keeps the text of every block, one per line, without Markdown syntax, link targets or front matter', () => {
    const d = searchDocument('docs/guides/deploy.md', MD);
    expect(d.text.split('\n')).toEqual([
      'Deploy to production',
      'Read the API reference and bold words.',
      'Steps',
      'Run pnpm build',
      'Check the dashboard',
      'Quoted old text.',
      'Column',
      'Value',
      'a',
      'b',
      'kubectl rollout status',
      'Logs',
      'Steps',
    ]);
    expect(d.text).not.toMatch(/grafana|reference\/api|hidden comment|published/);
  });

  it('records headings with GitHub anchors at their offsets, plus title, tags and status', () => {
    const d = searchDocument('docs/guides/deploy.md', MD);
    expect(d.title).toBe('Deploy guide');
    expect(d.tags).toEqual(['deploy', 'Operations']);
    expect(d.status).toBe('published');
    expect(d.headings).toEqual([
      { offset: 0, text: 'Deploy to production', anchor: 'deploy-to-production' },
      { offset: d.text.indexOf('Steps'), text: 'Steps', anchor: 'steps' },
      { offset: d.text.lastIndexOf('Steps'), text: 'Steps', anchor: 'steps-1' },
    ]);
    for (const h of d.headings ?? []) expect(d.text.slice(h.offset, h.offset + h.text.length)).toBe(h.text);
  });

  it('falls back to the H1 or file name for the title and reads comma-separated tags', () => {
    expect(searchDocument('docs/a.md', '# First heading\n\ntext\n').title).toBe('First heading');
    expect(searchDocument('docs/b.md', '# First heading\n', { titleSource: 'filename' }).title).not.toBe('First heading');
    expect(searchDocument('docs/c.md', '---\ntags: ops, release\nstatus: 3\n---\nx\n')).toMatchObject({ tags: ['ops', 'release'], status: null });
  });
});
