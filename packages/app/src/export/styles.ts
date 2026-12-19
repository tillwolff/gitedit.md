import tokens from '@gitedit/ui/tokens.css?inline';
import rendered from '@gitedit/render/styles.css?inline';
import paper from '@gitedit/render/export.css?inline';

/**
 * The stylesheets an exported page carries (FR-MD-13), as the bundler resolved them (KaTeX's CSS inlined into the
 * rendered-page styles, its font URLs pointing at the app's own files). `exportCss` turns them into the file's styles.
 * A module of its own, loaded on the first export, so the app does not carry the text from start-up.
 */
export const EXPORT_STYLES = `${tokens}\n${rendered}\n${paper}`;
