/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createPageRenderer, GITHUB_SANITIZE_SCHEMA, GFM_TAGFILTER, MERMAID_MAJOR, MERMAID_VERSION, mermaidConfig, mermaidThemeVariables } from '../src/index';
import { testHooks } from './helpers';

describe('render contracts', () => {
  it('sanitize schema allows GitHub extras and never style', () => {
    expect(GITHUB_SANITIZE_SCHEMA.tagNames).toEqual(expect.arrayContaining(['picture', 'details', 'kbd', 'sub', 'sup']));
    expect(GITHUB_SANITIZE_SCHEMA.attributes?.['*']).not.toContain('style');
    expect(GITHUB_SANITIZE_SCHEMA.attributes?.['img']).toEqual(expect.arrayContaining(['width', 'height', 'align']));
    expect(GFM_TAGFILTER).toContain('script');
  });

  it('mermaid runs strict and monochrome, with GitHub layout settings; dark inverts', () => {
    const cfg = mermaidConfig('light');
    expect(cfg['securityLevel']).toBe('strict');
    expect(cfg['startOnLoad']).toBe(false);
    expect((cfg['themeVariables'] as Record<string, string>)['lineColor']).toBe('#0A0A0A');
    expect(cfg['gantt']).toEqual({ useWidth: 1200 });
    expect(cfg['sequence']).toMatchObject({ diagramMarginY: 40 });
    expect(mermaidThemeVariables('dark')['lineColor']).toBe('#FAFAFA');
    expect(mermaidThemeVariables('dark')['primaryColor']).toBe('#0A0A0A');
    expect(mermaidConfig('dark')['darkMode']).toBe(true);
  });

  it('the installed Mermaid is the pinned GitHub version (Q-30)', () => {
    const require = createRequire(import.meta.url);
    const pkg = JSON.parse(readFileSync(require.resolve('mermaid/package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe(MERMAID_VERSION);
    expect(Number(MERMAID_VERSION.split('.')[0])).toBe(MERMAID_MAJOR);
  });

  it('createPageRenderer returns a working renderer', async () => {
    const r = createPageRenderer({ hooks: testHooks });
    const res = await r.render({ path: 'docs/a.md', text: '# Hello\n\nWorld.', rev: null, theme: 'light' });
    expect(res.path).toBe('docs/a.md');
    expect(res.title).toBe('Hello');
    expect(res.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph']);
    expect(res.durationMs).toBeGreaterThan(0);
  });
});
