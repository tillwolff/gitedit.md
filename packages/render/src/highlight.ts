import { createHighlighterCore, type HighlighterCore, type ThemeRegistration } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import { bundledLanguagesInfo } from 'shiki/langs';
import githubLight from 'shiki/themes/github-light.mjs';
import githubDark from 'shiki/themes/github-dark.mjs';
import type { CodeHighlighter } from './types';

/**
 * Shiki 4 (FR-MD-06): the JavaScript regex engine (no WASM, no `unsafe-eval` in the CSP),
 * the fine-grained core with **grammars loaded on demand** (each `@shikijs/langs/<id>` is its own chunk in the worker
 * bundle), both themes at once through CSS: every token gets `color: light-dark(<light>, <dark>)` plus
 * `--shiki-light` / `--shiki-dark` variables, so the HTML does not depend on the theme and survives a theme switch
 * without re-rendering.
 *
 * Palettes:
 * - `color` (default): GitHub's colours as the `--ge-syntax-*` tokens of `@gitedit/ui/tokens.css`, which the code
 *   blocks of the editor use too. One theme whose colours are `var(--ge-syntax-…)`: the tokens are `light-dark()`
 *   pairs, so the HTML is theme-independent as well (it needs the tokens on the page).
 * - `mono`: the Main board's monochrome highlighting: commands and
 *   keywords in weight 600-700, strings `#595959`, comments `#6B6B6B` italic, everything else ink; `diff` blocks keep
 *   the diff colours (colour is allowed for diffs). Light/dark pairs follow the neutral ramp of the tokens.
 * - `github`: Shiki's `github-light` / `github-dark` as literal colours (no tokens needed, e.g. export).
 */
export type CodePalette = 'color' | 'mono' | 'github';

export interface ShikiHighlighterOptions {
  /** Default `color` (the `--ge-syntax-*` tokens); `mono` is black and white; `github` gives Shiki's GitHub themes. */
  readonly palette?: CodePalette;
  /** Legacy single-theme mode: only this theme, as inline colours. Overrides `palette`. */
  readonly theme?: 'github-light' | 'github-dark';
  /** Longer code is not highlighted (plain `<pre>`). Default 200,000 characters. */
  readonly maxLength?: number;
}

export interface ShikiHighlighter extends CodeHighlighter {
  /** The Shiki language id for an info-string language (`sh` → `shellscript`), `null` when unknown or plain text. */
  resolveLanguage(lang: string | null): string | null;
  /**
   * Loads grammars ahead of rendering (unknown ids are ignored). Never rejects: a grammar that does not load (offline
   * before its chunk was cached) is skipped with a warning, `highlight` then rejects for it (callers show plain code),
   * and its next use tries to load it again (some browsers fetch a module that failed only after a reload).
   */
  load(langs: readonly string[]): Promise<void>;
  /** Grammars loaded so far (lazy loading is observable in tests and diagnostics). */
  loadedLanguages(): readonly string[];
}

function monoTheme(dark: boolean): ThemeRegistration {
  const ink = dark ? '#FAFAFA' : '#0A0A0A';
  const muted = dark ? '#A3A3A3' : '#595959';
  const comment = dark ? '#8F8F8F' : '#6B6B6B';
  const bg = dark ? '#141414' : '#FAFAFA';
  return {
    name: dark ? 'gitedit-mono-dark' : 'gitedit-mono-light',
    type: dark ? 'dark' : 'light',
    fg: ink,
    bg,
    settings: [
      { settings: { foreground: ink, background: bg } },
      { scope: ['comment', 'punctuation.definition.comment', 'string.comment'], settings: { foreground: comment, fontStyle: 'italic' } },
      { scope: ['string', 'string.quoted', 'string.template', 'string.regexp', 'markup.inline.raw'], settings: { foreground: muted } },
      { scope: ['string.unquoted', 'string.unquoted.argument', 'constant.other.option'], settings: { foreground: ink } },
      {
        scope: [
          'keyword',
          'storage',
          'storage.type',
          'storage.modifier',
          'entity.name.function',
          'entity.name.command',
          'support.function.builtin',
          'markup.heading',
          'markup.bold',
        ],
        settings: { fontStyle: 'bold' },
      },
      { scope: ['keyword.operator', 'punctuation'], settings: { fontStyle: '' } },
      { scope: ['markup.inserted', 'meta.diff.header.to-file'], settings: { foreground: dark ? '#56D364' : '#116329' } },
      { scope: ['markup.deleted', 'meta.diff.header.from-file'], settings: { foreground: dark ? '#FF7B72' : '#A40E26' } },
      { scope: ['markup.italic'], settings: { fontStyle: 'italic' } },
    ],
  };
}

const syn = (name: string): string => `var(--ge-syntax-${name})`;

/**
 * The `color` palette: the scopes of Shiki's `github-light` theme mapped to the `--ge-syntax-*` tokens (GitHub's
 * "prettylights" colours). Shiki keeps `var()` colours as they are in single-theme output.
 */
function colorTheme(): ThemeRegistration {
  const ink = 'var(--ge-ink)';
  return {
    name: 'gitedit-color',
    type: 'light',
    fg: ink,
    bg: 'var(--ge-surface-panel)',
    settings: [
      { settings: { foreground: ink, background: 'var(--ge-surface-panel)' } },
      { scope: ['comment', 'punctuation.definition.comment', 'string.comment'], settings: { foreground: syn('comment') } },
      {
        scope: ['constant', 'entity.name.constant', 'variable.other.constant', 'variable.other.enummember', 'variable.language', 'entity'],
        settings: { foreground: syn('constant') },
      },
      { scope: ['entity.name', 'meta.export.default', 'meta.definition.variable'], settings: { foreground: syn('variable') } },
      {
        scope: ['entity.name.function', 'entity.name.command', 'entity.name.type', 'entity.name.class', 'entity.other.inherited-class', 'support.class'],
        settings: { foreground: syn('entity') },
      },
      {
        scope: ['variable.parameter.function', 'meta.jsx.children', 'meta.block', 'meta.tag.attributes', 'meta.object.member', 'meta.embedded.expression'],
        settings: { foreground: ink },
      },
      { scope: ['entity.name.tag', 'support.class.component'], settings: { foreground: syn('tag') } },
      { scope: ['keyword', 'storage', 'storage.type'], settings: { foreground: syn('keyword') } },
      { scope: ['storage.modifier.package', 'storage.modifier.import', 'storage.type.java'], settings: { foreground: ink } },
      { scope: ['string', 'punctuation.definition.string', 'string punctuation.section.embedded source'], settings: { foreground: syn('string') } },
      {
        scope: ['support', 'meta.property-name', 'support.constant', 'support.variable', 'meta.module-reference', 'string variable'],
        settings: { foreground: syn('constant') },
      },
      { scope: 'variable', settings: { foreground: syn('variable') } },
      { scope: 'variable.other', settings: { foreground: ink } },
      {
        scope: ['invalid.broken', 'invalid.deprecated', 'invalid.illegal', 'invalid.unimplemented', 'message.error'],
        settings: { foreground: syn('deleted'), fontStyle: 'italic' },
      },
      { scope: ['source.regexp', 'string.regexp'], settings: { foreground: syn('string') } },
      { scope: 'string.regexp constant.character.escape', settings: { foreground: syn('regexp'), fontStyle: 'bold' } },
      { scope: 'punctuation.definition.list.begin.markdown', settings: { foreground: syn('list') } },
      { scope: ['markup.heading', 'markup.heading entity.name'], settings: { foreground: syn('heading'), fontStyle: 'bold' } },
      { scope: 'markup.quote', settings: { foreground: syn('regexp') } },
      { scope: 'markup.italic', settings: { foreground: ink, fontStyle: 'italic' } },
      { scope: 'markup.bold', settings: { foreground: ink, fontStyle: 'bold' } },
      { scope: 'markup.underline', settings: { fontStyle: 'underline' } },
      { scope: 'markup.strikethrough', settings: { fontStyle: 'strikethrough' } },
      { scope: 'markup.inline.raw', settings: { foreground: syn('constant') } },
      { scope: ['markup.deleted', 'meta.diff.header.from-file', 'punctuation.definition.deleted'], settings: { foreground: syn('deleted') } },
      { scope: ['markup.inserted', 'meta.diff.header.to-file', 'punctuation.definition.inserted'], settings: { foreground: syn('inserted') } },
      { scope: ['markup.changed', 'punctuation.definition.changed'], settings: { foreground: syn('changed') } },
      { scope: 'meta.diff.range', settings: { foreground: syn('diff-range'), fontStyle: 'bold' } },
      { scope: ['meta.diff.header', 'meta.output'], settings: { foreground: syn('constant') } },
      { scope: ['constant.other.reference.link', 'string.other.link'], settings: { foreground: syn('string'), fontStyle: 'underline' } },
    ],
  };
}

const PLAIN = new Set(['text', 'txt', 'plain', 'plaintext', 'none', 'nohighlight']);

interface LangInfo {
  readonly id: string;
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly import: () => Promise<unknown>;
}

const LANGS = bundledLanguagesInfo as unknown as readonly LangInfo[];
let aliasMap: Map<string, LangInfo> | undefined;
function langByName(name: string): LangInfo | undefined {
  if (!aliasMap) {
    aliasMap = new Map();
    for (const l of LANGS) {
      aliasMap.set(l.id, l);
      for (const a of l.aliases ?? []) if (!aliasMap.has(a)) aliasMap.set(a, l);
    }
  }
  return aliasMap.get(name);
}

/** Escapes `&`, `<`, `>` and `"` for HTML text and double-quoted attribute values. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}

/** Plain (not highlighted) code markup with the same structure as Shiki's. */
export function plainCodeHtml(code: string): string {
  return `<pre class="shiki ge-code__plain" tabindex="0"><code>${escapeHtml(code)}</code></pre>`;
}

export function createShikiHighlighter(o: ShikiHighlighterOptions = {}): ShikiHighlighter {
  const maxLength = o.maxLength ?? 200_000;
  const palette = o.palette ?? 'color';
  // One theme: inline colours (`theme`, or `color`, whose colours are tokens). Two: `light-dark()` + CSS variables.
  const themes: ThemeRegistration[] = o.theme
    ? [(o.theme === 'github-dark' ? githubDark : githubLight) as ThemeRegistration]
    : palette === 'github'
      ? [githubLight as ThemeRegistration, githubDark as ThemeRegistration]
      : palette === 'mono'
        ? [monoTheme(false), monoTheme(true)]
        : [colorTheme()];
  let core: Promise<HighlighterCore> | undefined;
  const loading = new Map<string, Promise<void>>();

  // A core that failed to start is started again on the next use.
  const getCore = () =>
    (core ??= createHighlighterCore({ themes, langs: [], engine: createJavaScriptRegexEngine() }).catch((err: unknown) => {
      core = undefined;
      throw err;
    }));
  const warned = new Set<string>();

  const resolveLanguage = (lang: string | null): string | null => {
    if (!lang) return null;
    const name = lang.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (name === '' || PLAIN.has(name)) return null;
    return langByName(name)?.id ?? null;
  };

  const ensure = async (id: string): Promise<void> => {
    let p = loading.get(id);
    if (!p) {
      const info = langByName(id);
      if (!info) return;
      p = getCore().then((hl) => hl.loadLanguage(info.import as never));
      loading.set(id, p);
      p.catch(() => loading.delete(id));
    }
    await p;
  };

  return {
    resolveLanguage,
    async load(langs) {
      // A grammar that does not load fails no render (its code is shown plain); said once, as a broken deploy looks the same.
      const skip = (id: string) => (err: unknown) => {
        if (warned.has(id)) return;
        warned.add(id);
        console.warn(`[gitedit] render: the ${id} grammar did not load; its code is shown plain`, err);
      };
      await Promise.all(langs.map((l) => resolveLanguage(l)).map((id) => (id ? ensure(id).catch(skip(id)) : undefined)));
    },
    async highlight(code, lang) {
      const id = resolveLanguage(lang);
      if (!id || code.length > maxLength) return plainCodeHtml(code);
      await ensure(id);
      const hl = await getCore();
      if (themes.length === 1) return hl.codeToHtml(code, { lang: id, theme: themes[0]!.name! });
      return hl.codeToHtml(code, { lang: id, themes: { light: themes[0]!.name!, dark: themes[1]!.name! }, defaultColor: 'light-dark()' });
    },
    loadedLanguages() {
      return [...loading.keys()];
    },
    languages() {
      return LANGS.map((l) => ({ id: l.id, label: l.name, aliases: l.aliases ?? [] }));
    },
  };
}
