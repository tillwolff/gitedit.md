import { HighlightStyle, LanguageDescription, syntaxHighlighting, syntaxTree, type LanguageSupport } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state';
import { Tag, styleTags, tags as t } from '@lezer/highlight';

/** Text inside fenced and indented code: plain in Source mode (Source.md §2.4: code inside fences uses `p`). */
const codeBlockText = Tag.define();

/** `lang-markdown` tags all code text `monospace`; fenced and indented code blocks get their own tag instead. */
export const fencedCodeStyle = { props: [styleTags({ 'FencedCode/CodeText CodeBlock/CodeText': codeBlockText })] };

/**
 * CodeMirror pieces shared by Source mode and the nested code editors. Source mode is black and white only (weight,
 * grey levels, underline and a tinted background for inline code; Source.md §2.4); code blocks use the syntax colours.
 */

/** Source mode token styles (Source.md §2.4 table `K`). Code inside fences stays plain (`p`). */
export const sourceHighlight = HighlightStyle.define([
  { tag: t.processingInstruction, color: 'var(--ge-text-gutter, #767676)' },
  { tag: t.contentSeparator, color: 'var(--ge-text-gutter, #767676)' },
  { tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], color: 'var(--ge-ink, #0a0a0a)', fontWeight: '700' },
  { tag: t.strong, color: 'var(--ge-ink, #0a0a0a)', fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.monospace, color: 'var(--ge-ink, #0a0a0a)', backgroundColor: 'var(--ge-surface-code-token, #ededed)', borderRadius: '3px' },
  { tag: t.link, color: 'var(--ge-ink, #0a0a0a)', textDecoration: 'underline', textUnderlineOffset: '3px' },
  { tag: t.url, color: 'var(--ge-text-tertiary, #6b6b6b)' },
  { tag: t.labelName, color: 'var(--ge-text-tertiary, #6b6b6b)' },
  { tag: t.meta, color: 'var(--ge-text-tertiary, #6b6b6b)' },
  { tag: t.comment, color: 'var(--ge-text-tertiary, #6b6b6b)' },
]);

/** Markdown syntax nodes whose text is code: inline code spans and fenced or indented code blocks. */
const CODE_NODES = new Set(['InlineCode', 'FencedCode', 'CodeBlock']);
const noSpellcheck = Decoration.mark({ attributes: { spellcheck: 'false' } });

function codeRanges(state: EditorState, ranges: readonly { from: number; to: number }[]): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  let last = -1;
  for (const { from, to } of ranges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (n) => {
        if (!CODE_NODES.has(n.name)) return;
        // A block spanning two visible ranges is added once; the builder needs ranges in order.
        if (n.from >= last && n.to > n.from) b.add(n.from, n.to, noSpellcheck);
        last = Math.max(last, n.to);
        return false;
      },
    });
  }
  return b.finish();
}

/**
 * Source mode: the browser's own spellchecker (the `spellcheck` attribute, on until our checks have run; FR-CHECK-07)
 * leaves inline code and code blocks alone, as our checks do (FR-CHECK-12). Marks the visible code with
 * `spellcheck="false"`.
 */
export const codeSpellcheckOff: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = codeRanges(view.state, view.visibleRanges);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = codeRanges(u.state, u.view.visibleRanges);
    }
  },
  { decorations: (v) => v.decorations },
);

/**
 * Code block highlighting while editing (FR-EDIT-09): the `--ge-syntax-*` colours of `@gitedit/ui/tokens.css`, the
 * same GitHub palette Read mode's Shiki theme uses, so a code block looks the same in both. Source mode stays black
 * and white (`sourceHighlight`).
 */
const syn = (name: string, fallback: string): string => `var(--ge-syntax-${name}, ${fallback})`;
export const codeHighlight = HighlightStyle.define([
  {
    tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword, t.operator, t.modifier, t.self],
    color: syn('keyword', '#cf222e'),
  },
  { tag: [t.string, t.special(t.string), t.character, t.attributeValue], color: syn('string', '#0a3069') },
  { tag: [t.regexp, t.escape], color: syn('regexp', '#116329') },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: syn('comment', '#59636e') },
  {
    tag: [t.number, t.bool, t.null, t.atom, t.constant(t.variableName), t.standard(t.variableName), t.propertyName, t.attributeName, t.unit, t.url],
    color: syn('constant', '#0550ae'),
  },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.typeName, t.className, t.namespace, t.macroName], color: syn('entity', '#6639ba') },
  { tag: [t.definition(t.variableName), t.special(t.variableName), t.labelName], color: syn('variable', '#953800') },
  { tag: [t.tagName, t.quote], color: syn('tag', '#0550ae') },
  { tag: [t.heading], color: syn('heading', '#0550ae'), fontWeight: '700' },
  { tag: [t.list], color: syn('list', '#3b2300') },
  { tag: [t.strong], fontWeight: '700' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.inserted], color: syn('inserted', '#116329') },
  { tag: [t.deleted, t.invalid], color: syn('deleted', '#82071e') },
  { tag: [t.changed], color: syn('changed', '#953800') },
  { tag: [t.meta, t.processingInstruction], color: syn('comment', '#59636e') },
]);

export const codeHighlighting: Extension = syntaxHighlighting(codeHighlight);

/** Base theme of the nested editors (fonts and caret; colours come from the tokens). Code is page text: it follows `--ge-ed-text-scale`. */
export const nestedTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--ge-ink, #0a0a0a)', fontSize: 'calc(13px * var(--ge-ed-text-scale, 1))' },
  '&.cm-focused': { outline: 'none' },
  '.cm-content': { fontFamily: 'var(--ge-font-mono)', lineHeight: '1.7', padding: '12px 0', caretColor: 'var(--ge-ink, #0a0a0a)' },
  '.cm-line': { padding: '0 14px' },
  '.cm-scroller': { fontFamily: 'var(--ge-font-mono)', overflowX: 'auto' },
  '.cm-cursor': { borderLeftColor: 'var(--ge-ink, #0a0a0a)', borderLeftWidth: '1.5px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--ge-surface-selection, #d9d9d9) !important' },
});

/**
 * Picker ids that are an alias, not the name (FR-EDIT-09, FR-MD-06): Read mode's highlighter reads `cql` as Cypher (so
 * CQL is written `cassandra`, which it shows plain), and GitHub knows JSON-LD as `jsonld`, not `json-ld`.
 */
const ID_OVERRIDES: Readonly<Record<string, string>> = { CQL: 'cassandra', 'JSON-LD': 'jsonld' };

/**
 * The info-string id the picker writes for a language: its name in lower case (`javascript`, `html`, `c++`), which
 * GitHub and Read mode's highlighter know too; a language's first alias can be a rare one they do not (`ecmascript`,
 * `xhtml`, `rscript`) or another language's (`json5`). An info string's language is its first word, so a name of
 * several words is its first one-word alias (`lisp` for Common Lisp), else it is written with hyphens and without the
 * parenthesis (`ms-sql`, `closure-stylesheets`; GitHub's own spelling of such names), which `findLanguage` maps back
 * (FR-EDIT-09). `ID_OVERRIDES` keeps an alias where the name is worse.
 */
function languageId(l: LanguageDescription): string {
  const override = ID_OVERRIDES[l.name];
  if (override) return override;
  const word = /^[^\s()]+$/;
  const name = l.name.toLowerCase();
  return (word.test(name) ? name : (l.alias.find((a) => word.test(a)) ?? name))
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * Languages for the code block picker (lazy grammars from `@codemirror/language-data`); `aliases`: its other names,
 * `extensions`: its file extensions (`text` is one of LaTeX's, so they rank after the names; FR-EDIT-09).
 */
export function languageList(): { id: string; label: string; aliases: readonly string[]; extensions: readonly string[] }[] {
  const out = languages.map((l) => ({
    id: languageId(l),
    label: l.name,
    aliases: [...new Set([l.name.toLowerCase(), ...l.alias])],
    extensions: l.extensions,
  }));
  out.push({ id: 'mermaid', label: 'Mermaid', aliases: ['mermaid'], extensions: [] });
  out.push({ id: 'text', label: 'Plain text', aliases: ['text', 'plain', 'txt'], extensions: [] });
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

/** A picker language as `matchLanguages` searches it (`EditorHost.codeLanguages`). */
type PickerLanguage = { readonly id: string; readonly label: string; readonly aliases?: readonly string[]; readonly extensions?: readonly string[] };

/**
 * The languages of the code block picker that match `query` (lower case), best first, so that Enter on a short name
 * picks that language (FR-EDIT-09): a label, id or alias equal to it (`ts`, `sh`, `text`), then a file extension
 * equal to it (`py`; `text` is also one of LaTeX's), then a name or extension starting with it, then one containing
 * it; in the list's order within each.
 */
export function matchLanguages<T extends PickerLanguage>(all: readonly T[], query: string): T[] {
  if (!query) return [...all];
  const ranked: { l: T; rank: number }[] = [];
  for (const l of all) {
    const names = [l.label.toLowerCase(), l.id, ...(l.aliases ?? [])];
    const exts = l.extensions ?? [];
    const words = [...names, ...exts];
    const rank = names.includes(query)
      ? 0
      : exts.includes(query)
        ? 1
        : words.some((n) => n.startsWith(query))
          ? 2
          : words.some((n) => n.includes(query))
            ? 3
            : -1;
    if (rank >= 0) ranked.push({ l, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map((r) => r.l);
}

/**
 * The index in `all` of the picker language of an info-string language, -1 if none (FR-EDIT-09): the one with that
 * id, else with that label or alias (a block written ```bash is Shell's, which the picker writes `shell`), else with
 * that file extension (```py).
 */
export function languageIndex(all: readonly PickerLanguage[], lang: string): number {
  const key = lang.trim().toLowerCase();
  if (!key) return -1;
  const byId = all.findIndex((l) => l.id === key);
  if (byId >= 0) return byId;
  const byName = all.findIndex((l) => l.label.toLowerCase() === key || (l.aliases ?? []).includes(key));
  return byName >= 0 ? byName : all.findIndex((l) => (l.extensions ?? []).includes(key));
}

let byId: Map<string, LanguageDescription> | undefined;

/** The language of an info-string language (`bash`, `ts`, `ms-sql`, ...): a name or alias, a picker id, then fuzzy. */
export function findLanguage(name: string): LanguageDescription | null {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  byId ??= new Map(languages.map((l) => [languageId(l), l]));
  return LanguageDescription.matchLanguageName(languages, key, false) ?? byId.get(key) ?? LanguageDescription.matchLanguageName(languages, key, true);
}

const loaded = new Map<string, Promise<LanguageSupport | null>>();

/** Loads the CodeMirror language for an info-string language (`bash`, `ts`, ...), or `null`. */
export function loadLanguage(name: string): Promise<LanguageSupport | null> {
  const key = name.trim().toLowerCase();
  if (!key) return Promise.resolve(null);
  let p = loaded.get(key);
  if (!p) {
    const desc = findLanguage(key);
    p = desc ? desc.load().catch(() => null) : Promise.resolve(null);
    loaded.set(key, p);
  }
  return p;
}

export { languages };
