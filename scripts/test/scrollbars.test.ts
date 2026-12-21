import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Scrollbars across the app (packages/app, ui, preview's Office viewer): one window scrollbar at most, content that
 * does not move sideways when a scrollbar appears, and no arrow buttons on the Windows classic scrollbar.
 */

const ROOT = join(import.meta.dirname, '..', '..');
const SKIP = new Set(['node_modules', 'dist', 'vendor', 'release', 'test-results', 'playwright-report', '.turbo', 'test']);
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/**
 * Rules that scroll only sideways (code blocks, tables, formulas) or are floating menus that grow to fit their
 * scrollbar instead of squeezing their items.
 */
const NO_GUTTER = new Set([
  '.ge-menu-list',
  '.ge-select__list',
  '.ge-markdown table',
  '.ge-markdown pre',
  '.ge-markdown .ge-math--display',
  ':is(.ge-markdown, .ge-ed-prose) .ge-conflict__lines',
  '.ge-dv-ba__content',
  '.ge-dv-codeblock',
  '.ge-fp-pdf__pages',
]);

function cssFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    if (entry.isDirectory()) cssFiles(join(dir, entry.name), out);
    else if (entry.name.endsWith('.css')) out.push(join(dir, entry.name));
  }
}

/** `[selector, declarations]` of every innermost rule (at-rule bodies included, comments removed). */
function rules(css: string): [string, string][] {
  const out: [string, string][] = [];
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)) out.push([(m[1] ?? '').trim().replace(/\s+/g, ' '), m[2] ?? '']);
  return out;
}

describe('scrollbars', () => {
  it('every scroll area keeps a stable scrollbar gutter, so content does not move when its scrollbar appears', () => {
    const files: string[] = [];
    for (const dir of ['packages/app/src', 'packages/ui/src', 'packages/preview/src', 'packages/render/src']) cssFiles(join(ROOT, dir), files);
    const missing: string[] = [];
    for (const file of files) {
      for (const [selector, body] of rules(readFileSync(file, 'utf8'))) {
        if (!/(?:^|[;\s])overflow(?:-y)?\s*:\s*(?:auto|scroll)/.test(body) || NO_GUTTER.has(selector)) continue;
        if (!/scrollbar-gutter\s*:\s*stable/.test(body)) missing.push(`${relative(ROOT, file).replaceAll('\\', '/')}: ${selector}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('the Source editor keeps a stable scrollbar gutter', () => {
    expect(read('packages/editor/src/internal/source.ts')).toMatch(/'\.cm-scroller': \{[^}]*scrollbarGutter: 'stable'/);
  });

  it('scrollbars have no arrow buttons, in the app and in the Office viewer', () => {
    for (const path of ['packages/ui/src/ui.css', 'packages/preview/src/viewer/viewer.css']) {
      expect(rules(read(path)).find(([selector]) => selector === '::-webkit-scrollbar-button')?.[1]).toMatch(/display:\s*none/);
    }
  });

  it('the window itself never scrolls, so a stray positioned element cannot add a second scrollbar', () => {
    expect(rules(read('packages/app/src/styles/app.css')).find(([selector]) => selector === 'html, body')?.[1]).toMatch(/overflow:\s*hidden/);
  });

  it("checkbox, switch and radio contain React Aria's visually hidden input (the second scrollbar on Settings)", () => {
    expect(rules(read('packages/ui/src/ui.css')).find(([selector]) => selector === '.ge-checkbox, .ge-switch, .ge-radio')?.[1]).toMatch(/position:\s*relative/);
  });
});
