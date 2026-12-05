import type { RenderedDiffBlock, SourceDiffRow } from '@gitedit/diff';
import { RenderedDiffView } from '../diff-views/RenderedDiffView';
import { SourceDiffView } from '../diff-views/SourceDiffView';
import '../diff-views/diff-views.css';

/**
 * Diff renderers shared by Changes, Compare (and anything else that shows a page diff). The implementation lives in
 * `src/diff-views/` (owner: diff-ui): {@link PageDiffPanel} is the full main area (header, column labels, body,
 * change navigation); `RenderedDiff` / `SourceDiff` are the bare bodies (Changes.md §2.2, Compare.md §2.2).
 */
export { PageDiffPanel, type PageDiffPanelProps } from '../diff-views/PageDiffPanel';

/** Rendered diff body (FR-DIFF-05/06/07/08). `path` is the page snippets (math, Mermaid, images) render for. */
export function RenderedDiff({
  blocks,
  layout,
  path = '',
  onExpandFold,
}: {
  readonly blocks: readonly RenderedDiffBlock[];
  readonly layout: 'inline' | 'split';
  readonly path?: string;
  readonly onExpandFold?: (id: string) => void;
}) {
  return <RenderedDiffView blocks={blocks} layout={layout} path={path} {...(onExpandFold ? { onExpandFold } : {})} />;
}

/** Source diff body (FR-DIFF-04). */
export function SourceDiff({
  rows,
  layout,
  onExpandFold,
}: {
  readonly rows: readonly SourceDiffRow[];
  readonly layout: 'inline' | 'split';
  readonly onExpandFold?: (id: string) => void;
}) {
  return <SourceDiffView rows={rows} layout={layout} {...(onExpandFold ? { onExpandFold } : {})} />;
}
