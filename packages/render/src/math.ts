import katex from 'katex';
import { LruCache } from './hash';
import type { MathRenderer } from './types';

/**
 * KaTeX 0.19 (FR-MD-05, IMPLEMENTATION 3.5 "Math"): `trust: false` (no `\href`, `\includegraphics`, `\htmlClass`...),
 * a `maxExpand` limit against macro bombs, `maxSize` against huge boxes, HTML + MathML output (screen readers read the
 * MathML). Invalid TeX throws; the pipeline turns the error into an inline error and a `math-syntax` diagnostic.
 * Results are memoized per expression (the block cache covers unchanged blocks, this covers repeated formulas).
 *
 * `renderFallback` (unless `fallback: false`) renders a formula KaTeX rejects with MathJax 4, which GitHub uses
 * (`mathjax.ts`, loaded on first use; F26). It rejects when MathJax cannot render the formula either; results and
 * MathJax's rejections are memoized like KaTeX's (other failures, such as a chunk that did not load, are not).
 */
export const KATEX_OPTIONS = {
  throwOnError: true,
  trust: false,
  maxExpand: 1000,
  maxSize: 50,
  output: 'htmlAndMathml',
  strict: 'ignore',
} as const;

export function createKatexRenderer(o: { cacheSize?: number; fallback?: boolean } = {}): MathRenderer {
  const cache = new LruCache<string, string>(o.cacheSize ?? 2000);
  const fallbackCache = new LruCache<string, Promise<string>>(o.cacheSize ?? 2000);
  const render = (tex: string, displayMode: boolean): string => {
    const key = (displayMode ? 'D' : 'I') + tex;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const html = katex.renderToString(tex, { ...KATEX_OPTIONS, displayMode });
    cache.set(key, html);
    return html;
  };
  const renderFallback = (tex: string, displayMode: boolean): Promise<string> => {
    const key = (displayMode ? 'D' : 'I') + tex;
    const hit = fallbackCache.get(key);
    if (hit !== undefined) return hit;
    const forget = (err: unknown): never => {
      // Not MathJax's verdict on the formula (a chunk did not load): the next render tries again.
      fallbackCache.delete(key);
      throw err;
    };
    const html = loadMathJax().then(
      (m) =>
        m.renderMathJax(tex, displayMode).catch((err: unknown) => {
          if (err instanceof m.MathJaxRejection) throw err;
          return forget(err);
        }),
      forget,
    );
    fallbackCache.set(key, html);
    return html;
  };
  return {
    renderInline: (tex) => render(tex, false),
    renderDisplay: (tex) => render(tex, true),
    ...(o.fallback === false ? {} : { renderFallback }),
  };
}

let mathJax: Promise<typeof import('./mathjax')> | null = null;

/** MathJax is only loaded once a formula needs it (F26: KaTeX renders nearly everything; MathJax is large). */
function loadMathJax(): Promise<typeof import('./mathjax')> {
  mathJax ??= import('./mathjax').catch((err: unknown) => {
    mathJax = null;
    throw err;
  });
  return mathJax;
}

/** User-readable message of a KaTeX error (`KaTeX parse error: ` prefix removed). */
export function mathErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^KaTeX parse error:\s*/, '').trim() || 'Invalid math expression.';
}
