import type { EditorHost, MermaidPreview } from './types';

/**
 * Adapter from `@gitedit/render`'s Mermaid renderer interface to the {@link EditorHost} preview (structural types: the editor
 * does not depend on the render package, CONTRIBUTING "Layering").
 */

/** Structurally `MermaidRenderer` of `@gitedit/render` (sandboxed, sanitized SVG). */
export interface MermaidRendererLike {
  render(
    req: { readonly source: string; readonly theme: 'light' | 'dark'; readonly startLine: number; readonly cacheKey: string },
    o?: { signal?: AbortSignal },
  ): Promise<{
    readonly svg?: string;
    readonly ariaLabel?: string;
    readonly error?: { readonly message: string; readonly line: number; readonly diagramLine?: number };
  }>;
}

/**
 * `EditorHost.renderMermaidPreview` from a `MermaidRenderer` (FR-EDIT-07). Errors report the line inside the diagram
 * ("Line 2: …" in the block editor). `theme` follows the app's colour scheme.
 */
export function mermaidPreviewFrom(renderer: MermaidRendererLike, o: { theme: () => 'light' | 'dark' }): NonNullable<EditorHost['renderMermaidPreview']> {
  let n = 0;
  return async (source, { signal }): Promise<MermaidPreview> => {
    const res = await renderer.render({ source, theme: o.theme(), startLine: 1, cacheKey: `editor-preview-${++n}` }, { signal });
    if (res.error) return { error: { message: res.error.message, line: res.error.diagramLine ?? res.error.line } };
    return { ...(res.svg !== undefined ? { svg: res.svg } : {}), ...(res.ariaLabel !== undefined ? { ariaLabel: res.ariaLabel } : {}) };
  };
}
