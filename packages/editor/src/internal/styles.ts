/**
 * Editor styles (Edit.md §2.3, Source.md §2.4) on the `@gitedit/ui` tokens (`--ge-*`, defined by
 * `@gitedit/ui/tokens.css`, which the app loads; fallbacks keep the editor usable without it). Black and white only:
 * colour appears for warnings and errors (Mermaid/TeX errors, the caution/warning alerts).
 *
 * Text size (Settings "Text size"): `--ge-ed-text-scale` (default 1, set by the app on an ancestor) multiplies the
 * font sizes of page text only: paragraphs, headings, tables, footnotes, code in code blocks, raw blocks, front matter,
 * math previews and the Source editor (`source.ts`, `cm.ts`). The chrome (toolbar, menus, pickers, problem card, code
 * block bars) keeps its size. Font sizes, not CSS `zoom`: ProseMirror and CodeMirror map pointer and caret
 * coordinates themselves, which `zoom` on an ancestor would throw off.
 */
export const EDITOR_CSS = /* css */ `
.ge-editor{position:relative;height:100%;min-height:0;display:flex;flex-direction:column;background:var(--ge-paper,#fff);color:var(--ge-ink,#0a0a0a);font-family:var(--ge-font-sans,system-ui,sans-serif)}
.ge-editor [hidden]{display:none !important}
.ge-ed-scroller{flex:1 1 auto;min-height:0;overflow:auto;position:relative}
.ge-ed-article{width:var(--ge-article-width,680px);max-width:calc(100% - 112px);margin:0 auto;padding:36px 0 40vh;position:relative}
.ge-ed-sourcepane{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.ge-ed-sourcepane > .cm-editor{flex:1 1 auto;min-height:0}
.ge-ed-layer{position:absolute;inset:0;pointer-events:none;z-index:var(--ge-z-popover,50)}
.ge-ed-layer > *{pointer-events:auto}
.ge-ed-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}

/* ---- ProseMirror base (prosemirror-view/style/prosemirror.css) */
.ge-ed-prose{position:relative;word-wrap:break-word;white-space:pre-wrap;white-space:break-spaces;font-variant-ligatures:none;font-feature-settings:"liga" 0;outline:none;font-size:calc(var(--ge-fs-160,16px) * var(--ge-ed-text-scale,1));line-height:var(--ge-lh-loose,1.7);color:var(--ge-text-strong,#262626);caret-color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose pre{white-space:pre-wrap}
.ge-ed-prose li{position:relative}
.ProseMirror-hideselection *::selection{background:transparent}
.ProseMirror-hideselection{caret-color:transparent}
.ProseMirror [draggable][contenteditable=false]{user-select:text}
.ProseMirror-selectednode{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px;border-radius:2px}
li.ProseMirror-selectednode{outline:none}
li.ProseMirror-selectednode:after{content:"";position:absolute;left:-32px;right:-2px;top:-2px;bottom:-2px;border:2px solid var(--ge-ink,#0a0a0a);pointer-events:none}
img.ProseMirror-separator{display:inline !important;border:none !important;margin:0 !important}
.ProseMirror-gapcursor{display:none;pointer-events:none;position:absolute}
.ProseMirror-gapcursor:after{content:"";display:block;position:absolute;top:-2px;width:20px;border-top:1px solid var(--ge-ink,#0a0a0a);animation:ProseMirror-cursor-blink 1.1s steps(2, start) infinite}
@keyframes ProseMirror-cursor-blink{to{visibility:hidden}}
.ProseMirror-focused .ProseMirror-gapcursor{display:block}
.ge-ed-prose ::selection{background:var(--ge-surface-selection,#d9d9d9)}

/* ---- content (Edit.md §2.3) */
.ge-ed-prose > :first-child{margin-top:0}
.ge-ed-prose p{margin:14px 0 0}
.ge-ed-prose h1{margin:28px 0 0;font-size:calc(var(--ge-fs-400,40px) * var(--ge-ed-text-scale,1));line-height:var(--ge-lh-tight,1.15);font-weight:700;letter-spacing:var(--ge-tracking-h1,-0.025em);color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose h2{margin:36px 0 0;font-size:calc(var(--ge-fs-240,24px) * var(--ge-ed-text-scale,1));line-height:var(--ge-lh-heading,1.3);font-weight:600;letter-spacing:var(--ge-tracking-h2,-0.015em);color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose h3{margin:28px 0 0;font-size:calc(var(--ge-fs-200,20px) * var(--ge-ed-text-scale,1));line-height:var(--ge-lh-heading,1.3);font-weight:600;color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose h4,.ge-ed-prose h5,.ge-ed-prose h6{margin:24px 0 0;font-size:calc(var(--ge-fs-170,17px) * var(--ge-ed-text-scale,1));font-weight:600;color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose ul,.ge-ed-prose ol{margin:14px 0 0;padding-left:24px}
.ge-ed-prose li{padding-left:4px}
.ge-ed-prose li > p{margin:0}
.ge-ed-prose li > :not(p):first-child{margin-top:0}
.ge-ed-prose blockquote{margin:14px 0 0;padding:0 0 0 16px;border-left:3px solid var(--ge-border-strong,#d6d6d6);color:var(--ge-text-secondary,#595959)}
.ge-ed-prose blockquote > p:first-child{margin-top:0}
.ge-ed-prose hr{margin:28px 0 0;border:0;border-top:1px solid var(--ge-border-subtle,#e8e8e8);padding:4px 0}
.ge-ed-prose hr.ProseMirror-selectednode{outline-offset:-2px}
.ge-ed-prose a{color:var(--ge-ink,#0a0a0a);text-decoration:underline;text-underline-offset:3px}
.ge-ed-prose strong{color:var(--ge-ink,#0a0a0a);font-weight:600}
.ge-ed-prose code{font-family:var(--ge-font-mono,ui-monospace,monospace);font-size:0.86em;padding:2px 6px;border:1px solid var(--ge-border-subtle,#e8e8e8);border-radius:var(--ge-radius-5,5px);background:var(--ge-surface-code,#f5f5f5);color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose del{text-decoration:line-through}
.ge-ed-prose table{border-collapse:collapse;margin:16px 0 0;width:auto;font-size:calc(var(--ge-fs-150,15px) * var(--ge-ed-text-scale,1));line-height:1.5;table-layout:fixed}
.ge-ed-prose th,.ge-ed-prose td{border:1px solid var(--ge-border-subtle,#e8e8e8);padding:6px 12px;min-width:64px;vertical-align:top;position:relative}
.ge-ed-prose th{text-align:left;font-weight:600;background:var(--ge-surface-panel,#fafafa);color:var(--ge-ink,#0a0a0a)}
.ge-ed-prose .selectedCell:after{content:"";position:absolute;inset:0;background:var(--ge-surface-selection,#d9d9d9);opacity:.45;pointer-events:none}
.ge-ed-prose .footnote-definition{margin:14px 0 0;font-size:calc(var(--ge-fs-140,14px) * var(--ge-ed-text-scale,1));color:var(--ge-text-secondary,#595959)}
.ge-ed-prose .footnote-definition:before{content:"[^" attr(data-label) "]:";font-family:var(--ge-font-mono);font-size:calc(12px * var(--ge-ed-text-scale,1));margin-right:6px}
.ge-ed-prose sup.footnote-ref{font-size:.75em}
.ge-ed-prose sup.footnote-ref:before{content:"["}.ge-ed-prose sup.footnote-ref:after{content:"]"}
.ge-ed-prose .ProseMirror-search-match{background:var(--ge-surface-pressed,#e3e3e3);border-radius:2px;outline:1px solid var(--ge-border-strong,#d6d6d6)}
.ge-ed-prose .ProseMirror-active-search-match{background:var(--ge-surface-selection,#d9d9d9);outline:1px solid var(--ge-ink,#0a0a0a)}
.ge-ed-raw-inline{font-size:0.82em;color:var(--ge-text-secondary,#595959)}

/* task items */
.ge-ed-prose ul:has(> .ge-ed-task){padding-left:4px;list-style:none}
.ge-ed-task{display:flex;gap:8px;align-items:flex-start;list-style:none;padding-left:0}
.ge-ed-task__check{flex-shrink:0;display:flex;align-items:center;height:1.7em}
.ge-ed-task__check input{width:15px;height:15px;margin:0;accent-color:var(--ge-ink,#0a0a0a);cursor:pointer}
.ge-ed-task__body{flex:1;min-width:0}
.ge-ed-prose .ge-ed-task__body > p{margin:0}
.ge-ed-prose .ge-ed-task__body > :not(p):first-child{margin-top:0}
.ge-ed-task[data-checked="true"] > .ge-ed-task__body{color:var(--ge-text-secondary,#595959)}

/* code blocks (edit variant) */
.ge-ed-code{margin:12px 0 16px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:var(--ge-radius-10,10px);background:var(--ge-surface-panel,#fafafa);overflow:hidden;white-space:normal}
.ge-ed-code.is-selected{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-code__bar,.ge-ed-raw__bar{display:flex;align-items:center;gap:8px;height:34px;padding:0 6px;border-bottom:1px solid var(--ge-border-subtle,#e8e8e8);font-size:12px;color:var(--ge-text-secondary,#595959);user-select:none}
.ge-ed-code__label{display:flex;align-items:center;gap:6px;padding-left:6px;font-weight:500;color:var(--ge-text-strong,#262626)}
.ge-ed-spacer{flex:1}
.ge-ed-code__lang{display:flex;align-items:center;gap:4px;height:24px;padding:0 6px 0 8px;border:1px solid var(--ge-border,#e3e3e3);border-radius:6px;background:var(--ge-paper,#fff);font-family:var(--ge-font-mono);font-size:11.5px;color:var(--ge-text-strong,#262626);cursor:pointer}
.ge-ed-code__lang:hover,.ge-ed-ghost:hover,.ge-ed-btn:hover{background:var(--ge-surface-hover,#f2f2f2)}
.ge-ed-ghost{display:flex;align-items:center;gap:6px;height:26px;padding:0 8px;border:0;border-radius:6px;background:transparent;font-family:inherit;font-size:12px;color:var(--ge-text-secondary,#595959);cursor:pointer}
.ge-ed-code__body .cm-editor,.ge-ed-mermaid__code .cm-editor,.ge-ed-math__code .cm-editor,.ge-ed-raw__editor .cm-editor{background:transparent}
.ge-ed-mermaid__split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);min-height:120px}
.ge-ed-mermaid__code{border-right:1px solid var(--ge-border-subtle,#e8e8e8);min-width:0}
.ge-ed-mermaid__preview{margin:0;padding:12px;display:flex;align-items:center;justify-content:center;overflow:auto;background:var(--ge-paper,#fff);min-height:120px;color:var(--ge-text-tertiary,#6b6b6b);font-size:12px}
.ge-ed-mermaid__preview.is-stale{opacity:.45}
.ge-ed-mermaid__preview svg{max-width:100%;height:auto}
.ge-ed-math__preview{padding:10px 14px;border-top:1px solid var(--ge-border-subtle,#e8e8e8);background:var(--ge-paper,#fff);text-align:center;overflow-x:auto;color:var(--ge-text-tertiary,#6b6b6b);font-size:calc(13px * var(--ge-ed-text-scale,1))}
.ge-ed-preview-error{padding:0 14px;font-size:12px;color:var(--ge-danger,#cf222e);font-family:var(--ge-font-mono)}
.ge-ed-preview-error:not(:empty){padding:8px 14px;border-top:1px solid var(--ge-danger-border,#ffcecb);background:var(--ge-danger-bg,#ffebe9)}
.ge-ed-select{height:24px;padding:0 6px;border:1px solid var(--ge-border,#e3e3e3);border-radius:6px;background:var(--ge-paper,#fff);font-family:inherit;font-size:12px;color:var(--ge-text-strong,#262626)}

/* raw blocks (FR-EDIT-14) */
.ge-ed-raw{margin-top:26px;border:1px dashed var(--ge-border-dashed,#bdbdbd);border-radius:var(--ge-radius-10,10px);background:var(--ge-surface-panel,#fafafa);overflow:hidden;white-space:normal}
.ge-ed-raw.is-selected{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
/* git's conflict regions (FR-GIT-03): render's .ge-conflict box and CSS, selected like a raw block */
.ge-ed-prose .ge-conflict{margin-top:26px;white-space:normal;cursor:default}
.ge-ed-prose .ge-conflict.is-selected{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-raw__bar{padding:0 6px 0 12px;border-bottom:1px dashed var(--ge-border-strong,#d6d6d6)}
.ge-ed-raw__label{flex:1;font-size:12px;color:var(--ge-text-secondary,#595959)}
.ge-ed-raw__label strong{font-weight:600;color:var(--ge-ink,#0a0a0a)}
.ge-ed-raw__src{margin:0;padding:12px 14px;font-family:var(--ge-font-mono);font-size:calc(13px * var(--ge-ed-text-scale,1));line-height:1.7;color:var(--ge-text-strong,#262626);white-space:pre;overflow-x:auto}
.ge-ed-btn{height:30px;padding:0 12px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:7px;background:var(--ge-paper,#fff);font-family:inherit;font-size:12.5px;font-weight:500;color:var(--ge-ink,#0a0a0a);cursor:pointer}
.ge-ed-btn--sm{height:24px;padding:0 8px;border-radius:6px;font-size:12px;font-weight:400}

/* front matter, alerts, details, images, inline math */
.ge-ed-fm{margin:0 0 20px;border:1px solid var(--ge-border-subtle,#e8e8e8);border-radius:var(--ge-radius-10,10px);background:var(--ge-surface-panel,#fafafa);white-space:normal}
.ge-ed-fm__label{height:28px;display:flex;align-items:center;padding:0 12px;font-size:11.5px;font-weight:600;color:var(--ge-text-secondary,#595959);border-bottom:1px solid var(--ge-border-subtle,#e8e8e8)}
.ge-ed-fm__src{margin:0;padding:10px 12px;font-family:var(--ge-font-mono);font-size:calc(12px * var(--ge-ed-text-scale,1));line-height:1.6;color:var(--ge-text-secondary,#595959);white-space:pre-wrap}
.ge-ed-alert{margin:20px 0 0;padding:6px 14px;border-left:3px solid var(--ge-ink,#0a0a0a)}
.ge-ed-alert[data-type="warning"]{border-left-color:var(--ge-warning,#9a6700)}
.ge-ed-alert[data-type="caution"]{border-left-color:var(--ge-danger,#cf222e)}
.ge-ed-alert__bar{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;user-select:none}
.ge-ed-alert[data-type="warning"] .ge-ed-alert__bar{color:var(--ge-warning,#9a6700)}
.ge-ed-alert[data-type="caution"] .ge-ed-alert__bar{color:var(--ge-danger,#cf222e)}
.ge-ed-alert__type{font-weight:600;border-color:transparent;background:transparent;color:inherit}
.ge-ed-alert__body > p:first-child{margin-top:5px}
.ge-ed-details{margin:14px 0 0;border:1px solid var(--ge-border-subtle,#e8e8e8);border-radius:var(--ge-radius-10,10px);padding:6px 14px 10px}
.ge-ed-details__bar{display:flex;align-items:center;gap:6px;color:var(--ge-text-secondary,#595959)}
.ge-ed-details__summary{flex:1;border:0;background:transparent;font:inherit;font-weight:600;color:var(--ge-ink,#0a0a0a);padding:4px 0;outline:none}
.ge-ed-details__summary:focus-visible{box-shadow:0 1px 0 var(--ge-ink,#0a0a0a)}
.ge-ed-details__body > p:first-child{margin-top:6px}
.ge-ed-img{position:relative;display:inline-block;max-width:100%;line-height:0;vertical-align:bottom}
.ge-ed-img--block{display:block;width:fit-content;margin-top:14px}
.ge-ed-img img{max-width:100%;height:auto;border-radius:4px}
.ge-ed-img.is-selected img{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-img__handle{display:none;position:absolute;right:-5px;bottom:-5px;width:10px;height:10px;border-radius:2px;background:var(--ge-ink,#0a0a0a);border:2px solid var(--ge-paper,#fff);cursor:nwse-resize;touch-action:none}
.ge-ed-img.is-selected .ge-ed-img__handle{display:block}
.ge-ed-img--diagram img{cursor:pointer}
.ge-ed-img--diagram:hover img{outline:1px solid var(--ge-border-strong,#d6d6d6);outline-offset:4px}
.ge-ed-img__edit{position:absolute;top:8px;right:8px;display:none;align-items:center;gap:6px;height:28px;padding:0 10px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:7px;background:var(--ge-paper,#fff);color:var(--ge-ink,#0a0a0a);font:500 12.5px/1 var(--ge-font-sans,system-ui);cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.08)}
.ge-ed-img__edit:hover{background:var(--ge-surface-hover,#f5f5f5)}
.ge-ed-img__edit:focus-visible{outline:2px solid var(--ge-focus-color,#0a0a0a);outline-offset:2px}
.ge-ed-img--diagram:hover .ge-ed-img__edit,.ge-ed-img--diagram.is-selected .ge-ed-img__edit,.ge-ed-img__edit:focus-visible{display:inline-flex}
.ge-ed-img__edit[hidden]{display:none!important}
.ge-ed-img__remote{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 10px;max-width:100%;line-height:1.4;vertical-align:middle;white-space:normal}
.ge-ed-img__remote-load{display:inline-flex;align-items:center;gap:8px;min-height:34px;max-width:100%;box-sizing:border-box;padding:6px 12px;border:1px dashed var(--ge-border-dashed,#bdbdbd);border-radius:var(--ge-radius-8,8px);background:var(--ge-surface-panel,#fafafa);font:400 13px/1.4 var(--ge-font-sans,system-ui,sans-serif);color:var(--ge-text-secondary,#595959);text-align:left;cursor:pointer}
.ge-ed-img__remote-load:hover{background:var(--ge-surface-hover,#f2f2f2);color:var(--ge-ink,#0a0a0a)}
.ge-ed-img__remote-load svg{flex-shrink:0}
.ge-ed-img__remote-alt{font-weight:500;color:var(--ge-text-strong,#262626);overflow-wrap:anywhere}
.ge-ed-img__remote-note{overflow-wrap:anywhere}
.ge-ed-img__remote-all{padding:2px 4px;border:0;border-radius:var(--ge-radius-4,4px);background:transparent;font:400 12.5px/1.4 var(--ge-font-sans,system-ui,sans-serif);color:var(--ge-text-secondary,#595959);text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.ge-ed-img__remote-all:hover{color:var(--ge-ink,#0a0a0a)}
.ge-ed-img.is-selected .ge-ed-img__remote-load{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-img.ge-ed-img--waiting .ge-ed-img__handle{display:none}
.ge-ed-math-inline{cursor:pointer;border-radius:3px;padding:0 1px}
.ge-ed-math-inline.is-selected{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:1px}
.ge-ed-math-inline.is-error{color:var(--ge-danger,#cf222e)}

/* ---- block handle (Edit.md §2.3 a) */
.ge-ed-handle{position:absolute;display:flex;gap:2px}
.ge-ed-handle button{height:26px;display:flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:6px;background:transparent;color:var(--ge-text-tertiary,#6b6b6b);cursor:pointer}
.ge-ed-handle__plus{width:24px}
.ge-ed-handle__grip{width:20px;cursor:grab !important}
.ge-ed-handle button:hover,.ge-ed-handle button:focus-visible{background:var(--ge-surface-track,#f0f0f0);color:var(--ge-text-strong,#262626)}

/* ---- formatting toolbar (Edit.md §2.3 e) */
.ge-ed-toolbar{position:absolute;display:flex;align-items:center;gap:2px;padding:4px;border-radius:10px;background:var(--ge-surface-toolbar,#0a0a0a);box-shadow:var(--ge-shadow-toolbar,0 10px 28px rgba(0,0,0,.2))}
.ge-ed-tb__btn{height:28px;min-width:28px;border:0;border-radius:6px;background:transparent;color:var(--ge-on-ink,#fff);cursor:pointer;font-family:inherit;font-size:13.5px;display:flex;align-items:center;justify-content:center;padding:0}
.ge-ed-tb__btn:hover{background:var(--ge-surface-on-ink-hover,#262626)}
.ge-ed-tb__btn[aria-pressed="true"],.ge-ed-tb__btn.is-on{background:var(--ge-surface-toolbar-pressed,#3a3a3a)}
.ge-ed-tb__btn:focus-visible{outline:2px solid var(--ge-on-ink,#fff);outline-offset:-2px}
.ge-ed-tb__type{gap:4px;padding:0 6px 0 10px;font-size:12.5px;font-weight:500}
.ge-ed-tb__b{font-weight:700}
.ge-ed-tb__i{font-family:Georgia,serif;font-size:14px;font-style:italic}
.ge-ed-tb__s{text-decoration:line-through}
.ge-ed-tb__sep{width:1px;height:16px;margin:0 2px;background:var(--ge-border-on-ink,#404040)}

/* ---- slash menu (Edit.md §2.3 f) */
.ge-ed-slash{position:absolute;box-sizing:border-box;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:12px;background:var(--ge-paper,#fff);box-shadow:var(--ge-shadow-slash,0 16px 48px rgba(0,0,0,.14),0 2px 6px rgba(0,0,0,.06));overflow:hidden}
.ge-ed-slash__cols{display:grid;column-gap:8px;padding:10px;max-height:min(298px,50vh);overflow:auto}
.ge-ed-slash__col{display:flex;flex-direction:column}
.ge-ed-slash__group{height:26px;display:flex;align-items:center;padding:0 8px;font-size:11.5px;font-weight:600;color:var(--ge-text-secondary,#595959)}
.ge-ed-slash__item{display:flex;align-items:center;gap:10px;height:34px;padding:0 8px;border-radius:7px;cursor:pointer}
.ge-ed-slash__item.is-active{background:var(--ge-surface-active,#efefef)}
.ge-ed-slash__tile{width:24px;height:24px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;border:1px solid var(--ge-border,#e3e3e3);border-radius:6px;color:var(--ge-text-strong,#262626);flex-shrink:0}
.ge-ed-slash__item.is-active .ge-ed-slash__tile{border-color:var(--ge-border-strong,#d6d6d6);background:var(--ge-paper,#fff);color:var(--ge-ink,#0a0a0a)}
.ge-ed-slash__glyph{font-size:11px;font-weight:700}
.ge-ed-slash__glyph.is-mono{font-family:var(--ge-font-mono);font-weight:600}
.ge-ed-slash__label{flex:1;font-size:13.5px;color:var(--ge-ink,#0a0a0a);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ge-ed-slash__hint{font-family:var(--ge-font-mono);font-size:11px;color:var(--ge-text-tertiary,#6b6b6b);white-space:nowrap}
.ge-ed-slash__empty{padding:14px 18px;font-size:13px;color:var(--ge-text-secondary,#595959)}
.ge-ed-slash__foot{display:flex;align-items:center;gap:16px;height:36px;padding:0 18px;border-top:1px solid var(--ge-border-subtle,#e8e8e8);background:var(--ge-surface-panel,#fafafa);font-size:12px;color:var(--ge-text-secondary,#595959)}
.ge-ed-slash__foot > span{display:flex;align-items:center;gap:6px}
.ge-ed-slash__filter{flex:1;justify-content:flex-end}
.ge-ed-kbd{height:18px;display:inline-flex;align-items:center;padding:0 5px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:4px;background:var(--ge-paper,#fff);font-family:var(--ge-font-mono);font-size:10.5px;color:var(--ge-text-strong,#262626)}

/* ---- popovers: menus and pickers */
.ge-ed-pop{position:absolute;box-sizing:border-box;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:12px;background:var(--ge-paper,#fff);box-shadow:var(--ge-shadow-menu,0 16px 48px rgba(0,0,0,.16));font-size:13px;color:var(--ge-ink,#0a0a0a)}
.ge-ed-menu{min-width:220px;padding:6px;display:flex;flex-direction:column}
.ge-ed-menu__item{display:flex;align-items:center;gap:10px;height:34px;padding:0 10px;border:0;border-radius:7px;background:transparent;font-family:inherit;font-size:13px;color:var(--ge-ink,#0a0a0a);text-align:left;cursor:pointer}
.ge-ed-menu__item:hover,.ge-ed-menu__item:focus{background:var(--ge-surface-active,#efefef);outline:none}
.ge-ed-menu__item[aria-checked="true"]{font-weight:600}
.ge-ed-menu__item.is-danger{color:var(--ge-danger,#cf222e)}
.ge-ed-menu__label{flex:1}
.ge-ed-menu__hint{font-family:var(--ge-font-mono);font-size:11px;color:var(--ge-text-tertiary,#6b6b6b)}
.ge-ed-menu__sep{height:1px;margin:4px 6px;background:var(--ge-border-subtle,#e8e8e8)}
.ge-ed-picker{padding:8px;display:flex;flex-direction:column;gap:6px}
.ge-ed-picker__input{height:32px;box-sizing:border-box;padding:0 10px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:8px;background:var(--ge-paper,#fff);font-family:inherit;font-size:13px;color:var(--ge-ink,#0a0a0a);outline:none}
.ge-ed-picker__input:focus{border-color:var(--ge-ink,#0a0a0a)}
textarea.ge-ed-picker__input{height:auto;padding:8px 10px;font-family:var(--ge-font-mono);resize:vertical}
.ge-ed-picker__label{font-size:11.5px;font-weight:600;color:var(--ge-text-secondary,#595959)}
.ge-ed-altpop__remote{display:flex;flex-direction:column;gap:6px;margin-top:4px;padding-top:8px;border-top:1px solid var(--ge-border,#e8e8e8)}
.ge-ed-altpop__download{display:inline-flex;align-items:center;justify-content:center;gap:6px}
.ge-ed-altpop__download[aria-busy="true"]{cursor:progress;color:var(--ge-text-secondary,#595959)}
.ge-ed-altpop__error{font-size:12px;color:var(--ge-danger,#cf222e)}
.ge-ed-altpop__error:empty{display:none}
.ge-ed-picker__list{max-height:260px;overflow:auto;display:flex;flex-direction:column}
.ge-ed-picker__list:empty{display:none}
.ge-ed-picker__opt{display:flex;align-items:center;gap:10px;min-height:32px;padding:0 8px;border-radius:7px;cursor:pointer;font-size:13px}
.ge-ed-picker__opt > span:first-child{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ge-ed-picker__opt.is-active,.ge-ed-picker__opt:hover{background:var(--ge-surface-active,#efefef)}
.ge-ed-picker__opt.is-current{font-weight:600}
.ge-ed-picker__meta{font-family:var(--ge-font-mono);font-size:11px;color:var(--ge-text-tertiary,#6b6b6b);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:50%}
.ge-ed-mathpop__preview{min-height:28px;padding:6px;text-align:center;overflow-x:auto}

/* ---- table toolbar */
.ge-ed-tabletools{position:absolute;display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:9px;background:var(--ge-paper,#fff);box-shadow:var(--ge-shadow-tooltip,0 8px 24px rgba(0,0,0,.18))}
.ge-ed-tt__btn{height:26px;min-width:26px;padding:0 5px;gap:2px;border:0;border-radius:6px;background:transparent;color:var(--ge-text-strong,#262626);font-size:11px;font-family:inherit;display:flex;align-items:center;justify-content:center;cursor:pointer}
.ge-ed-tt__btn:hover,.ge-ed-tt__btn:focus-visible{background:var(--ge-surface-hover,#f2f2f2)}
.ge-ed-tt__btn:focus-visible{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:-2px}
.ge-ed-tt__sep{width:1px;height:16px;margin:0 2px;background:var(--ge-border-subtle,#e8e8e8)}

/* ---- find bar */
.ge-ed-find{position:absolute;top:8px;right:16px;display:flex;flex-direction:column;gap:6px;padding:6px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:10px;background:var(--ge-paper,#fff);box-shadow:var(--ge-shadow-tooltip,0 8px 24px rgba(0,0,0,.18))}
.ge-ed-find__row{display:flex;align-items:center;gap:4px}
.ge-ed-find__input{width:220px;height:28px;box-sizing:border-box;padding:0 8px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:7px;font-family:inherit;font-size:13px;background:var(--ge-paper,#fff);color:var(--ge-ink,#0a0a0a);outline:none}
.ge-ed-find__input:focus{border-color:var(--ge-ink,#0a0a0a)}
.ge-ed-find__count{min-width:64px;font-size:12px;color:var(--ge-text-secondary,#595959);text-align:center;font-variant-numeric:tabular-nums}
.ge-ed-find__btn{height:28px;min-width:28px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--ge-text-strong,#262626);font-family:inherit;font-size:12px;display:flex;align-items:center;justify-content:center;cursor:pointer}
.ge-ed-find__btn:hover{background:var(--ge-surface-hover,#f2f2f2)}
.ge-ed-find__btn[aria-pressed="true"]{background:var(--ge-surface-selected,#ebebeb);color:var(--ge-ink,#0a0a0a);font-weight:600}

/* ---- problems (FR-CHECK-07, board Problems): underlines in WYSIWYG and Source, block marks, the card */
.ge-ed-problem{--ge-ed-problem-color:var(--ge-danger,#cf222e);text-decoration:underline wavy var(--ge-ed-problem-color);text-decoration-thickness:1.5px;text-underline-offset:4px;text-decoration-skip-ink:none}
.ge-ed-problem--warning{--ge-ed-problem-color:var(--ge-warning,#9a6700)}
.ge-ed-problem--info{--ge-ed-problem-color:var(--ge-text-tertiary,#6b6b6b);text-decoration-style:dotted}
.ge-ed-prose a:has(> .ge-ed-problem){text-decoration:none}
.ge-ed-problem img,.ge-ed-problem .ge-ed-img__remote-load,.ge-ed-problem .ge-ed-math-inline{outline:2px dashed var(--ge-ed-problem-color);outline-offset:2px}
.ge-ed-problem--info img,.ge-ed-problem--info .ge-ed-img__remote-load,.ge-ed-problem--info .ge-ed-math-inline{outline-style:dotted}
.ge-ed-problem-active{border-radius:2px;background:var(--ge-danger-bg,#ffebe9)}
.ge-ed-problem-active--warning{background:var(--ge-warning-bg,#fff8c5)}
.ge-ed-problem-active--info{background:var(--ge-surface-selected,#ebebeb)}
.ge-ed-problem-block{--ge-ed-problem-color:var(--ge-danger,#cf222e);outline:1.5px dashed var(--ge-ed-problem-color);outline-offset:3px}
.ge-ed-problem-block--warning{--ge-ed-problem-color:var(--ge-warning,#9a6700)}
.ge-ed-problem-block--info{--ge-ed-problem-color:var(--ge-text-tertiary,#6b6b6b);outline-style:dotted}
.ge-ed-problem-block.ge-ed-problem-block-active{outline-style:solid;outline-width:2px}
.ge-ed-problem-block.ProseMirror-selectednode{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-problemcard{width:372px;padding:12px 14px;font-size:13px;line-height:1.45;color:var(--ge-ink,#0a0a0a);text-align:left;box-shadow:var(--ge-shadow-slash,0 16px 48px rgba(0,0,0,.14),0 2px 6px rgba(0,0,0,.06))}
.ge-ed-problemcard:focus{outline:none}
.ge-ed-problemcard:focus-visible{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-pc__head{display:flex;align-items:center;gap:6px;min-height:24px;font-size:12px;color:var(--ge-text-secondary,#595959)}
.ge-ed-pc__sev{flex-shrink:0;display:inline-flex;align-items:center;gap:6px;font-weight:600;color:var(--ge-danger,#cf222e)}
.ge-ed-pc__sev--warning{color:var(--ge-warning,#9a6700)}
.ge-ed-pc__sev--info{color:var(--ge-text-secondary,#595959)}
.ge-ed-pc__mono{font-family:var(--ge-font-mono,ui-monospace,monospace);font-size:11.5px}
.ge-ed-pc__rule{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ge-ed-pc__navs{flex-shrink:0;display:flex;align-items:center;gap:0}
.ge-ed-pc__pos{margin-right:4px;white-space:nowrap;font-variant-numeric:tabular-nums}
.ge-ed-pc__spacer{flex:1}
.ge-ed-pc__nav{flex-shrink:0;width:24px;height:24px;display:flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:6px;background:transparent;color:var(--ge-text-strong,#262626);cursor:pointer}
.ge-ed-pc__nav:hover{background:var(--ge-surface-hover,#f2f2f2)}
.ge-ed-pc__nav:disabled{color:var(--ge-text-disabled,#a6a6a6);cursor:default;background:transparent}
.ge-ed-pc__msg{margin-top:6px;font-size:13.5px;overflow-wrap:anywhere}
.ge-ed-pc__fixes{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.ge-ed-pc__fix{max-width:100%;height:28px;box-sizing:border-box;padding:0 10px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:7px;background:var(--ge-paper,#fff);font-family:inherit;font-size:12.5px;font-weight:500;color:var(--ge-ink,#0a0a0a);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ge-ed-pc__fix:hover{background:var(--ge-surface-hover,#f2f2f2)}
.ge-ed-pc__fix.is-primary{border-color:var(--ge-ink,#0a0a0a);background:var(--ge-ink,#0a0a0a);color:var(--ge-on-ink,#fff)}
.ge-ed-pc__fix.is-primary:hover{background:var(--ge-ink-hover,#262626)}
.ge-ed-pc__fix:disabled,.ge-ed-pc__fix.is-primary:disabled{border-color:var(--ge-border,#e3e3e3);background:var(--ge-surface-panel,#fafafa);color:var(--ge-text-disabled,#a6a6a6);cursor:default}
.ge-ed-pc__actions{display:flex;flex-wrap:wrap;gap:2px;margin-top:10px;padding-top:8px;border-top:1px solid var(--ge-border-subtle,#e8e8e8)}
.ge-ed-pc__action{height:26px;padding:0 8px;border:0;border-radius:6px;background:transparent;font-family:inherit;font-size:12px;color:var(--ge-text-secondary,#595959);cursor:pointer}
.ge-ed-pc__action:hover{background:var(--ge-surface-hover,#f2f2f2);color:var(--ge-ink,#0a0a0a)}

/* focus rings (proposed in Edit.md §4.4) */
.ge-editor button:focus-visible,.ge-editor select:focus-visible{outline:2px solid var(--ge-ink,#0a0a0a);outline-offset:2px}
.ge-ed-toolbar button:focus-visible{outline-color:var(--ge-on-ink,#fff);outline-offset:-2px}

/* the app's selection actions (Agent, FR-AI-32; AiAskSelection board) */
.ge-ed-tb__extra{display:contents}
.ge-ed-tb__extra[hidden]{display:none}
.ge-ed-toolbar[data-kind="actions"] .ge-ed-tb__extra > .ge-ed-tb__sep{display:none}
.ge-ed-tb__btn.ge-ed-tb__action{gap:6px;padding:0 9px 0 8px;font-size:13px;font-weight:500}

/* AI change marks (FR-AI-27; AiChat, AiSourceMarks boards): a 3px purple bar left of each changed block; the 14px
   wide ::before is the hover target (its events go to the block), the bar is drawn in its middle. */
.ge-ed-changed{position:relative}
.ge-ed-changed::before{content:"";position:absolute;left:-26px;top:3px;bottom:3px;width:14px;border-radius:2px;cursor:default;background-repeat:no-repeat;background-position:6px 0;background-size:3px 100%}
.ge-ed-changed.is-ai::before{background-image:linear-gradient(var(--ge-ai,#8250df),var(--ge-ai,#8250df))}
.ge-ed-changed.is-external::before{background-image:repeating-linear-gradient(to bottom,var(--ge-external-change,#9a6700) 0 5px,transparent 5px 8px)}
li > .ge-ed-changed::before,.ge-ed-changed li::before{left:-46px}
.ge-ed-change-card{position:absolute;z-index:30;display:flex;flex-direction:column;gap:4px;width:300px;box-sizing:border-box;padding:10px 12px;border:1px solid var(--ge-border-strong,#d6d6d6);border-radius:10px;background:var(--ge-paper,#fff);box-shadow:0 12px 36px rgba(0,0,0,.14),0 2px 6px rgba(0,0,0,.06);font-size:12.5px;line-height:1.45;color:var(--ge-text-secondary,#595959);pointer-events:none}
.ge-ed-change-card[hidden]{display:none}
.ge-ed-change-card__title{display:flex;align-items:center;gap:7px;font-weight:500;color:var(--ge-ink,#0a0a0a)}
.ge-ed-change-card__dot{width:7px;height:7px;border-radius:4px;background:var(--ge-ai,#8250df)}
.ge-ed-change-card__dot.is-external{border-radius:1px;background:var(--ge-external-change,#9a6700)}
.ge-ed-change-gutter .cm-gutterElement{position:relative;width:7px;padding:0}
.ge-ed-change-bar{position:absolute;left:0;top:0;bottom:0;width:3px}
.ge-ed-change-bar.is-ai{background:var(--ge-ai,#8250df)}
.ge-ed-change-bar.is-external{background:repeating-linear-gradient(to bottom,var(--ge-external-change,#9a6700) 0 5px,transparent 5px 8px)}
.ge-ed-change-bar.is-first{top:3px;border-top-left-radius:2px;border-top-right-radius:2px}
.ge-ed-change-bar.is-last{bottom:3px;border-bottom-left-radius:2px;border-bottom-right-radius:2px}
`;

const STYLE_ID = 'ge-editor-styles';

/** Injects the stylesheet once per document. */
export function ensureStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = EDITOR_CSS;
  doc.head.append(style);
}
