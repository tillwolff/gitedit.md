import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQuickOpenIndex, type QuickOpenIndex, type QuickOpenPageEntry } from '../src/index';

/**
 * Quick open over the design-matching fixture repository (tools/fixture-repo): page titles and headings exactly as
 * the manifest lists them (what the workspace tree and the link index produce), docs root `docs/`.
 */

interface ManifestPage {
  readonly path: string;
  readonly title: string;
  readonly hidden: string | null;
  readonly headings: readonly { readonly depth: number; readonly text: string; readonly slug: string }[];
}
type CreateFixture = (dest: string, o: { quiet?: boolean; force?: boolean }) => Promise<{ readonly pages: readonly ManifestPage[] }>;
const FIXTURE_MODULE = pathToFileURL(nodePath.resolve(import.meta.dirname, '../../../tools/fixture-repo/create.mjs')).href;

let dir: string;
let index: QuickOpenIndex;
let pages: QuickOpenPageEntry[];
const CURRENT = 'docs/guides/deploy.md';

beforeAll(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'geqf-'));
  const { createFixture } = (await import(/* @vite-ignore */ FIXTURE_MODULE)) as { createFixture: CreateFixture };
  const manifest = await createFixture(nodePath.join(dir, 'fx'), { quiet: true, force: true });
  // Hidden pages (config excludes, gitignored notes) are not in the tree, so not in quick open.
  pages = manifest.pages
    .filter((p) => p.hidden === null)
    .map((p) => ({ path: p.path.normalize('NFC'), title: p.title, headings: p.headings.map((h) => ({ text: h.text, anchor: h.slug, level: h.depth })) }));
  index = createQuickOpenIndex({ root: 'docs' });
  index.setPages(pages);
}, 120_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const titles = (r: { readonly pages: readonly { readonly item: { readonly title: string } }[] }) => r.pages.map((m) => m.item.title);

describe('quick open over the fixture repository', () => {
  it('indexes every visible page and its headings (minus the H1 that repeats the title)', () => {
    expect(index.size.pages).toBe(pages.length);
    expect(index.size.headings).toBeGreaterThan(40);
    expect(index.size.headings).toBeLessThan(pages.reduce((n, p) => n + (p.headings?.length ?? 0), 0));
  });

  it('"depl" finds the deploy page first and its "Deploy steps" heading', () => {
    const r = index.search('depl', { currentPage: CURRENT });
    expect(titles(r)[0]).toBe('Deploy to production');
    expect(r.pages[0]!.highlight).toEqual([0, 1, 2, 3]);
    expect(r.headings.map((h) => h.item.title)).toContain('Deploy steps');
    expect(r.headings.find((h) => h.item.title === 'Deploy steps')).toMatchObject({
      item: { path: CURRENT, anchor: 'deploy-steps', pageTitle: 'Deploy to production' },
    });
  });

  it('"#" lists the current page outline in document order', () => {
    const r = index.search('#', { currentPage: CURRENT });
    expect(r.mode).toBe('headings');
    expect(r.headings.map((h) => h.item.title)).toEqual(['Pipeline', 'Deploy steps', 'Environments', 'Staging']);
  });

  it('matches accents and spaces in titles and paths', () => {
    expect(titles(index.search('cafe'))).toContain('Café');
    expect(titles(index.search('page with'))).toContain('page with spaces');
    expect(titles(index.search('style-guide/examples/'))).toEqual(expect.arrayContaining(['Raw syntax']));
  });

  it('hidden pages are not offered; unknown titles offer "Create page" in the current folder', () => {
    expect(titles(index.search('My local notes'))).not.toContain('My local notes');
    const r = index.search('Rollout plan', { currentPage: CURRENT });
    expect(r.total).toBe(0);
    expect(r.create).toEqual({ title: 'Rollout plan', folder: 'docs/guides', label: 'guides/' });
  });
});
