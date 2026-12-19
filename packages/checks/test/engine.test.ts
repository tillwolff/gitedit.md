import { describe, expect, it } from 'vitest';
import { createSpeller, type Speller } from '@gitedit/spell';
import { checkPage, createSpellingEngine } from '../src/index';
import { ctxOf, only } from './helpers';

/**
 * `createSpellingEngine` (CONTRACTS 3.6, FR-CHECK-12..15): catalogue fallbacks, speller sets, runtime words and
 * caches, over small inline dictionaries (the real ones are exercised in real-dictionaries.test.ts).
 */

function mini(lang: string, words: readonly string[], wordChars = ''): Speller {
  const aff = `SET UTF-8\n${wordChars ? `WORDCHARS ${wordChars}\n` : ''}`;
  return createSpeller({ aff, dic: `${words.length}\n${words.join('\n')}\n` }, { lang });
}

/** A speller that counts calls (to observe the engine's caches) and remembers runtime words. */
function counted(s: Speller) {
  const calls = { check: 0, suggest: 0, forcedCase: 0, add: [] as string[], remove: [] as string[] };
  const speller: Speller = {
    lang: s.lang,
    wordChars: s.wordChars,
    breakPatterns: s.breakPatterns,
    check: (w) => (calls.check++, s.check(w)),
    suggest: (w, o) => (calls.suggest++, s.suggest(w, o)),
    add: (w, o) => (calls.add.push(w), s.add(w, o)),
    remove: (w) => (calls.remove.push(w), s.remove(w)),
    isForbidden: (w) => s.isForbidden(w),
    forcedCase: (w) => (calls.forcedCase++, s.forcedCase(w)),
  };
  return { speller, calls };
}

function setup(o: { projectWords?: ReadonlyMap<string, readonly string[]>; personalWords?: readonly string[]; defaultLanguages?: readonly string[] } = {}) {
  const en = counted(mini('en-US', ['house', 'door', 'GitHub', 'the']));
  const de = counted(mini('de-DE', ['Haus', 'Tür', 'die', 'usw.'], 'ß-.'));
  const ch = counted(mini('de-CH', ['Strasse'], 'ß-.'));
  const loads: string[] = [];
  const installed: Record<string, Speller> = { 'en-US': en.speller, 'de-DE': de.speller, 'de-CH': ch.speller };
  const engine = createSpellingEngine({
    load: (lang) => {
      loads.push(lang);
      if (lang === 'fr') throw new Error('broken file');
      return installed[lang] ?? null;
    },
    ...o,
  });
  return { engine, en, de, ch, loads };
}

describe('createSpellingEngine', () => {
  it('resolves page languages through the catalogue and loads each dictionary once', () => {
    const { engine, loads } = setup();
    expect(engine.resolve('de')).toBe('de-DE');
    expect(engine.resolve('de_ch')).toBe('de-CH');
    // Liechtenstein writes Swiss German.
    expect(engine.resolve('de-LI')).toBe('de-CH');
    expect(engine.resolve('de-Latn-CH')).toBe('de-CH');
    expect(engine.resolve('de-AT')).toBe('de-AT');
    expect(engine.resolve('EN')).toBe('en-US');
    expect(engine.resolve('')).toBeNull();
    expect(engine.resolve('not a tag')).toBeNull();
    const d = engine.forLanguage('de')!;
    expect(d.lang).toBe('de-DE');
    expect(d.langs).toEqual(['de-DE']);
    expect(d.wordChars).toBe('ß-.');
    expect(engine.forLanguage('de-DE')).toBe(d);
    expect(engine.forLanguage('de_de')).toBe(d);
    expect(engine.forLanguage('de-CH')!.lang).toBe('de-CH');
    expect(loads).toEqual(['de-DE', 'de-CH']);
  });

  it('spells Swiss German with ss where its dictionary has ß, and never suggests ß (also in a speller set)', () => {
    const words = ['Straße', 'groß', 'Schlossstraße', 'Grüße', 'Kuss', 'Straßenbahn'];
    const ch = counted(
      createSpeller({ aff: 'SET UTF-8\nTRY esanrtolßbhgkucSG\nWORDCHARS ß-.\n', dic: `${words.length}\n${words.join('\n')}\n` }, { lang: 'de-CH' }),
    );
    const engine = createSpellingEngine({
      load: (lang) => (lang === 'de-CH' ? ch.speller : lang === 'en-US' ? mini('en-US', ['street']) : null),
      personalWords: ['Velo'],
    });
    const d = engine.forLanguage('de-LI')!;
    expect(d.lang).toBe('de-CH');
    for (const w of ['Strasse', 'gross', 'Gross', 'Schlossstrasse', 'Grüsse', 'Kuss', 'Straße', 'groß', 'GROSS', 'Velo'])
      expect([w, d.check(w)]).toEqual([w, true]);
    for (const w of ['Strase', 'Grosss', 'Schlosstrasse', 'Kus']) expect([w, d.check(w)]).toEqual([w, false]);
    expect(d.suggest('Strase', 3)).toEqual(['Strasse']);
    expect(d.suggest('Strassenbahnn', 3)).toEqual(['Strassenbahn']);
    expect(d.suggest('Strasse', 3)).toEqual([]);
    expect(d.forcedCase('strasse')).toBe('Strasse');
    expect(d.forcedCase('Strasse')).toBeNull();
    const both = engine.forLanguage('de-CH,en-US')!;
    expect([both.check('Strasse'), both.check('street'), both.check('Strase')]).toEqual([true, true, false]);
    expect(both.suggest('Strase', 3)).not.toContain('Straße');
    // Runtime words still go to the dictionary itself.
    expect(ch.calls.add).toEqual(['Velo']);
  });

  it('gives null for a missing or failing dictionary and lists it as missing', () => {
    const { engine, loads } = setup();
    expect(engine.forLanguage('nl')).toBeNull();
    expect(engine.forLanguage('fr-FR')).toBeNull();
    expect(engine.forLanguage('nl')).toBeNull();
    expect(loads).toEqual(['nl', 'fr']);
    expect(engine.missing).toEqual(['fr', 'nl']);
    expect(engine.forLanguage('')).toBeNull();
  });

  it('looks up the languages a paragraph may be in without listing missing ones (F33)', () => {
    const { engine } = setup();
    expect(engine.installed('nl')).toBeNull();
    expect(engine.missing).toEqual([]);
    expect(engine.installed('de')).toBe(engine.forLanguage('de-DE'));
    // a language that was already missing stays listed
    expect(engine.forLanguage('nl')).toBeNull();
    expect(engine.installed('nl')).toBeNull();
    expect(engine.missing).toEqual(['nl']);
  });

  it('builds a speller set for a list of languages (Problem.data.lang), skipping missing ones', () => {
    const { engine } = setup();
    const both = engine.forLanguage('en-US,de-DE')!;
    expect(both.lang).toBe('en-US,de-DE');
    expect(both.langs).toEqual(['en-US', 'de-DE']);
    expect(both.check('door')).toBe(true);
    expect(both.check('Tür')).toBe(true);
    expect(both.check('Türr')).toBe(false);
    expect([...both.wordChars].sort().join('')).toBe([...'ß-.'].sort().join(''));
    expect(engine.forLanguage('en-US+de-DE+nl')!.lang).toBe('en-US,de-DE');
    expect(engine.forLanguage('nl,fr')).toBeNull();
  });

  it('caches verdicts, quick suggestions and forced case per dictionary and word', () => {
    const { engine, en } = setup();
    const d = engine.forLanguage('en')!;
    for (let i = 0; i < 3; i++) {
      expect(d.check('house')).toBe(true);
      expect(d.check('housee')).toBe(false);
      expect(d.forcedCase('github')).toBe('GitHub');
      expect(d.suggest('github', 3)).toEqual(['GitHub']);
    }
    expect(en.calls.check).toBe(2);
    expect(en.calls.forcedCase).toBe(1);
    expect(en.calls.suggest).toBe(1);
    // Full suggestions are never cached (they have a time budget) and ask for the n-gram phase.
    d.suggest('github', 3, { full: true });
    d.suggest('github', 3, { full: true });
    expect(en.calls.suggest).toBe(3);
    expect(d.suggest('github', 0)).toEqual([]);
  });

  it('adds personal and project words to the matching dictionaries with Hunspell casing', () => {
    const projectWords = new Map<string, readonly string[]>([
      ['*', ['Kubernetes']],
      ['de', ['Repository']],
      ['de-CH', ['Velo']],
      ['en-US', ['pull request']],
    ]);
    const { engine, en, de, ch } = setup({ projectWords, personalWords: ['gitedit'] });
    const e = engine.forLanguage('en-US')!;
    const d = engine.forLanguage('de-DE')!;
    const c = engine.forLanguage('de-CH')!;
    expect([e.check('Kubernetes'), e.check('KUBERNETES'), e.check('kubernetes')]).toEqual([true, true, false]);
    expect([e.check('gitedit'), e.check('Gitedit'), e.check('pull'), e.check('request'), e.check('Repository')]).toEqual([true, true, true, true, false]);
    expect([d.check('Repository'), d.check('Velo'), d.check('Kubernetes'), d.check('gitedit')]).toEqual([true, false, true, true]);
    expect([c.check('Repository'), c.check('Velo')]).toEqual([true, true]);
    expect(en.calls.add.sort()).toEqual(['Kubernetes', 'gitedit', 'pull', 'request']);
    expect(de.calls.add.sort()).toEqual(['Kubernetes', 'Repository', 'gitedit']);
    expect(ch.calls.add.sort()).toEqual(['Kubernetes', 'Repository', 'Velo', 'gitedit']);
  });

  it('updates runtime words in place (removing exactly what it added) and clears the caches', () => {
    const { engine, en } = setup({ personalWords: ['frobnicate', 'gitedit'] });
    const e = engine.forLanguage('en-US')!;
    expect(e.check('frobnicate')).toBe(true);
    expect(e.check('zorp')).toBe(false);
    engine.update({ personalWords: ['gitedit', 'zorp'] });
    expect(en.calls.remove).toEqual(['frobnicate']);
    expect(en.calls.add.sort()).toEqual(['frobnicate', 'gitedit', 'zorp']);
    expect(e.check('frobnicate')).toBe(false);
    expect(e.check('zorp')).toBe(true);
    engine.update({ projectWords: new Map([['en', ['blorb']]]) });
    expect(e.check('blorb')).toBe(true);
    // Default languages change without touching the words.
    engine.update({ defaultLanguages: ['de-DE', 'en-US'] });
    expect(engine.defaultLanguages).toEqual(['de-DE', 'en-US']);
    expect(e.check('blorb')).toBe(true);
  });

  it('keeps its caches when the worker passes the same word lists again (every run re-reads dictionary.txt)', () => {
    const { engine, en } = setup({ projectWords: new Map([['*', ['blorb']]]), personalWords: ['zorp'] });
    const e = engine.forLanguage('en-US')!;
    expect([e.check('blorb'), e.check('house'), e.check('housee')]).toEqual([true, true, false]);
    const checks = en.calls.check;
    engine.update({ projectWords: new Map([['*', ['blorb']]]), personalWords: ['zorp'] });
    expect([e.check('blorb'), e.check('house'), e.check('housee')]).toEqual([true, true, false]);
    expect(en.calls.check).toBe(checks);
    expect(en.calls.add.sort()).toEqual(['blorb', 'zorp']);
    expect(en.calls.remove).toEqual([]);
    // A changed list clears them.
    engine.update({ personalWords: [] });
    expect(e.check('zorp')).toBe(false);
    expect(en.calls.check).toBe(checks + 1);
  });

  it('does not walk the word lists again when it is handed the very same ones (R3-9)', () => {
    let walks = 0;
    class Counted extends Map<string, readonly string[]> {
      override [Symbol.iterator]() {
        walks++;
        return super[Symbol.iterator]();
      }
    }
    const project = new Counted([['*', ['blorb']]]);
    const personal = ['zorp'];
    const { engine, en } = setup({ projectWords: project, personalWords: personal });
    const e = engine.forLanguage('en-US')!;
    expect([e.check('blorb'), e.check('zorp')]).toEqual([true, true]);
    const walked = walks;
    expect(walked).toBeGreaterThan(0);
    // What the worker does before every check, the checks while typing included.
    engine.update({ defaultLanguages: ['en-US'], projectWords: project, personalWords: personal });
    engine.update({ defaultLanguages: ['de-DE', 'en-US'], personalWords: personal });
    expect(walks).toBe(walked);
    expect(engine.defaultLanguages).toEqual(['de-DE', 'en-US']);
    // Other lists are compared, and equal ones change nothing.
    engine.update({ projectWords: new Counted(project), personalWords: [...personal] });
    expect(walks).toBeGreaterThan(walked);
    expect(en.calls.add.sort()).toEqual(['blorb', 'zorp']);
    expect(en.calls.remove).toEqual([]);
  });

  it('forgets a dictionary so that a newly installed one loads, and disposes cleanly', () => {
    const installed: Record<string, Speller> = {};
    const nl = counted(mini('nl', ['huis']));
    const engine = createSpellingEngine({ load: (l) => installed[l] ?? null, personalWords: ['gitedit'] });
    expect(engine.forLanguage('nl')).toBeNull();
    installed['nl'] = nl.speller;
    expect(engine.forLanguage('nl')).toBeNull(); // still the remembered result
    engine.forget('nl-NL');
    expect(engine.missing).toEqual([]);
    const d = engine.forLanguage('nl')!;
    expect(d.check('huis')).toBe(true);
    expect(d.check('gitedit')).toBe(true);
    engine.forget();
    expect(nl.calls.remove).toEqual(['gitedit']);
    expect(engine.forLanguage('nl')!.check('gitedit')).toBe(true);
    engine.dispose();
    expect(nl.calls.remove).toEqual(['gitedit', 'gitedit']);
    expect(nl.speller.check('gitedit')).toBe(false);
    expect(engine.forLanguage('nl')).toBeNull();
  });

  it('works as CheckContext.spelling: page language fallback (de → de-DE) and the default languages', () => {
    const { engine } = setup({ defaultLanguages: ['en-US', 'de-DE'] });
    const ctx = ctxOf({ spelling: engine });
    const page = (text: string) => only(checkPage({ path: 'docs/a.md', text }, ctx), 'spelling/misspelled').map((p) => [p.data?.word, p.data?.lang]);
    expect(page('---\nlang: de\n---\n\nDie Tür usw. Türr.\n')).toEqual([['Türr', 'de-DE']]);
    expect(page('The door, die Tür, the hous.\n')).toEqual([['hous', 'en-US,de-DE']]);
    expect(only(checkPage({ path: 'docs/b.md', text: '---\nlang: nl\n---\n\nHuis.\n' }, ctx), 'spelling/dictionary-missing')).toHaveLength(1);
  });
});
