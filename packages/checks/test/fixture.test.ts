import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractHeadings, parse } from '@gitedit/markdown';
import { decode } from '@gitedit/text';
// @ts-expect-error plain Node script without types
import { createFixture } from '../../../tools/fixture-repo/create.mjs';
// @ts-expect-error plain Node script without types
import { EDGE_CASES } from '../../../tools/fixture-repo/lib/edge-cases.mjs';
import { checkPage, type CheckContext, type Problem } from '../src/index';
import { ctxOf } from './helpers';

/**
 * The fixture repository (tools/fixture-repo) through every rule: `docs/style-guide/links.md` must report exactly
 * the broken links its manifest lists (FR-CHECK-10, FR-LINK-03); no other page may report a broken link, anchor or
 * image (no false positives on the design's acme/platform docs, CRLF/BOM/NFC edge cases included); in the
 * `merging` state the conflict markers match the manifest's conflicted files (FR-CHECK-18).
 */

interface EdgeCases {
  readonly links: {
    readonly page: string;
    readonly broken: readonly { readonly href: string; readonly reason: string }[];
    readonly caseMismatch: readonly { readonly href: string; readonly target: string }[];
  };
  readonly imageWithoutAlt: string;
}
const edge = EDGE_CASES as EdgeCases;

interface Manifest {
  readonly layout: { readonly repo: string };
  readonly merge: { readonly inProgress?: { readonly conflictedFiles: readonly { readonly path: string; readonly conflicts: number }[] } };
}

interface Loaded {
  readonly manifest: Manifest;
  readonly files: string[];
  readonly pages: Map<string, string>;
  readonly ctx: CheckContext;
  readonly dir: string;
}

function walk(root: string, at: string, out: string[]): void {
  for (const name of readdirSync(at)) {
    if (name === '.git' || name === 'node_modules') continue;
    const p = join(at, name);
    if (statSync(p).isDirectory()) walk(root, p, out);
    else out.push(relative(root, p).split(sep).join('/').normalize('NFC'));
  }
}

async function load(state: 'clean' | 'merging'): Promise<Loaded> {
  const dir = mkdtempSync(join(tmpdir(), 'ged-checks-'));
  const manifest = (await createFixture(dir, { quiet: true, force: true, state })) as Manifest;
  const repo = manifest.layout.repo;
  const files: string[] = [];
  walk(repo, repo, files);
  files.sort();
  const pages = new Map<string, string>();
  const slugs: Record<string, string[]> = {};
  for (const f of files) {
    if (!/\.md$/i.test(f)) continue;
    const text = decode(new Uint8Array(readFileSync(join(repo, f)))).text;
    pages.set(f, text);
    slugs[f] = extractHeadings(parse(text)).map((h) => h.slug);
  }
  return { manifest, files, pages, ctx: ctxOf({ files, headings: slugs }), dir };
}

const cleanup = (l: Loaded | undefined) => {
  if (l) rmSync(l.dir, { recursive: true, force: true, maxRetries: 5 });
};

const LINK_RULES = new Set(['link/broken-internal', 'link/broken-anchor', 'link/missing-image', 'link/case-mismatch', 'link/outside-repo', 'link/local-path']);

describe('fixture repository, clean state (manifest.edgeCases)', () => {
  let fx: Loaded;
  beforeAll(async () => {
    fx = await load('clean');
  }, 120_000);
  afterAll(() => cleanup(fx));

  const linkProblems = (path: string): Problem[] => checkPage({ path, text: fx.pages.get(path)! }, fx.ctx).filter((p) => LINK_RULES.has(p.rule));

  it('finds the pages', () => {
    expect(fx.pages.size).toBeGreaterThan(20);
    expect(fx.pages.has(edge.links.page)).toBe(true);
  });

  it('reports exactly the broken links the manifest lists on links.md', () => {
    const problems = linkProblems(edge.links.page);
    const reasons: Record<string, string> = {
      'missing page': 'link/broken-internal',
      'missing heading': 'link/broken-anchor',
      'missing heading on this page': 'link/broken-anchor',
      'missing image': 'link/missing-image',
    };
    const expected = [
      ...edge.links.broken.map((b) => ({ href: b.href, rule: reasons[b.reason] })),
      ...edge.links.caseMismatch.map((c) => ({ href: c.href, rule: 'link/case-mismatch' })),
    ];
    const byHref = (a: { href?: string }, b: { href?: string }) => a.href!.localeCompare(b.href!);
    expect(problems.map((p) => ({ href: p.data?.href, rule: p.rule })).sort(byHref)).toEqual(expected.sort(byHref));
    const caseMismatch = problems.find((p) => p.rule === 'link/case-mismatch')!;
    expect(caseMismatch.data?.target).toBe(edge.links.caseMismatch[0]!.target);
    expect(caseMismatch.fixes[0]).toMatchObject({ label: 'Change to ../glossary.md', autofix: true });
  });

  it('reports no broken links, anchors or images on any other page', () => {
    const unexpected: string[] = [];
    for (const path of fx.pages.keys()) {
      if (path === edge.links.page) continue;
      for (const p of linkProblems(path)) unexpected.push(`${path}:${p.line} ${p.rule} ${p.data?.href ?? ''}`);
    }
    expect(unexpected).toEqual([]);
  });

  it('reports the image without alt text on writing.md', () => {
    const text = fx.pages.get(edge.imageWithoutAlt)!;
    const alt = checkPage({ path: edge.imageWithoutAlt, text }, fx.ctx).filter((p) => p.rule === 'a11y/image-alt');
    expect(alt.map((p) => text.slice(p.from, p.to))).toEqual(['![](writing.assets/heading-levels.png)']);
  });

  it('reports nothing else on the whole repository except one bare localhost URL', () => {
    const all: string[] = [];
    for (const [path, text] of fx.pages)
      for (const p of checkPage({ path, text }, fx.ctx))
        if (!LINK_RULES.has(p.rule) && p.rule !== 'a11y/image-alt') all.push(`${path} ${p.rule} ${text.slice(p.from, p.to)}`);
    expect(all).toEqual(['docs/guides/local-development.md structure/bare-url http://localhost:3000']);
  });

  it('checks every page without throwing, with problems in range and sorted', () => {
    for (const [path, text] of fx.pages) {
      const problems = checkPage({ path, text }, fx.ctx);
      for (const p of problems) {
        expect(p.from).toBeGreaterThanOrEqual(0);
        expect(p.to).toBeLessThanOrEqual(text.length);
        expect(p.from < p.to || (p.from === 0 && p.to === 0)).toBe(true);
        expect(text.slice(p.from, p.to)).toBe(p.quote.exact);
      }
      for (let i = 1; i < problems.length; i++) expect(problems[i - 1]!.from).toBeLessThanOrEqual(problems[i]!.from);
    }
  });
});

describe('fixture repository, merging state (conflict markers)', () => {
  let fx: Loaded;
  beforeAll(async () => {
    fx = await load('merging');
  }, 120_000);
  afterAll(() => cleanup(fx));

  it('reports one conflict-marker problem per conflict the manifest lists, and no structure noise', () => {
    const expected = Object.fromEntries(
      (fx.manifest.merge.inProgress?.conflictedFiles ?? []).filter((f) => f.path.endsWith('.md')).map((f) => [f.path, f.conflicts]),
    );
    expect(Object.keys(expected).length).toBeGreaterThan(0);
    const found: Record<string, number> = {};
    const noise: string[] = [];
    for (const [path, text] of fx.pages) {
      const problems = checkPage({ path, text }, fx.ctx);
      const conflicts = problems.filter((p) => p.rule === 'safety/conflict-marker');
      if (conflicts.length === 0) continue;
      found[path] = conflicts.length;
      for (const p of problems) if (p.category === 'structure') noise.push(`${path}:${p.line} ${p.rule}`);
    }
    expect(found).toEqual(expected);
    expect(noise).toEqual([]);
  });
});
