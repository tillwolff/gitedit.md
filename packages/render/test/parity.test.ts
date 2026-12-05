import { describe, expect, it } from 'vitest';
import { allElements, canonicalBlocks, fixture, matchBlocks, renderHtml } from './helpers';

/**
 * GitHub parity (S-4, FR-MD-01/02/05/06/09): our HTML for the prototype fixtures compared structurally with GitHub's
 * real output (`github-gfm.html`: POST /markdown, mode gfm, context github/docs, 2026-09-29; `github.html`: mode
 * markdown, which carries the heading anchor ids). Classes, `dir`, styles, highlighting spans, icons and the
 * wrappers GitHub's front end adds are normalized away (see `canonical()` in helpers.ts); tags, kept attributes,
 * text, math TeX, code text and Mermaid sources must match.
 */
/**
 * `mode: gfm` renders like an issue comment, where soft line breaks become `<br>`; repository files (what GitEdit
 * shows) are rendered without them (`github.html`, mode markdown). Drop those `<br>`s from the reference.
 */
function githubFileHtml(): string {
  return fixture('github-gfm.html').replace(/<br>\n/g, '\n');
}

describe('GitHub parity', () => {
  it('tricky.md matches GitHub block for block (except documented differences)', async () => {
    const ours = canonicalBlocks(await renderHtml(fixture('tricky.md')));
    const github = canonicalBlocks(githubFileHtml());
    const { matched, onlyA, onlyB } = matchBlocks(ours, github);
    // Documented deliberate differences (IMPLEMENTATION 3.5 "We deliberately differ", Q-29) and GitHub quirks:
    // - "Price: \$5 and $\$x$ end.": GitHub pairs the escaped `\$` as a math opener and drops escapes; we keep
    //   the author's escapes (`\$` is never a delimiter).
    // - `$$\int_0^1 f(x)\,dx$$`: GitHub's math-renderer text shows `\,` as `,` (escape dropped); KaTeX gets `\,`.
    const allowed = [/^p\(Price:/, /^math\("\\\\int_0\^1/, /^p\(math\("\\\\int_0\^1/];
    const unexpected = [...onlyA, ...onlyB].filter((s) => !allowed.some((re) => re.test(s)));
    expect(unexpected, `unexpected differences:\n${unexpected.join('\n')}`).toEqual([]);
    const parity = matched / Math.max(ours.length, github.length);
    expect(parity).toBeGreaterThanOrEqual(0.9);
  });

  it('tricky2.md (the same constructs without math) matches GitHub completely', async () => {
    const ours = canonicalBlocks(await renderHtml(fixture('tricky2.md')));
    const github = canonicalBlocks(githubFileHtml());
    // tricky2.md is tricky.md without the Math section: every block we render must appear in GitHub's output.
    const { matched, onlyA } = matchBlocks(ours, github);
    expect(onlyA).toEqual([]);
    expect(matched).toBe(ours.length);
  });

  it('heading anchor ids equal GitHub ids (github-slugger on the source text, duplicates suffixed)', async () => {
    const ours = allElements(await renderHtml(fixture('tricky.md')))
      .filter((e) => /^h[1-6]$/.test(e.tagName) && typeof e.properties['id'] === 'string' && e.properties['id'] !== 'user-content-footnote-label')
      .map((e) => String(e.properties['id']));
    const github = allElements(fixture('github.html'))
      .filter((e) => e.tagName === 'a' && String(e.properties['className'] ?? '').includes('anchor'))
      .map((e) => String(e.properties['id']));
    expect(ours).toEqual(github);
    expect(ours).toContain('user-content-emoji-tada-1-not_an_emoji');
    expect(ours).toContain('user-content-heading-code--ünïcode-1');
  });
});
