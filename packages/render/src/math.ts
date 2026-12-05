import katex from 'katex';
import { LruCache } from './hash';
import type { MathRenderer } from './types';

/**
 * KaTeX 0.18 (FR-MD-05, IMPLEMENTATION 3.5 "Math"): `trust: false` (no `\href`, `\includegraphics`, `\htmlClass`...),
 * a `maxExpand` limit against macro bombs, `maxSize` against huge boxes, HTML + MathML output (screen readers read the
 * MathML). Invalid TeX throws; the pipeline turns the error into an inline error and a `math-syntax` diagnostic.
 * Results are memoized per expression (the block cache covers unchanged blocks, this covers repeated formulas).
 */
export const KATEX_OPTIONS = {
  throwOnError: true,
  trust: false,
  maxExpand: 1000,
  maxSize: 50,
  output: 'htmlAndMathml',
  strict: 'ignore',
} as const;

export function createKatexRenderer(o: { cacheSize?: number } = {}): MathRenderer {
  const cache = new LruCache<string, string>(o.cacheSize ?? 2000);
  const render = (tex: string, displayMode: boolean): string => {
    const key = (displayMode ? 'D' : 'I') + tex;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const html = katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode });
    cache.set(key, html);
    return html;
  };
  return {
    renderInline: (tex) => render(tex, false),
    renderDisplay: (tex) => render(tex, true),
  };
}

/** User-readable message of a KaTeX error (`KaTeX parse error: ` prefix removed). */
export function mathErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^KaTeX parse error:\s*/, '').trim() || 'Invalid math expression.';
}
