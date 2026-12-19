import {
  GRAMMAR_RULE_IDS,
  grammarDialect,
  grammarRuleOf,
  grammarSourceRange,
  grammarTexts,
  type GrammarInput,
  type GrammarLint,
  type GrammarRuleId,
  type GrammarText,
} from '../grammar';
import type { ProseBlock } from '../prose';
import type { Fix } from '../types';
import type { Finding, PageContext } from './page';
import { resolvePageLanguages } from './spelling';
import { DEFAULT_ACTIONS } from './util';

/**
 * Grammar-category rules (FR-CHECK-22, D-56): `grammar/grammar`, `grammar/word-choice`, `grammar/punctuation` and
 * `grammar/style`. The findings come from the grammar checker (Harper), which the caller ran over the page's grammar
 * texts before (`grammarInputsOf`, `CheckContext.grammar`); here they are mapped back to the page. English pages only;
 * without `CheckContext.grammar` (Settings "Check grammar" off, or a commit's check) nothing runs.
 */

/** Suggestions offered as fixes per finding. */
const MAX_FIXES = 3;

/** The grammar texts and dialect of a page, or `null` when grammar does not apply to it. */
export function pageGrammar(
  pc: Pick<PageContext, 'frontMatter' | 'config' | 'text' | 'allProse' | 'enabled'>,
  defaultLanguages: readonly string[],
): { readonly texts: readonly (GrammarText | null)[]; readonly blocks: readonly ProseBlock[]; readonly input: (t: GrammarText) => GrammarInput } | null {
  if (!GRAMMAR_RULE_IDS.some((r) => pc.enabled(r))) return null;
  const d = grammarDialect(resolvePageLanguages(pc.frontMatter, pc.config, defaultLanguages));
  if (!d) return null;
  const blocks = pc.allProse;
  return { texts: grammarTexts(pc.text, blocks), blocks, input: (t) => ({ text: t.text, dialect: d.dialect, onlyIfEnglish: d.onlyIfEnglish }) };
}

/** “x” for a fix label (the app's quotes, as in “Remove the second “the””). */
const quoted = (s: string) => `“${s}”`;

function fixesOf(pc: PageContext, l: GrammarLint, from: number, to: number, g: GrammarText): Fix[] {
  // Only where the text is written exactly like that (no emphasis or entity inside): the edit replaces source text.
  const exact = g.text.slice(l.from, l.to);
  if (pc.text.slice(from, to) !== exact) return [];
  const fixes: Fix[] = [];
  const seen = new Set<string>();
  for (const s of l.suggestions) {
    let fix: Fix | null = null;
    if (s.kind === 'remove') fix = { label: `Remove ${quoted(exact.trim())}`, edits: [{ from, to, insert: '' }], autofix: false };
    else if (s.kind === 'insert-after' && s.text !== '')
      fix = { label: `Add ${quoted(s.text.trim() || s.text)}`, edits: [{ from: to, to, insert: s.text }], autofix: false };
    else if (s.kind === 'replace' && s.text !== exact)
      fix = { label: s.text.trim() === '' ? `Remove ${quoted(exact.trim())}` : s.text.trim(), edits: [{ from, to, insert: s.text }], autofix: false };
    if (!fix || seen.has(fix.label)) continue;
    seen.add(fix.label);
    fixes.push(fix);
    if (fixes.length >= MAX_FIXES) break;
  }
  return fixes;
}

export function checkGrammar(pc: PageContext): Finding[] {
  const results = pc.ctx.grammar;
  if (!results) return [];
  const page = pageGrammar(pc, results.defaultLanguages);
  if (!page) return [];
  const out: Finding[] = [];
  for (const g of page.texts) {
    if (!g) continue;
    for (const l of results.lints(page.input(g)) ?? []) {
      const rule: GrammarRuleId | null = grammarRuleOf(l.kind);
      if (!rule || !pc.enabled(rule)) continue;
      const range = grammarSourceRange(g, l.from, l.to);
      if (!range || range.from >= range.to) continue;
      out.push({ rule, from: range.from, to: range.to, message: l.message, fixes: fixesOf(pc, l, range.from, range.to, g), actions: DEFAULT_ACTIONS });
    }
  }
  return out;
}
