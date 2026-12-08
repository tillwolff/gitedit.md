import { describe, expect, it } from 'vitest';
import { parse } from '@gitedit/markdown';
import {
  GRAMMAR_PLACEHOLDER,
  checkPage,
  extractProse,
  grammarDialect,
  grammarInputsOf,
  grammarResults,
  grammarRuleOf,
  grammarSourceRange,
  grammarText,
  parseChecksConfig,
  RULES,
  type GrammarInput,
  type GrammarLint,
  type GrammarResults,
  type GrammarText,
  type Problem,
} from '../src/index';
import { applyFix, covered, ctxOf, type CtxOptions } from './helpers';

/**
 * The grammar layer without Harper (FR-CHECK-22, D-56): language and dialect, the grammar texts of a page, mapping
 * findings back to the source, and the `grammar/*` rules over a scripted checker.
 */

/** The grammar texts of a page, block by block (`null`: not linted). */
function texts(md: string): (GrammarText | null)[] {
  return extractProse(parse(md), { ignoreRegions: false }).map((b) => grammarText(md, b));
}

/** A scripted checker: every occurrence of `find` in a linted text is one finding. */
interface Script {
  readonly find: string;
  readonly kind?: string;
  readonly name?: string;
  readonly message?: string;
  readonly suggestions?: GrammarLint['suggestions'];
}

function scripted(scripts: readonly Script[], defaults: readonly string[] = ['en-US'], seen?: GrammarInput[]): GrammarResults {
  return {
    defaultLanguages: defaults,
    lints(input) {
      seen?.push(input);
      const out: GrammarLint[] = [];
      for (const s of scripts)
        for (let at = input.text.indexOf(s.find); at >= 0; at = input.text.indexOf(s.find, at + 1))
          out.push({
            from: at,
            to: at + s.find.length,
            name: s.name ?? 'Scripted',
            kind: s.kind ?? 'Grammar',
            message: s.message ?? 'Scripted finding.',
            suggestions: s.suggestions ?? [],
          });
      return out;
    },
  };
}

function grammar(text: string, scripts: readonly Script[], o: CtxOptions & { readonly defaults?: readonly string[] } = {}): Problem[] {
  return checkPage({ path: 'docs/page.md', text }, ctxOf({ ...o, grammar: scripted(scripts, o.defaults) })).filter((p) => p.category === 'grammar');
}

describe('grammarDialect', () => {
  it('picks the first English language and its dialect', () => {
    expect(grammarDialect(['en-US'])).toEqual({ dialect: 'en-US', onlyIfEnglish: false });
    expect(grammarDialect(['en'])).toEqual({ dialect: 'en-US', onlyIfEnglish: false });
    expect(grammarDialect(['en-GB'])).toEqual({ dialect: 'en-GB', onlyIfEnglish: false });
    expect(grammarDialect(['en-AU'])).toEqual({ dialect: 'en-AU', onlyIfEnglish: false });
    expect(grammarDialect(['en-CA'])).toEqual({ dialect: 'en-CA', onlyIfEnglish: false });
    expect(grammarDialect(['en-IN'])).toEqual({ dialect: 'en-IN', onlyIfEnglish: false });
    expect(grammarDialect(['en-ZA'])).toEqual({ dialect: 'en-US', onlyIfEnglish: false });
    expect(grammarDialect(['en-Latn-GB'])).toEqual({ dialect: 'en-GB', onlyIfEnglish: false });
  });

  it('is null without English, and asks to check the language with other languages listed', () => {
    expect(grammarDialect([])).toBeNull();
    expect(grammarDialect(['de-DE'])).toBeNull();
    expect(grammarDialect(['eng'])).toBeNull();
    expect(grammarDialect(['de-DE', 'en-GB'])).toEqual({ dialect: 'en-GB', onlyIfEnglish: true });
  });
});

describe('grammarRuleOf', () => {
  it('maps every kind of finding to a rule, and leaves spelling to the spelling engine', () => {
    expect(grammarRuleOf('Agreement')).toBe('grammar/grammar');
    expect(grammarRuleOf('Miscellaneous')).toBe('grammar/grammar');
    expect(grammarRuleOf('WordChoice')).toBe('grammar/word-choice');
    expect(grammarRuleOf('Typo')).toBe('grammar/word-choice');
    expect(grammarRuleOf('Punctuation')).toBe('grammar/punctuation');
    expect(grammarRuleOf('Capitalization')).toBe('grammar/punctuation');
    expect(grammarRuleOf('Style')).toBe('grammar/style');
    expect(grammarRuleOf('Redundancy')).toBe('grammar/style');
    expect(grammarRuleOf('Spelling')).toBeNull();
    expect(grammarRuleOf('SomethingNew')).toBeNull();
  });

  it('the grammar rules are in the catalogue, in the grammar category', () => {
    const grammarRules = RULES.filter((r) => r.category === 'grammar').map((r) => r.id);
    expect(grammarRules).toEqual(['grammar/grammar', 'grammar/word-choice', 'grammar/punctuation', 'grammar/style']);
  });
});

describe('grammarText', () => {
  it('joins a block into one text: soft and hard breaks become a space, inline code a placeholder', () => {
    const md = 'Run `pnpm install` to install\nthe app.  \nThen **start** it.\\\nDone.\n';
    const [t] = texts(md);
    expect(t?.text).toBe(`Run ${GRAMMAR_PLACEHOLDER} to install the app. Then start it. Done.`);
    expect(t?.holes).toEqual([[4, 4 + GRAMMAR_PLACEHOLDER.length]]);
  });

  it('reads hard breaks in quotes, after links and as <br> as a space, and a footnote reference as nothing', () => {
    const text = (md: string) =>
      texts(`${md}\n`)
        .filter((t) => t !== null)
        .map((t) => t.text);
    expect(text('> one  \n> and more')).toEqual(['one and more']);
    expect(text('[docs](u)  \nthis')).toEqual(['docs this']);
    expect(text('**[docs](u)**  \nthis')).toEqual(['docs this']);
    expect(text('Line one<br>this')).toEqual(['Line one this']);
    expect(text('An example[^1].\n\n[^1]: Note.')).toEqual(['An example.', 'Note.']);
  });

  it('never glues a placeholder onto a word', () => {
    const [t] = texts('see ![logo](x.png)here and `foo`s value\n');
    expect(t?.text).toBe(`see ${GRAMMAR_PLACEHOLDER} here and ${GRAMMAR_PLACEHOLDER} s value`);
    const here = t!.text.indexOf('here');
    expect(grammarSourceRange(t!, here, here + 4)).toBeNull();
  });

  it('lints headings, table cells and front matter values, but not code, image alt text or HTML', () => {
    const md = [
      '---',
      'title: A title here',
      'owner: someone',
      '---',
      '',
      '# A heading',
      '',
      '| Name | Value |',
      '| --- | --- |',
      '| a cell | other |',
      '',
      '```',
      'code is not prose',
      '```',
      '',
      '![an alt text](x.png)',
      '',
      '<div>html block</div>',
      '',
    ].join('\n');
    expect(
      texts(md)
        .filter((t) => t !== null)
        .map((t) => t.text),
    ).toEqual(['A title here', 'A heading', 'Name', 'Value', 'a cell', 'other']);
  });

  it('maps a range back to the source, across emphasis and line breaks', () => {
    const md = 'This **is a** test\nof it.\n';
    const [t] = texts(md);
    const at = t!.text.indexOf('is a test of');
    const r = grammarSourceRange(t!, at, at + 'is a test of'.length);
    expect(md.slice(r!.from, r!.to)).toBe('is a** test\nof');
  });

  it('drops a range that touches a placeholder or only spaces away from one', () => {
    const md = 'Use a `npm` command and a `--force` flag.\n';
    const [t] = texts(md);
    expect(t!.text).toBe(`Use a ${GRAMMAR_PLACEHOLDER} command and a ${GRAMMAR_PLACEHOLDER} flag.`);
    const a = t!.text.indexOf('a ');
    expect(grammarSourceRange(t!, a, a + 1)).toBeNull();
    const use = t!.text.indexOf('Use');
    expect(grammarSourceRange(t!, use, use + 3)).not.toBeNull();
    const x = t!.text.indexOf(GRAMMAR_PLACEHOLDER);
    expect(grammarSourceRange(t!, x, x + 1)).toBeNull();
    expect(grammarSourceRange(t!, 3, 3)).toBeNull();
  });

  it('skips a block that is longer than the limit', () => {
    expect(texts(`${'word '.repeat(5000)}\n`)).toEqual([null]);
  });
});

describe('grammar rules', () => {
  it('reports findings at their source range, with the rule of their kind and its severity', () => {
    const text = 'This is a apple. Their is a cat. It is very very nice and also short.\n';
    const problems = grammar(text, [
      { find: 'a apple', kind: 'Miscellaneous', message: 'Incorrect indefinite article.' },
      { find: 'Their', kind: 'WordChoice' },
      { find: 'and also', kind: 'Style' },
      { find: 'apple', kind: 'Spelling' },
    ]);
    expect(problems.map((p) => [p.rule, p.category, p.severity, covered(text, p)])).toEqual([
      ['grammar/grammar', 'grammar', 'warning', 'a apple'],
      ['grammar/word-choice', 'grammar', 'warning', 'Their'],
      ['grammar/style', 'grammar', 'info', 'and also'],
    ]);
    expect(problems[0]!.message).toBe('Incorrect indefinite article.');
    expect(problems[0]!.actions).toEqual(['ignore-once', 'ignore-rule-page', 'disable-rule']);
  });

  it('offers the suggestions as fixes: replace, remove and insert after, never as autofix', () => {
    const text = 'I has a apple, however it is nice.\n';
    const problems = grammar(text, [
      {
        find: 'has',
        kind: 'Agreement',
        suggestions: [
          { kind: 'replace', text: 'have' },
          { kind: 'replace', text: 'had' },
          { kind: 'replace', text: 'have' },
        ],
      },
      { find: 'a apple', kind: 'Miscellaneous', suggestions: [{ kind: 'remove', text: '' }] },
      { find: 'however', kind: 'Punctuation', suggestions: [{ kind: 'insert-after', text: ',' }] },
    ]);
    expect(problems.map((p) => p.fixes.map((f) => f.label))).toEqual([['have', 'had'], ['Remove “a apple”'], ['Add “,”']]);
    expect(problems.every((p) => p.fixes.every((f) => !f.autofix))).toBe(true);
    expect(applyFix(text, problems[0]!)).toBe('I have a apple, however it is nice.\n');
    expect(applyFix(text, problems[1]!)).toBe('I has , however it is nice.\n');
    expect(applyFix(text, problems[2]!)).toBe('I has a apple, however, it is nice.\n');
  });

  it('offers no fix where the source is not written like the text (emphasis, a line break)', () => {
    const text = 'This is **a** apple and a\napple.\n';
    const problems = grammar(text, [{ find: 'a apple', suggestions: [{ kind: 'replace', text: 'an apple' }] }]);
    expect(problems.map((p) => covered(text, p))).toEqual(['a** apple', 'a\napple']);
    expect(problems.map((p) => p.fixes.length)).toEqual([0, 0]);
  });

  it('drops findings next to inline code', () => {
    const text = 'Use a `npm` command.\n';
    expect(grammar(text, [{ find: 'Use a' }])).toEqual([]);
    expect(grammar(text, [{ find: 'Use' }]).map((p) => covered(text, p))).toEqual(['Use']);
  });

  it('runs only with a grammar checker and on English pages', () => {
    const text = 'This is a apple.\n';
    const script = [{ find: 'a apple' }];
    expect(checkPage({ path: 'docs/page.md', text }, ctxOf()).filter((p) => p.category === 'grammar')).toEqual([]);
    expect(grammar(text, script, { defaults: ['de-DE'] })).toEqual([]);
    expect(grammar(`---\nlang: de\n---\n${text}`, script)).toEqual([]);
    expect(grammar(`---\nlang: en-GB\n---\n${text}`, script, { defaults: ['de-DE'] })).toHaveLength(1);
    expect(grammar(text, script, { config: '{ "language": "de-DE" }' })).toEqual([]);
  });

  it('follows checks.json, front matter and ignore regions', () => {
    const text = 'This is a apple. Their is a cat.\n';
    const script = [
      { find: 'a apple', kind: 'Miscellaneous' },
      { find: 'Their', kind: 'WordChoice' },
    ];
    expect(grammar(text, script, { config: '{ "rules": { "grammar/word-choice": "off" } }' }).map((p) => p.rule)).toEqual(['grammar/grammar']);
    expect(grammar(text, script, { config: '{ "rules": { "grammar": "info" } }' }).map((p) => p.severity)).toEqual(['info', 'info']);
    expect(grammar(text, script, { config: '{ "rules": { "grammar": "off" } }' })).toEqual([]);
    expect(grammar(`---\nchecks:\n  grammar: false\n---\n${text}`, script)).toEqual([]);
    expect(grammar(`<!-- gitedit-ignore grammar -->\n${text}<!-- gitedit-ignore-end -->\n`, script)).toEqual([]);
    expect(grammar(`<!-- gitedit-ignore spelling -->\n${text}<!-- gitedit-ignore-end -->\n`, script)).toHaveLength(2);
  });

  it('gives problems stable ids, so ignoring one keeps it ignored', () => {
    const text = 'This is a apple.\n';
    const [p] = grammar(text, [{ find: 'a apple' }]);
    const [again] = grammar(`Intro.\n\n${text}`, [{ find: 'a apple' }]);
    expect(again!.id).toBe(p!.id);
    expect(grammar(text, [{ find: 'a apple' }], { ignored: (x) => x.id === p!.id })).toEqual([]);
  });
});

describe('grammarInputsOf', () => {
  const config = parseChecksConfig(null).config;

  it('lists each grammar text of the page once, with the page dialect', () => {
    const text = '---\nlang: en-GB\n---\n# Title\n\nSame text.\n\nSame text.\n\n```\ncode\n```\n';
    expect(grammarInputsOf({ path: 'docs/page.md', text }, config, ['en-US'])).toEqual([
      { text: 'Title', dialect: 'en-GB', onlyIfEnglish: false },
      { text: 'Same text.', dialect: 'en-GB', onlyIfEnglish: false },
    ]);
  });

  it('asks for the English check on pages with other languages too', () => {
    expect(grammarInputsOf({ path: 'docs/page.md', text: 'Ein Satz.\n' }, config, ['en-US', 'de-DE'])).toEqual([
      { text: 'Ein Satz.', dialect: 'en-US', onlyIfEnglish: true },
    ]);
  });

  it('is empty for pages that are not checked for grammar', () => {
    const page = { path: 'docs/page.md', text: 'A sentence.\n' };
    expect(grammarInputsOf(page, config, ['de-DE'])).toEqual([]);
    expect(grammarInputsOf(page, parseChecksConfig('{ "rules": { "grammar": "off" } }').config, ['en-US'])).toEqual([]);
    expect(grammarInputsOf(page, parseChecksConfig('{ "ignore": ["docs/**"] }').config, ['en-US'])).toEqual([]);
    expect(grammarInputsOf({ path: 'docs/page.md', text: '---\nchecks: false\n---\nA sentence.\n' }, config, ['en-US'])).toEqual([]);
  });

  it('lists exactly the texts checkPage looks up', () => {
    const text = '# Getting started\n\nRun `x` to install the app.\n\n| a | b |\n| - | - |\n| c | d |\n';
    const seen: GrammarInput[] = [];
    checkPage({ path: 'docs/page.md', text }, ctxOf({ grammar: scripted([], ['en-US'], seen) }));
    expect(new Set(seen)).toEqual(new Set(grammarInputsOf({ path: 'docs/page.md', text }, config, ['en-US'])));
    const results = grammarResults(['en-US'], new Map());
    expect(results.lints(seen[0]!)).toBeUndefined();
  });
});
