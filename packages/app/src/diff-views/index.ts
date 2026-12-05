/**
 * Shared diff views for Changes and Compare (owner: diff-ui). Built on the `@gitedit/diff` view models
 * (`RenderedDiffBlock`, `SourceDiffRow`) that `AppServices` returns in `PageDiffView`.
 */
export { PageDiffPanel, displayPathOf, type PageDiffPanelProps } from './PageDiffPanel';
export { RenderedDiffView, PropertyTable, Runs, type RenderedDiffViewProps } from './RenderedDiffView';
export { SourceDiffView, CodeMirrorSourceDiff, type SourceDiffViewProps, type SourceEngineHandle } from './SourceDiffView';
export * from './model';
