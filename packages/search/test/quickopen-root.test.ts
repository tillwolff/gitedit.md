// The docs root is trimmed with a linear scan instead of `/^\/+|\/+$/g`, which CodeQL flagged as js/polynomial-redos
// (#196): a root with many `/` must not stall quick open.
import { describe, expect, it } from 'vitest';
import { createQuickOpenIndex } from '../src/index';

describe('quick open docs root (#196)', () => {
  it('trims backslashes and slashes around the root', () => {
    for (const root of ['docs', '/docs/', '\\docs\\', '//docs//', '\\/docs/\\'])
      expect([root, createQuickOpenIndex({ root }).search('zzzz').create]).toEqual([root, { title: 'zzzz', folder: 'docs', label: 'docs/' }]);
    expect(createQuickOpenIndex({ root: '///' }).search('zzzz').create).toEqual({ title: 'zzzz', folder: '', label: '/' });
    expect(createQuickOpenIndex({ root: '\\a/b//' }).search('zzzz').create).toEqual({ title: 'zzzz', folder: 'a/b', label: 'b/' });
  });

  it('stays linear on a root with many slashes', () => {
    const t = performance.now();
    createQuickOpenIndex({ root: `a${'/'.repeat(200_000)}b` });
    expect(performance.now() - t).toBeLessThan(1000);
  });
});
