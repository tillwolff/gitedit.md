import { describe, expect, it, vi } from 'vitest';
import { createKatexRenderer } from '../src/math';

/** `renderFallback`'s memo (F26): MathJax's verdicts are kept, a failure on the way (a chunk not loading) is not. */

const calls: string[] = [];
vi.mock('../src/mathjax', () => {
  class MathJaxRejection extends Error {}
  let failedOnce = false;
  return {
    MathJaxRejection,
    renderMathJax: async (tex: string) => {
      calls.push(tex);
      if (tex === 'bad') throw new MathJaxRejection('Undefined control sequence');
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('Failed to fetch dynamically imported module');
      }
      return `<span class="ge-mathjax">${tex}</span>`;
    },
  };
});

describe('MathJax fallback memo (F26)', () => {
  it('tries again after a failure that is not a verdict, and keeps results and rejections', async () => {
    const k = createKatexRenderer();
    await expect(k.renderFallback!('x', false)).rejects.toThrow(/dynamically imported/);
    await expect(k.renderFallback!('x', false)).resolves.toBe('<span class="ge-mathjax">x</span>');
    await expect(k.renderFallback!('x', false)).resolves.toBe('<span class="ge-mathjax">x</span>');
    await expect(k.renderFallback!('bad', false)).rejects.toThrow(/Undefined control sequence/);
    await expect(k.renderFallback!('bad', false)).rejects.toThrow(/Undefined control sequence/);
    expect(calls).toEqual(['x', 'x', 'bad']);
  });
});
