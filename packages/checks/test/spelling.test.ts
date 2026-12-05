import { describe, expect, it } from 'vitest';
import { applyEdits } from '@gitedit/text';
import { checkPage, planAutofix } from '../src/index';
import { applyFix, check, covered, ctxOf, fakeDictionary, fakeEngine, only } from './helpers';

/** Spelling-category rules (FR-CHECK-12..15). The engine is a fake with Hunspell-like casing (test/helpers.ts). */

const at = (text: string, needle: string, from = 0) => ({ from: text.indexOf(needle, from), to: text.indexOf(needle, from) + needle.length });

describe('spelling/misspelled', () => {
  it('reports a misspelling with its exact range, suggestions as fixes and the spelling actions', () => {
    const text = 'Every tag runs through the same pipline.\n';
    const [p, ...rest] = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ ...at(text, 'pipline'), severity: 'warning', category: 'spelling', line: 1, column: 33 });
    expect(p!.message).toBe('Possible misspelling: “pipline” (English)');
    expect(p!.fixes.map((f) => [f.label, f.autofix])).toEqual([
      ['pipeline', false],
      ['pipelines', false],
      ['piping', false],
    ]);
    expect(applyFix(text, p!, 0)).toBe('Every tag runs through the same pipeline.\n');
    expect(p!.actions).toEqual(['add-word-project', 'add-word-personal', 'ignore-once']);
    expect(p!.data).toEqual({ word: 'pipline', lang: 'en-US' });
  });

  it('has one autofix when the word differs from one dictionary word by case only (forced case)', () => {
    const text = 'Push to github now.\n';
    const p = check(text, 'spelling/misspelled', { spelling: fakeEngine() }).find((x) => x.data?.word === 'github');
    expect(p!.fixes[0]).toEqual({ label: 'GitHub', edits: [{ ...at(text, 'github'), insert: 'GitHub' }], autofix: true });
    expect(p!.fixes.filter((f) => f.autofix)).toHaveLength(1);
  });

  it('offers no fix when the word is not written verbatim in the source (markup or entity inside)', () => {
    const text = 'The pip**line** and caf&eacute;x.\n';
    const ps = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(ps.map((p) => [covered(text, p), p.fixes.length])).toEqual([
      ['pip**line', 0],
      ['caf&eacute;x', 0],
    ]);
  });

  it('skips code, URLs, emails, paths, file names, identifiers, acronyms, numbers, single letters and emoji', () => {
    const text = [
      'Run `npm instal` and see https://exmaple.com/pth or mial@exmaple.com.',
      'Edit docs/guidez/setp.md or config.yml, call fooBar() or foo_bar, use v2-beta-3 and node.js.',
      'APIs and an HTTP API, 42nd, x y z, :smile: and <kbd>Ctrll</kbd>.',
      '',
      '```',
      'mispeled code',
      '```',
      '',
      '$$',
      'mathh',
      '$$',
    ].join('\n');
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => p.data?.word)).toEqual([]);
  });

  it('checks acronyms and identifiers when the config says so', () => {
    const text = 'The XYZQ and fooBar words.\n';
    const config = JSON.stringify({ spelling: { ignoreAllCaps: false, ignoreIdentifiers: false } });
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine(), config }).map((p) => p.data?.word)).toEqual(['XYZQ', 'fooBar']);
  });

  it('accepts project words (every language and per language), also capitalized and in capitals', () => {
    const text = 'Gitedit and gitedit and GITEDIT use frobnicate and Kubernetes.\n';
    const projectWords = new Map([
      ['*', ['gitedit']],
      ['en-US', ['frobnicate']],
    ]);
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine(), projectWords })).toEqual([]);
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => p.data?.word)).toEqual(['Gitedit', 'gitedit', 'GITEDIT', 'frobnicate']);
  });

  it('uses the page language from front matter and German WORDCHARS (abbreviations, hyphenated compounds)', () => {
    const text = '---\nlang: de\n---\n\nDie Haustür und US-Wirtschaft usw. ist z.B. groß und Hauss.\n';
    const ps = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(ps.map((p) => [p.data?.word, p.message])).toEqual([['Hauss', 'Possible misspelling: “Hauss” (German)']]);
    expect(ps[0]!.data?.lang).toBe('de-DE');
  });

  it('accepts a word when any of several languages does', () => {
    const text = 'The Haustür and the door.\n';
    const engine = fakeEngine({ defaultLanguages: ['en-US', 'de-DE'] });
    expect(check(text, 'spelling/misspelled', { spelling: engine })).toEqual([]);
    const [p] = check('The Haustuer.\n', 'spelling/misspelled', { spelling: engine });
    expect(p!.message).toBe('Possible misspelling: “Haustuer” (English, German)');
    expect(p!.data?.lang).toBe('en-US,de-DE');
  });

  it('uses checks.json "language" when the page sets none', () => {
    const ps = check('Die Haustür.\n', 'spelling/misspelled', { spelling: fakeEngine(), config: '{ "language": "de_de" }' });
    expect(ps).toEqual([]);
  });

  it('checks front matter titles and descriptions but no other keys', () => {
    const text = '---\ntitle: Deploy to productoin\nowner: someonee\n---\n\nText.\n';
    const ps = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(ps.map((p) => covered(text, p))).toEqual(['productoin']);
  });

  it('respects gitedit-ignore spelling regions', () => {
    const text = 'Wrongg.\n\n<!-- gitedit-ignore spelling -->\nIgnoredd words.\n<!-- gitedit-ignore-end -->\n\nAgainn.\n';
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => p.data?.word)).toEqual(['Wrongg', 'Againn']);
  });

  it('caps quick suggestions per page', () => {
    const engine = fakeEngine();
    const words = Array.from({ length: 150 }, (_, i) => `zq${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`);
    const ps = check(`${words.join(' ')}\n`, 'spelling/misspelled', { spelling: engine });
    expect(ps).toHaveLength(150);
    expect(engine.dicts.get('en-US')!.calls.suggest).toBeLessThanOrEqual(100);
  });

  it('is off without a spelling engine', () => {
    expect(check('Wrongg.\n', 'spelling/misspelled')).toEqual([]);
  });
});

describe('spelling/misspelled: tokens as the spell engine sees them (FR-CHECK-12)', () => {
  const de = (body: string) => `---\nlang: de\n---\n\n${body}\n`;

  it('hands German abbreviations and truncated compounds to the dictionary whole', () => {
    const engine = fakeEngine();
    const text = de('Die Haus- und Gartenarbeit, z.B. Rasen mähen usw., macht Dr. Müller bzw. seine Frau. Bettdecken und -laken. Wohnungs- und Haustür.');
    expect(check(text, 'spelling/misspelled', { spelling: engine })).toEqual([]);
    const seen = engine.dicts.get('de-DE')!.checked;
    for (const w of ['Haus-', 'z.B.', 'usw.', 'Dr.', 'bzw.', '-laken.', 'Wohnungs-', 'Frau.']) expect(seen).toContain(w);
    // Never split at the dot or hyphen first.
    for (const w of ['z', 'B', 'usw', 'Dr', 'bzw']) expect(seen).not.toContain(w);
  });

  it('accepts sentence-initial capitals of lower-case words and keeps lower-case nouns wrong', () => {
    const text = de('Und die Frau. Ist heute groß? Die haus ist groß.');
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => covered(text, p))).toEqual(['haus']);
  });

  it('reports a rejected word without the sentence dot or the hyphen of a truncated compound', () => {
    const text = de('Die Hauss. Die Gartn- und Hausarbeit. Und -lakn.');
    const ps = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(ps.map((p) => [covered(text, p), p.data?.word])).toEqual([
      ['Hauss', 'Hauss'],
      ['Gartn', 'Gartn'],
      ['Hausarbeit', 'Hausarbeit'],
      ['lakn', 'lakn'],
    ]);
    expect(ps[0]!.from).toBe(text.indexOf('Hauss.'));
  });

  it('retries without a trailing dot the dictionary does not know, and with the following dot where "." is no word character', () => {
    const ends = de('Die Tür ist groß.');
    expect(check(ends, 'spelling/misspelled', { spelling: fakeEngine() })).toEqual([]);
    // English: `etc` is only in the dictionary with its dot.
    expect(check('Pipelines, tests etc. pass.\n', 'spelling/misspelled', { spelling: fakeEngine() })).toEqual([]);
  });

  it('reports only the wrong parts of a hyphenated German compound, with exact ranges', () => {
    const text = de('Die US-Wirtschaftt und Haus-Türr.');
    const ps = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(ps.map((p) => [covered(text, p), p.from])).toEqual([
      ['Wirtschaftt', text.indexOf('Wirtschaftt')],
      ['Türr', text.indexOf('Türr')],
    ]);
  });

  it('checks the stem of clitics (geht’s, gibt’s, so’n, possessives) and reports the stem', () => {
    const text = de("Wie geht’s? Gibt's so’n Haus? Die Gehtt’s.");
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => covered(text, p))).toEqual(['Gehtt']);
    const en = 'The cluster’s name and Kubernets’s name.\n';
    expect(check(en, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => covered(en, p))).toEqual(['Kubernets']);
  });

  it('accepts English prefixes before a hyphen (pre-commit, re-run, multi-page) but not on their own', () => {
    const text = 'Run pre-commit hooks, re-run tests and multi-page docs. A pre step.\n';
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => covered(text, p))).toEqual(['pre']);
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() })[0]!.from).toBe(text.lastIndexOf('pre'));
  });

  it('skips identifiers as wholes although the tokenizer splits them', () => {
    const text = [
      'Use foo_bar and user@exmaple.com in src/apps/mian.ts, see #123 and @mentionn.',
      'Pages in de-DE and pt-BR, run with --forcee, install vite-plugn-pwa, open .mdx files.',
      'It takes 20 µs and 24 px, uses 5 Mbps.',
      'Then call obj.methd or C:\\Users\\nme or a=b, open %APPDTA% or use Ctrrl+K.',
      'Use dev:wbe or std::vectr.',
    ].join('\n');
    expect(check(text, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => p.data?.word)).toEqual([]);
    const german = de('Die foo_bar, src/datei.ts, #123, @erwähnung, de-DE und --forcee.');
    expect(check(german, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => p.data?.word)).toEqual([]);
    // The German gender colon is prose, not an identifier.
    const gender = de('Die Mitarbeiter:innen und die Mitarbeitr:innen.');
    expect(check(gender, 'spelling/misspelled', { spelling: fakeEngine() }).map((p) => covered(gender, p))).toEqual(['Mitarbeitr']);
  });

  it('skips words in scripts no page dictionary is written in (CJK sentences, Hebrew, Arabic, Cyrillic, Greek)', () => {
    const words = (text: string, o: { spelling?: ReturnType<typeof fakeEngine> } = {}) =>
      check(text, 'spelling/misspelled', { spelling: o.spelling ?? fakeEngine() }).map((p) => covered(text, p));
    // CJK has no spaces: a whole clause would be one "word" (and "Add to dictionary" would add a sentence).
    expect(words('This page uses the words. 这是一个测试。日本語のテキストです。한국어 문장입니다.\n')).toEqual([]);
    expect(words('The words שלום and مرحبا and Привет and αλφάβητο are here, and the pipline.\n')).toEqual(['pipline']);
    // The usual README language switcher.
    const switcher =
      '[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Русский](README.ru.md) | [العربية](README.ar.md) | [Ελληνικά](README.el.md)\n';
    expect(words(switcher)).toEqual([]);
    // Mixed tokens count as the foreign script; Latin letters with diacritics and symbols like µ are no other script.
    expect(words('A café in 日本語text and 20 µs, the Kafé.\n')).toEqual(['Kafé']);
    expect(words('---\nlang: de\n---\n\nDie Tür ist 这是一个测试 groß.\n')).toEqual([]);
  });

  it('checks a script when a page dictionary is written in it', () => {
    const engine = fakeEngine();
    engine.dicts.set('ru', fakeDictionary('ru', ['Привет', 'мир']));
    const ru = { ...engine, forLanguage: (l: string) => (l.startsWith('ru') ? engine.dicts.get('ru')! : engine.forLanguage(l)) };
    // A Russian page does not check Latin words (it has no dictionary for them): no false positives for English terms.
    const text = '---\nlang: ru\n---\n\nПривет мир, Превет GitHub pipline.\n';
    expect(check(text, 'spelling/misspelled', { spelling: ru }).map((p) => covered(text, p))).toEqual(['Превет']);
    const both = '---\nlang: [ru, en]\n---\n\nПривет мир, Превет the pipline.\n';
    expect(check(both, 'spelling/misspelled', { spelling: ru }).map((p) => covered(both, p))).toEqual(['Превет', 'pipline']);
  });

  it('autofixes a case-only fix to a mixed-case word standing alone, never plain capitalisation or inside a name', () => {
    const text = 'Push to github, use the github-slugger name and grey.\n';
    const ps = check(text, 'spelling/misspelled', { spelling: fakeEngine() });
    expect(ps.map((p) => [covered(text, p), p.fixes[0]?.label, p.fixes[0]?.autofix])).toEqual([
      ['github', 'GitHub', true],
      ['github', 'GitHub', false],
      ['slugger', undefined, undefined],
      ['grey', 'Grey', false],
    ]);
    expect(planAutofix(text, ps).fixed).toEqual([ps[0]!.id]);
  });
});

describe('spelling/dictionary-missing', () => {
  it('reports a page-level problem per missing language and still checks with the installed ones', () => {
    const text = '---\nlang: [en-US, fr-FR]\n---\n\nWrongg.\n';
    const problems = checkPage({ path: 'docs/a.md', text }, ctxOf({ spelling: fakeEngine() }));
    expect(only(problems, 'spelling/dictionary-missing')).toMatchObject([
      {
        from: 0,
        to: 0,
        severity: 'info',
        message: 'Spelling is not checked: the French dictionary (fr-FR) is not installed.',
        actions: ['install-dictionary', 'disable-rule'],
        data: { lang: 'fr-FR' },
      },
    ]);
    expect(only(problems, 'spelling/misspelled').map((p) => p.data?.word)).toEqual(['Wrongg']);
  });
});

describe('spelling/repeated-word', () => {
  it('reports "the the" with an autofix removing the second word', () => {
    const text = 'Actions for 90 days, and the the release notes link to them.\n';
    const [p, ...rest] = check(text, 'spelling/repeated-word');
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ ...at(text, 'the the'), severity: 'warning', message: 'Repeated word: “the the”' });
    expect(p!.fixes).toEqual([
      { label: 'Remove the second “the”', edits: [{ from: at(text, 'the the').from + 3, to: at(text, 'the the').to, insert: '' }], autofix: true },
    ]);
    expect(applyFix(text, p!)).toBe('Actions for 90 days, and the release notes link to them.\n');
  });

  it('is case-insensitive and works across a soft line break and block quote prefixes', () => {
    const text = 'The the start. Ends with the\nthe next line.\n\n> In a quote the\n> the end.\n';
    const ps = check(text, 'spelling/repeated-word');
    expect(ps.map((p) => covered(text, p))).toEqual(['The the', 'the\nthe', 'the\n> the']);
    expect(applyEdits(text, planAutofix(text, ps).edits)).toBe('The start. Ends with the next line.\n\n> In a quote the end.\n');
  });

  it('does not report across punctuation, markup, code, line-ending hyphens or numbers', () => {
    const text = 'the, the. the **the** and the `the` and [the](x.md) the and so-\nso and 1 1 and the <b>the</b>\n';
    expect(check(text, 'spelling/repeated-word')).toEqual([]);
  });

  it('reports "that that" and "had had" (can be correct: offered, not autofixed) and every pair of a triple', () => {
    const text = 'I know that that is true. He had had enough. the the the end.\n';
    const ps = check(text, 'spelling/repeated-word');
    expect(ps.map((p) => covered(text, p))).toEqual(['that that', 'had had', 'the the', 'the the']);
    expect(ps.map((p) => p.fixes[0]!.autofix)).toEqual([false, false, true, true]);
    expect(applyFix(text, ps[1]!)).toBe('I know that that is true. He had enough. the the the end.\n');
    const plan = planAutofix(text, ps);
    expect(plan.fixed).toEqual([ps[2]!.id, ps[3]!.id]);
    expect(applyEdits(text, plan.edits)).toBe('I know that that is true. He had had enough. the end.\n');
  });

  it('autofixes only words that are never correct twice (articles, "and", "of", "to", …), per page language', () => {
    const text = 'She had had enough of it. He said that that was fine. What it is is clear. Log in in the menu. A a b and and c of of d to to e.\n';
    const ps = check(text, 'spelling/repeated-word');
    expect(ps.map((p) => [covered(text, p), p.fixes[0]!.autofix])).toEqual([
      ['had had', false],
      ['that that', false],
      ['is is', false],
      ['in in', false],
      ['A a', true],
      ['and and', true],
      ['of of', true],
      ['to to', true],
    ]);
    expect(applyEdits(text, planAutofix(text, ps).edits)).toBe(
      'She had had enough of it. He said that that was fine. What it is is clear. Log in in the menu. A b and c of d to e.\n',
    );
  });

  it('keeps German pronoun and article pairs after a comma or a conjunction, and never autofixes German articles', () => {
    const de = '---\nlang: de-DE\n---\n\nDie Frau, die die Tür öffnet. Aber die die Tür.\n';
    expect(check(de, 'spelling/repeated-word').map((p) => covered(de, p))).toEqual(['die die']);
    expect(check(de, 'spelling/repeated-word')[0]!.from).toBe(de.lastIndexOf('die die'));
    // "Der der Frau gehörende Hund": an article can be correct twice in German, so it is never removed by Autofix.
    expect(check(de, 'spelling/repeated-word')[0]!.fixes[0]!.autofix).toBe(false);
    const text =
      '---\nlang: de\n---\n\nIch weiß, dass das das Problem ist. Ob sie sie mag, weiß ich nicht. Wenn sie sie sieht, lacht sie. Haben Sie sie gesehen? ' +
      'Weil ihr ihr helft. Die Tasche mit der der Frau. Und und dann für für das Haus. Ein ein Jahr altes Kind.\n';
    const ps = check(text, 'spelling/repeated-word');
    expect(ps.map((p) => [covered(text, p), p.fixes[0]!.autofix])).toEqual([
      ['Und und', true],
      ['für für', true],
      ['Ein ein', false],
    ]);
    expect(applyEdits(text, planAutofix(text, ps).edits)).toBe(text.replace('Und und', 'Und').replace('für für', 'für'));
  });

  it('does not autofix on pages in other languages, whose doubles it does not know', () => {
    const fr = '---\nlang: fr\n---\n\nIl y a a peine une heure, et et voilà.\n';
    expect(check(fr, 'spelling/repeated-word').map((p) => [covered(fr, p), p.fixes[0]!.autofix])).toEqual([
      ['a a', false],
      ['et et', false],
    ]);
  });

  it('does not take the first part of a hyphenated compound for a repeated word', () => {
    expect(check('Ein Ein-Euro-Stück und the the-best.\n', 'spelling/repeated-word')).toEqual([]);
  });

  it('is not autofixed in headings, where removing a word changes the anchor', () => {
    const [p] = check('## The the setup\n', 'spelling/repeated-word');
    expect(p!.fixes.map((f) => [f.label, f.autofix])).toEqual([['Remove the second “the”', false]]);
  });

  it('runs without a spelling engine', () => {
    expect(check('the the\n', 'spelling/repeated-word', { spelling: null })).toHaveLength(1);
  });
});

describe('terms/glossary', () => {
  const config = JSON.stringify({
    terminology: [
      { use: 'GitHub', avoid: ['Github', 'github'] },
      { use: 'email', avoid: ['e-mail'] },
      { use: 'pull request', avoid: ['Pull Request'] },
    ],
  });

  it('reports avoided spellings with an autofix, the count and "Change all" when there are several', () => {
    const text = 'Build logs are kept in Github Actions, on github.com and GitHub. Github again.\n';
    const ps = check(text, 'terms/glossary', { config });
    expect(ps.map((p) => covered(text, p))).toEqual(['Github', 'Github']);
    expect(ps[0]).toMatchObject({ ...at(text, 'Github'), severity: 'warning', message: 'Write “GitHub”, as set in the project glossary.' });
    expect(ps[0]!.fixes).toEqual([{ label: 'Change to GitHub', edits: [{ ...at(text, 'Github'), insert: 'GitHub' }], autofix: true }]);
    expect(ps[0]!.data).toEqual({ word: 'Github', count: 2 });
    expect(ps[0]!.actions).toEqual(['apply-all-on-page', 'ignore-once', 'ignore-rule-page', 'disable-rule']);
  });

  it('matches all-lowercase entries in any case except the preferred term, others exactly, on word boundaries', () => {
    const text = 'GITHUB, Githubber, my-github, E-Mail, e-mail and E-mail; Pull Request, pull Request.\n';
    const ps = check(text, 'terms/glossary', { config });
    expect(ps.map((p) => [covered(text, p), p.fixes[0]?.label])).toEqual([
      ['GITHUB', 'Change to GitHub'],
      ['github', 'Change to GitHub'],
      ['E-Mail', 'Change to Email'],
      ['e-mail', 'Change to email'],
      ['E-mail', 'Change to Email'],
      ['Pull Request', 'Change to Pull request'],
    ]);
  });

  it('ignores code, URLs and link destinations, and wins over the spelling rule for the same word', () => {
    const text = 'Use `github` and https://github.com/x and [repo](https://github.com) and Github.\n';
    const problems = checkPage({ path: 'docs/a.md', text }, ctxOf({ config, spelling: fakeEngine() }));
    expect(only(problems, 'terms/glossary').map((p) => covered(text, p))).toEqual(['Github']);
    expect(only(problems, 'spelling/misspelled')).toEqual([]);
  });

  it('autofixes headings only when the anchor stays the same (letter case)', () => {
    const text = '## Github and e-mail\n';
    const ps = check(text, 'terms/glossary', { config });
    expect(ps.map((p) => [covered(text, p), p.fixes[0]!.autofix])).toEqual([
      ['Github', true],
      ['e-mail', false],
    ]);
  });

  it('reports without a fix when the term is not written verbatim', () => {
    const text = 'Git**hub** and Git&#104;ub.\n';
    const ps = check(text, 'terms/glossary', { config: JSON.stringify({ terminology: [{ use: 'GitHub', avoid: ['github'] }] }) });
    expect(ps.map((p) => [covered(text, p), p.fixes.length])).toEqual([
      ['Git**hub', 0],
      ['Git&#104;ub', 0],
    ]);
  });
});
