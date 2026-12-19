import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { checkPage, grammarInputsOf, grammarKey, grammarResults, parseChecksConfig, type GrammarChecker, type GrammarInput, type Problem } from '../src/index';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createBinaryModuleFromUrl, LocalLinter, type BinaryModule } from 'harper.js';
import { slimBinary } from 'harper.js/slimBinary';
import { createHarperGrammar, HARPER_RULES_OFF, harperMessage, harperRuleOff } from '../src/harper';
import { applyFix, covered, ctxOf } from './helpers';

/**
 * The grammar checker itself (FR-CHECK-22, D-56): Harper's WebAssembly binary, loaded from `harper.js` in Node. Loading
 * takes about a second, linting a sentence a few milliseconds.
 */

/**
 * Harper's slim binary, read from disk. harper.js's own Node loader opens `new URL(file).pathname`, which is
 * `/C:/…` on Windows and fails there; the app loads it with `fetch` in a worker, where this does not apply.
 */
function nodeBinary(): BinaryModule {
  const bytes = readFileSync(fileURLToPath(String(slimBinary.url)));
  return createBinaryModuleFromUrl(URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' })), 'slim');
}
const binary = nodeBinary();

let harper: GrammarChecker;
beforeAll(async () => {
  harper = await createHarperGrammar({ binary });
}, 60_000);
afterAll(async () => {
  await harper?.dispose();
});

const input = (text: string, o: Partial<GrammarInput> = {}): GrammarInput => ({ text, dialect: 'en-US', onlyIfEnglish: false, ...o });

async function lints(text: string, o: Partial<GrammarInput> = {}) {
  const i = input(text, o);
  return (await harper.lint([i])).get(grammarKey(i)) ?? [];
}

/** Checks a page end to end: grammar texts, Harper, `checkPage`; only grammar problems. */
async function checkMarkdown(text: string, defaults: readonly string[] = ['en-US']): Promise<Problem[]> {
  const config = parseChecksConfig(null).config;
  const inputs = grammarInputsOf({ path: 'docs/page.md', text }, config, defaults);
  const results = grammarResults(defaults, await harper.lint(inputs));
  return checkPage({ path: 'docs/page.md', text }, ctxOf({ grammar: results })).filter((p) => p.category === 'grammar');
}

describe('Harper', () => {
  it('finds common grammar mistakes, with suggestions', async () => {
    const found = await lints('This is an test. I has a apple.');
    expect(found.map((l) => [l.name, l.kind, 'This is an test. I has a apple.'.slice(l.from, l.to)])).toEqual([
      ['AnA', 'Miscellaneous', 'an'],
      ['PronounVerbAgreement', 'Agreement', 'has'],
      ['AnA', 'Miscellaneous', 'a'],
    ]);
    expect(found[0]!.suggestions).toEqual([{ kind: 'replace', text: 'a' }]);
    expect(found[1]!.message).toBe('The form of the verb must agree in grammatical number with the pronoun.');
  });

  it('leaves words to the spelling engine and repeated words to its rule', async () => {
    expect(await lints('We will meet tomorow at the the station.')).toEqual([]);
  });

  it('gives UTF-16 offsets, also after characters outside the BMP', async () => {
    const text = 'Ünïcödé 😀 and 𝒳 then an test here.';
    const [l] = await lints(text);
    expect(text.slice(l!.from, l!.to)).toBe('an');
  });

  it('does not report what technical documentation writes on purpose', async () => {
    // Each sentence gave a finding before the rule was turned off (HARPER_RULES_OFF).
    const sentences = [
      'Typing latency in the editor stays under 16 ms, and the file is 4 MB.',
      'The repo config folder is set with Ctrl+K and Ctrl S.',
      'You can open, commit, pull and push right away.',
      'Its file name ends in commit messages, and the results may be out of date.',
      'It handles case-insensitive file systems with a new line at the end.',
      'A cancelled or failed run goes back to the state it started from.',
      'Planners are pure functions, so they are easy to unit test.',
      'the list item starts in lower case',
      'The rulesets of the commit’s branch use roadmap items and a cleanup step.',
      'Saving takes a while, and the draft stays for 1-2 s, then it is written.',
    ];
    for (const s of sentences) expect([s, await lints(s)]).toEqual([s, []]);
    expect(harperRuleOff('ExpandTimeShorthands')).toBe(true);
    expect(harperRuleOff('AnA')).toBe(false);
  });

  it('checks a text with other languages only when it looks English', async () => {
    expect(await lints('Die Seite wird beim Speichern automatisch aktualisiert.', { onlyIfEnglish: true })).toEqual([]);
    expect(await lints('This is an test.', { onlyIfEnglish: true })).toHaveLength(1);
  });

  it('lints in every dialect', async () => {
    for (const dialect of ['en-US', 'en-GB', 'en-AU', 'en-CA', 'en-IN'] as const)
      expect((await lints('This is an test.', { dialect })).map((l) => l.name)).toEqual(['AnA']);
  });

  it('returns the same results for the same text and cancels between texts', async () => {
    const a = await lints('This is an test.');
    expect(await lints('This is an test.')).toEqual(a);
    const ac = new AbortController();
    ac.abort();
    await expect(harper.lint([input('Another text.')], ac.signal)).rejects.toSatisfy((e) => GitEditError.is(e, 'CANCELLED'));
  });

  it('turns off only rules that Harper has (a rule Harper renames would come back on)', async () => {
    const linter = new LocalLinter({ binary });
    try {
      const names = Object.keys(await linter.getLintConfig());
      expect(HARPER_RULES_OFF.filter((r) => !names.includes(r))).toEqual([]);
      expect(names.some((n) => n.startsWith('Expand'))).toBe(true);
    } finally {
      await linter.dispose();
    }
  });

  it('rejects INTERNAL when Harper cannot be loaded, and builds a failed linter again on the next call', async () => {
    const broken = { setup: () => Promise.reject(new Error('no WebAssembly')) } as unknown as BinaryModule;
    await expect(createHarperGrammar({ binary: broken })).rejects.toSatisfy(
      (e) => GitEditError.is(e, 'INTERNAL') && (e as Error).message === 'The grammar checker could not be loaded.',
    );

    // Loads, but every linter fails to build: each call tries again and says so in the app's words.
    let builds = 0;
    const half = new Proxy(binary, {
      get(target, key, receiver) {
        if (key === 'setup') return () => Promise.resolve();
        if (key === 'createLinter') {
          builds++;
          return () => Promise.reject(new Error('unreachable'));
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const checker = await createHarperGrammar({ binary: half });
    for (let i = 0; i < 2; i++)
      await expect(checker.lint([input('This is an test.')])).rejects.toSatisfy(
        (e) => GitEditError.is(e, 'INTERNAL') && (e as Error).message === 'The grammar checker could not be loaded.',
      );
    expect(builds).toBe(2);
    await checker.dispose();
  });

  it('turns inline code in messages into quotes', () => {
    expect(harperMessage('Did you mean `they’re`?\n Maybe   not.')).toBe('Did you mean “they’re”? Maybe not.');
  });
});

describe('grammar of a Markdown page', () => {
  it('reports at the source and fixes there', async () => {
    const text = '# Getting started\n\nRun `pnpm install` first. I has *a* apple and an test.\n\n- an item with a error\n';
    const problems = await checkMarkdown(text);
    expect(problems.map((p) => [p.rule, covered(text, p)])).toEqual([
      ['grammar/grammar', 'has'],
      ['grammar/grammar', 'a'],
      ['grammar/grammar', 'an'],
      ['grammar/grammar', 'a'],
    ]);
    expect(applyFix(text, problems[0]!)).toContain('I have *a* apple');
    expect(applyFix(text, problems[2]!)).toContain('apple and a test.');
    expect(applyFix(text, problems[3]!)).toContain('with an error');
  });

  it('checks nothing on German pages, and only English paragraphs on mixed ones', async () => {
    const german = 'Die Seite wird beim Speichern aktualisiert. Ein Fehler hier.\n';
    expect(await checkMarkdown(`---\nlang: de\n---\n${german}`)).toEqual([]);
    const mixed = `${german}\nThis is an test.\n`;
    expect((await checkMarkdown(mixed, ['de-DE', 'en-US'])).map((p) => covered(mixed, p))).toEqual(['an']);
  });
});
