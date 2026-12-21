import type { RelPath } from '@gitedit/platform';
import type { RenderResult } from '@gitedit/render';

let plainKeys = 0;

/**
 * Read's view of a page the Markdown parser is not given (R3-15, #186: past its length, nesting or time limit): the
 * page's text as it is written, in one preformatted block, made without the parser. The HTML is the text with `&`,
 * `<`, `>` and `"` escaped, so it carries no markup of the page. A new key every time: the DOM commit reuses a block of
 * the same key, and two texts must never share one.
 */
export function plainPageRender(path: RelPath, text: string): RenderResult {
  return {
    path,
    title: '',
    blocks: [
      {
        key: `plain:${++plainKeys}`,
        kind: 'code',
        from: 0,
        to: text.length,
        line: 1,
        html: `<pre class="ge-plain-source"><code>${text.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'))}</code></pre>`,
      },
    ],
    outline: [],
    frontMatter: null,
    links: [],
    diagnostics: [],
    durationMs: 0,
  };
}
