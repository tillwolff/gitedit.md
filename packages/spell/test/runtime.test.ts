import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { readDictionary } from '../scripts/dictionaries.mjs';
import { createSpeller, createSpellerSet, decodeDictionary } from '../src/index';
import { mini, requireDictionaries, wrongVerdicts } from './helpers';

/** FR-CHECK-14 / FR-CHECK-15 / D-33: runtime words, several dictionaries at once, case-fix suggestions. */

const AFF = `FORBIDDENWORD F
NEEDAFFIX H
ONLYINCOMPOUND O
COMPOUNDFLAG X
SFX S Y 1
SFX S 0 s .
SFX D Y 1
SFX D 0 ed .`;

describe('runtime words (add / remove)', () => {
  it('adds a plain word with Hunspell casing rules', () => {
    const sp = mini(AFF, ['walk/SD']);
    sp.add('Kubernetes');
    expect(wrongVerdicts(sp, { Kubernetes: true, KUBERNETES: true, kubernetes: false, Kuberneteses: false })).toEqual([]);
    sp.add('OpenAI');
    expect(wrongVerdicts(sp, { OpenAI: true, OPENAI: true, Openai: false, openai: false })).toEqual([]);
    sp.add('gitedit');
    expect(wrongVerdicts(sp, { gitedit: true, Gitedit: true, GITEDIT: true })).toEqual([]);
  });

  it('adds a word with the flags of a model word (Hunspell add_with_affix)', () => {
    const sp = mini(AFF, ['walk/SD', 'stem/HS', 'stem/D']);
    sp.add('blog', { model: 'walk' });
    expect(wrongVerdicts(sp, { blog: true, blogs: true, blogged: false, bloged: true })).toEqual([]);
    // the first standalone homonym is the model, not the pseudo-root before it
    sp.add('frob', { model: 'stem' });
    expect(wrongVerdicts(sp, { frob: true, frobed: true, frobs: false })).toEqual([]);
    // an unknown model adds a plain word
    sp.add('zork', { model: 'nosuchword' });
    expect(wrongVerdicts(sp, { zork: true, zorks: false })).toEqual([]);
  });

  it('accepts a forbidden word the user adds, and restores it on remove', () => {
    const sp = mini(AFF, ['foo/X', 'bar/X', 'foobar/FS']);
    expect(sp.check('foobar')).toBe(false);
    sp.add('foobar');
    expect(wrongVerdicts(sp, { foobar: true, foobars: false })).toEqual([]);
    sp.remove('foobar');
    expect(wrongVerdicts(sp, { foobar: false, foobars: false })).toEqual([]);
    expect(sp.isForbidden('foobar')).toBe(true);
  });

  it('accepts a word whose dictionary entries are compound-only or pseudo-roots', () => {
    const sp = mini(AFF, ['haus/OX', 'stem/HS']);
    expect(sp.check('haus') || sp.check('stem')).toBe(false);
    sp.add('haus');
    sp.add('stem');
    expect(wrongVerdicts(sp, { haus: true, stem: true, stems: true })).toEqual([]);
    sp.remove('haus');
    expect(wrongVerdicts(sp, { haus: false, stem: true })).toEqual([]);
  });

  it('remove undoes only that word and keeps the others; dictionary words are never removed', () => {
    const sp = mini(AFF, ['walk/SD']);
    sp.add('alpha');
    sp.add('beta', { model: 'walk' });
    sp.add('GitEdit');
    sp.remove('alpha');
    expect(wrongVerdicts(sp, { alpha: false, beta: true, betas: true, GitEdit: true, GITEDIT: true })).toEqual([]);
    sp.remove('GitEdit');
    expect(wrongVerdicts(sp, { GitEdit: false, GITEDIT: false, beta: true })).toEqual([]);
    sp.remove('walk');
    sp.remove('never-added');
    expect(wrongVerdicts(sp, { walk: true, walks: true })).toEqual([]);
    sp.add('alpha');
    sp.add('alpha');
    sp.remove('alpha');
    expect(sp.check('alpha')).toBe(false);
  });

  it('ignores empty words and trims whitespace', () => {
    const sp = mini(AFF, []);
    sp.add('');
    sp.add('  spaced  ');
    expect(sp.check('spaced')).toBe(true);
    sp.remove(' spaced ');
    expect(sp.check('spaced')).toBe(false);
  });

  it('a removed multi-word entry no longer enables the compound word-pair check (hasSpace is not sticky)', () => {
    const sp = mini('COMPOUNDFLAG X', ['open/X', 'source/X', 'code/X']);
    const verdicts = { opensource: true, opensourcecode: true, open: true, sourcecode: true, 'open source': false };
    expect(wrongVerdicts(sp, verdicts)).toEqual([]);
    expect(sp.store.hasSpace).toBe(false);
    sp.add('open source');
    sp.add('big data');
    // Hunspell: a compound that is a dictionary word pair is not a compound
    expect(wrongVerdicts(sp, { 'open source': true, opensource: false })).toEqual([]);
    expect(sp.store.hasSpace).toBe(true);
    sp.remove('open source');
    expect(wrongVerdicts(sp, { 'open source': false, opensource: true, 'big data': true })).toEqual([]);
    expect(sp.store.hasSpace).toBe(true); // `big data` is still there
    sp.remove('big data');
    expect(wrongVerdicts(sp, verdicts)).toEqual([]);
    expect(sp.store.hasSpace).toBe(false);
  });

  it('after any sequence of add / remove the speller equals a fresh one with the remaining words added in order', () => {
    // models, forbidden words, mixed case (hidden homonyms), compound-only roots, repeated and multi-word entries
    const dic = ['walk/SD', 'stem/HS', 'stem/D', 'foo/X', 'bar/X', 'foobar/FS', 'haus/OX', 'Ipad'];
    const vocabulary = ['alpha', 'Alpha', 'GitEdit', 'iPad', 'foobar', 'haus', 'stem', 'walk', 'open source', 'NASA', 'beta'];
    const models = [undefined, 'walk', 'stem', 'foobar', 'nosuch'];
    const probes = [
      ...vocabulary,
      ...vocabulary.flatMap((w) => [w.toLowerCase(), w.toUpperCase(), w[0]!.toUpperCase() + w.slice(1).toLowerCase(), `${w}s`, `${w}ed`]),
      'foobars',
      'hausbar',
      'stems',
      'Ipad',
      'IPAD',
    ];
    fc.assert(
      fc.property(
        fc.array(fc.record({ remove: fc.boolean(), word: fc.constantFrom(...vocabulary), model: fc.constantFrom(...models), probe: fc.boolean() }), {
          maxLength: 30,
        }),
        (ops) => {
          const sp = mini(AFF, dic);
          const remaining: { word: string; model: string | undefined }[] = [];
          for (const op of ops) {
            if (op.remove) {
              sp.remove(op.word);
              for (let i = remaining.length - 1; i >= 0; i--) if (remaining[i]!.word === op.word) remaining.splice(i, 1);
            } else {
              sp.add(op.word, op.model === undefined ? {} : { model: op.model });
              remaining.push({ word: op.word, model: op.model });
            }
            // reading in between must not change the outcome (lazy rebuilds)
            if (op.probe) sp.check(op.word);
          }
          const fresh = mini(AFF, dic);
          for (const r of remaining) fresh.add(r.word, r.model === undefined ? {} : { model: r.model });
          const expected = Object.fromEntries(probes.map((p) => [p, fresh.check(p)]));
          expect(wrongVerdicts(sp, expected)).toEqual([]);
          expect(probes.filter((p) => sp.isForbidden(p) !== fresh.isForbidden(p))).toEqual([]);
          expect(sp.store.hasSpace).toBe(fresh.store.hasSpace);
          expect(sp.suggest('alpah')).toEqual(fresh.suggest('alpah'));
          expect(sp.forcedCase('gitedit')).toBe(fresh.forcedCase('gitedit'));
        },
      ),
      { numRuns: 300, seed: 15 },
    );
  });
});

describe('runtime words at scale (real dictionaries)', () => {
  /** Project-dictionary-like words: lowercase, capitalised, mixed case (hidden homonyms) and all caps. */
  const projectWords = (n: number, prefix: string) =>
    Array.from(
      { length: n },
      (_, i) => [`${prefix}wort${i}`, `${prefix[0]!.toUpperCase()}${prefix.slice(1)}wort${i}`, `${prefix}Wort${i}`, `${prefix.toUpperCase()}W${i}`][i % 4]!,
    );

  it('removing thousands of words one at a time is not quadratic (a repository switch, FR-CHECK-15)', async () => {
    await requireDictionaries(['en-US', 'de-DE']);
    for (const lang of ['en-US', 'de-DE']) {
      const { aff, dic } = await readDictionary(lang);
      const sp = createSpeller(decodeDictionary(aff, dic), { lang });
      const personal = projectWords(500, 'personal');
      const project = projectWords(3000, 'projekt');
      for (const w of personal) sp.add(w);
      for (const w of project) sp.add(w, { model: lang === 'en-US' ? 'house' : 'Haus' });
      expect(project.every((w) => sp.check(w))).toBe(true);
      const t = performance.now();
      for (const w of project) sp.remove(w);
      expect(sp.check(project[0]!)).toBe(false);
      const ms = performance.now() - t;
      expect({ lang, slow: ms > 250 ? `${ms.toFixed(0)} ms` : null }).toEqual({ lang, slow: null });
      expect(project.filter((w) => sp.check(w))).toEqual([]);
      expect(personal.filter((w) => !sp.check(w))).toEqual([]);
      expect(sp.check(lang === 'en-US' ? 'house' : 'Haus')).toBe(true);
    }
  }, 120_000);
});

describe('case-fix suggestions (the edit and n-gram phases: suggest.test.ts)', () => {
  const sp = mini('SFX S Y 1\nSFX S 0 s .\nNOSUGGEST N\nFORBIDDENWORD F', [
    'GitHub',
    'Wednesday/S',
    'iPhone',
    'Polish',
    'polish',
    'NASA',
    'Rudeword/N',
    'hello',
  ]);

  it('suggests the dictionary casing', () => {
    expect(sp.suggest('github')).toEqual(['GitHub']);
    expect(sp.suggest('Github')).toEqual(['GitHub']);
    expect(sp.suggest('wednesday')).toEqual(['Wednesday']);
    expect(sp.suggest('wednesdays')).toEqual(['Wednesdays', 'Wednesday']); // the case fix first, then edits
    expect(sp.suggest('iphone')).toEqual(['iPhone']);
    expect(sp.suggest('nasa')).toEqual(['NASA']);
    expect(sp.suggest('hELLO')).toEqual(['hello', 'Hello']);
    expect(sp.suggest('HeLLO')).toEqual(['Hello', 'hello']);
    expect(sp.suggest('github.')).toEqual(['GitHub.']);
  });

  it('never suggests NOSUGGEST words, nothing for correct or unknown words, honours max', () => {
    expect(sp.suggest('rudeword')).toEqual([]);
    expect(sp.suggest('hello')).toEqual([]);
    expect(sp.suggest('qwrtzp')).toEqual([]);
    expect(sp.suggest('github', { max: 0 })).toEqual([]);
    expect(sp.suggest('hELLO', { max: 1 })).toEqual(['hello']);
  });

  it('forcedCase: exactly one correct case variant', () => {
    expect(sp.forcedCase('github')).toBe('GitHub');
    expect(sp.forcedCase('Iphone')).toBe('iPhone');
    expect(sp.forcedCase('GitHub')).toBeNull(); // correct
    expect(sp.forcedCase('pOLISH')).toBeNull(); // Polish and polish
    expect(sp.forcedCase('qwrtzp')).toBeNull();
    expect(sp.forcedCase('')).toBeNull();
  });
});

describe('createSpellerSet (several languages)', () => {
  const en = mini('SFX S Y 1\nSFX S 0 s .', ['house/S', 'GitHub'], 'en-US');
  const de = mini('SFX S Y 1\nSFX S 0 er .', ['Haus/S', 'Github'], 'de-DE');
  const set = createSpellerSet([en, de]);

  it('accepts a word when any speller accepts it', () => {
    expect(wrongVerdicts(set, { houses: true, Hauser: true, Haus: true, hauses: false })).toEqual([]);
    expect(set.lang).toBe('en-US+de-DE');
    expect(set.breakPatterns).toEqual(['-', '^-', '-$']);
  });

  it('merges suggestions rank by rank (case fixes first) and finds no unique forced case when they disagree', () => {
    expect(set.suggest('haus')).toEqual(['Haus', 'house', 'houses']);
    expect(set.suggest('github')).toEqual(['GitHub', 'Github']);
    expect(set.forcedCase('github')).toBeNull();
    expect(set.forcedCase('haus')).toBe('Haus');
  });

  it('adds and removes words in every speller', () => {
    set.add('Kubernetes');
    expect(en.check('Kubernetes') && de.check('Kubernetes')).toBe(true);
    set.remove('Kubernetes');
    expect(set.check('Kubernetes')).toBe(false);
  });

  it('a set of one is that speller; an empty set accepts nothing', () => {
    expect(createSpellerSet([en])).toBe(en);
    const none = createSpellerSet([]);
    expect(none.check('house')).toBe(false);
    expect(none.suggest('house')).toEqual([]);
    expect(none.forcedCase('house')).toBeNull();
    expect(none.isForbidden('house')).toBe(false);
  });
});
