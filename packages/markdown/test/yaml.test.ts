import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { YAMLParseError, isCollection, isMap, isPair, parse as libraryParse, parseAllDocuments, parseDocument, type YAMLError, type YAMLMap } from 'yaml';
import {
  FRONT_MATTER_YAML,
  MAX_DUPLICATE_KEY_ERRORS,
  MAX_YAML_ALIASES,
  MAX_YAML_DEPTH,
  MAX_YAML_DIRECTIVES,
  MAX_YAML_DIRECTIVES_IN_FORCE,
  MAX_YAML_ERRORS,
  MAX_YAML_KEY_LEVELS,
  REPOSITORY_YAML,
  checkYamlDocument,
  firstYamlError,
  pairWithKey,
  parse,
  parseFrontMatter,
  parseYamlDocument,
  parseYamlDocuments,
  readFrontMatter,
  readYamlValue,
  yamlDocumentValue,
} from '../src/index';
// For this package's own readers; other packages read with `readYamlValue`.
import { parseYamlValue } from '../src/yaml';

/**
 * The YAML reader for a repository's own texts (R3-14): the library's parser with its check for a key written twice
 * off, and that check made here in one walk. What it has to keep: the values and the errors of the library, for
 * every text.
 */

const QUIET = { prettyErrors: false, logLevel: 'error' } as const;
/** The library as the reader asks it to read (plain YAML 1.2), with its own check for a key written twice on. */
const PLAIN = { ...QUIET, resolveKnownTags: false, schema: 'core' } as const;
const plain = (e: YAMLError): string => `${e.code}@${e.pos.join(',')}: ${e.message}`;
const errorsOf = (text: string): string[] => parseYamlDocument(text, QUIET).errors.map(plain);
const libraryErrorsOf = (text: string): string[] => parseDocument(text, QUIET).errors.map(plain);
const first = (text: string): string | undefined => {
  const error = firstYamlError(parseYamlDocument(text, QUIET));
  return error && plain(error);
};
const TWICE = 'Map keys must be unique';

/** Milliseconds `run` takes. */
function time(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('a key written twice', () => {
  it('is the error of the parser, at that key', () => {
    for (const text of [
      'a: 1\nb: 2\na: 3',
      'x:\n  a: 1\n  a: 2',
      '- a: 1\n  a: 2',
      '{a: 1, b: 2, a: 3}',
      'a: 1\n"a": 2\n\'a\': 3',
      'a: 1\n? a\n: 2',
      'a: 1\n&k a: 2',
    ]) {
      expect([text, errorsOf(text)]).toEqual([text, libraryErrorsOf(text)]);
    }
    expect(errorsOf('a: 1\nb: 2\na: 3')).toEqual([`DUPLICATE_KEY@10,11: ${TWICE}`]);
    expect(errorsOf('a: 1\n"a": 2\n\'a\': 3')).toEqual([`DUPLICATE_KEY@5,6: ${TWICE}`, `DUPLICATE_KEY@12,13: ${TWICE}`]);
  });

  it('is two scalars of the same value in one mapping, as for the parser', () => {
    // The same number written in two ways, the same text quoted and plain, both ways to write no value.
    expect(errorsOf('1: a\n0x1: b')).toEqual(libraryErrorsOf('1: a\n0x1: b'));
    expect(errorsOf('1: a\n0x1: b')).toHaveLength(1);
    expect(errorsOf('null: a\n~: b')).toHaveLength(1);
    expect(errorsOf('0: a\n-0: b')).toEqual(libraryErrorsOf('0: a\n-0: b'));
    // Not the same: a number and its digits as text, a value that is not a number twice, two lists, the same key in
    // two mappings.
    for (const text of [
      '1: a\n"1": b',
      '.nan: a\n.nan: b',
      '[a]: 1\n[a]: 2',
      '{a: 1}: 1\n{a: 1}: 2',
      'x:\n  a: 1\ny:\n  a: 2',
      '- a: 1\n- a: 2',
      '[a: 1, a: 2]',
    ]) {
      expect([text, errorsOf(text)]).toEqual([text, []]);
      expect([text, libraryErrorsOf(text)]).toEqual([text, []]);
    }
  });

  it('is named at the key itself, where the parser names the end of the line before', () => {
    // After a key without a value, the parser's place for the next key is the line break before it.
    const text = 'x:\n  a: \n  a: 1';
    expect(libraryErrorsOf(text)).toEqual([`DUPLICATE_KEY@8,9: ${TWICE}`]);
    expect(errorsOf(text)).toEqual([`DUPLICATE_KEY@11,12: ${TWICE}`]);
    expect(parseFrontMatter(`---\n${text}\n---\n`)?.error).toEqual({ message: TWICE, line: 3 });
  });

  it('is found in every mapping of a text, in the order of the text', () => {
    const text = 'b: {x: 1, x: 2}\na:\n  - k: 1\n    k: 2\nb: 3\n';
    expect(errorsOf(text)).toEqual([`DUPLICATE_KEY@10,11: ${TWICE}`, `DUPLICATE_KEY@32,33: ${TWICE}`, `DUPLICATE_KEY@37,38: ${TWICE}`]);
    expect(errorsOf(text)).toEqual(libraryErrorsOf(text));
  });

  it('comes after the errors of the parser in the list, and first when the parser would have raised it first', () => {
    // A doubled key, then a mistake behind it.
    expect(errorsOf('a: 1\na: 2\nb: [')).toEqual([expect.stringMatching(/^BAD_INDENT@/), `DUPLICATE_KEY@5,6: ${TWICE}`]);
    expect(first('a: 1\na: 2\nb: [')).toBe(`DUPLICATE_KEY@5,6: ${TWICE}`);
    // A mistake, then a doubled key behind it.
    expect(first('b: "\\q"\na: 1\na: 2')).toMatch(/^BAD_DQ_ESCAPE@4,/);
    // A mistake inside the doubled key: the parser reads the key before it sees that it is there twice.
    expect(first('"a": 1\n"\\a": 2\n"\\q": 3\n"\\q": 4')).toMatch(/^BAD_DQ_ESCAPE@/);
    // In a flow mapping the parser reads the value as well: a mistake inside it comes first, one behind it does not.
    expect(first('{a: 1, a: "\\q"}')).toMatch(/^BAD_DQ_ESCAPE@/);
    expect(first('{a: 1, a: 2, b: "\\q"}')).toBe(`DUPLICATE_KEY@7,8: ${TWICE}`);
    expect(first('{a: 1, a: {b: 1, b: 2}}')).toBe(`DUPLICATE_KEY@17,18: ${TWICE}`);
    // A key without its value, there twice: the parser says so after it has seen that the key is there twice.
    expect(first('? a\na')).toBe(`DUPLICATE_KEY@4,5: ${TWICE}`);
    for (const text of [
      'a: 1\na: 2\nb: [',
      'b: "\\q"\na: 1\na: 2',
      '{a: 1, a: "\\q"}',
      '{a: 1, a: 2, b: "\\q"}',
      '{a: 1, a: {b: 1, b: 2}}',
      '? a\na',
      '{a: 1, a: 2',
      'x: {a: 1, "a": [}',
    ]) {
      expect([text, first(text)]).toEqual([text, libraryErrorsOf(text)[0]]);
    }
  });
});

describe('the reader and the library', () => {
  // Lines of keys and values that make doubled keys of every kind next to every other mistake.
  const KEY = fc.constantFrom(
    'a',
    'b',
    '"a"',
    "'b'",
    '1',
    '0x1',
    '1.0',
    'true',
    'null',
    '~',
    '.nan',
    '-0',
    '0',
    '"\\q"',
    '? a',
    '[a]',
    '{a: 1}',
    '*x',
    '&x a',
    '!!str 1',
    '',
  );
  const VALUE = fc.constantFrom(
    '1',
    'x',
    '',
    '&x 2',
    '*x',
    '[1, 2]',
    '{a: 1, a: 2}',
    '{a: 1, "a": [}',
    '{b: 1, a: "\\q", b: 2}',
    '"\\q"',
    '|',
    '[a: 1, a: 2]',
    '{? a, a}',
    '{a: 1, a: 2',
    '{a: {c: 1, c: 2}, a: 3}',
    '[',
    '*nope',
  );
  const LINE = fc.tuple(fc.constantFrom('', '', '  ', '    ', '- ', '  - ', ' '), KEY, VALUE).map(([indent, key, value]) => `${indent}${key}: ${value}`);
  const EXTRA = fc.constantFrom('---', '...', '# c', '', '  x', '- y', '{', ']', 'a', '? a', ': 1', '\t', '%YAML 1.1', '}');
  const TEXT = fc.array(fc.oneof({ weight: 6, arbitrary: LINE }, { weight: 1, arbitrary: EXTRA }), { maxLength: 10 }).map((lines) => lines.join('\n'));

  it('give the same value, or both refuse the text', { timeout: 60_000 }, () => {
    fc.assert(
      fc.property(TEXT, (text) => {
        // A value, an error of the parser, or what the library throws for an alias without its anchor: the reader
        // says the same of that alias, as an error with a place.
        const outcome = (read: () => unknown): unknown => {
          try {
            return { value: read() };
          } catch (e) {
            if (e instanceof YAMLParseError)
              return e.code === 'BAD_ALIAS' && e.message.startsWith('Unresolved alias') ? `ReferenceError: ${e.message}` : 'refused';
            return String(e);
          }
        };
        expect(outcome(() => parseYamlValue(text))).toEqual(outcome(() => libraryParse(text, PLAIN)));
      }),
      { numRuns: 3000 },
    );
  });

  it('find the same errors: every other error in the same order, and as many keys written twice', { timeout: 60_000 }, () => {
    fc.assert(
      fc.property(TEXT, (text) => {
        const theirs = parseDocument(text, QUIET).errors;
        const mine = parseYamlDocument(text, QUIET).errors;
        const others = (errors: readonly YAMLError[]): string[] => errors.filter((e) => e.code !== 'DUPLICATE_KEY').map(plain);
        expect(others(mine)).toEqual(others(theirs));
        expect(mine.length).toBe(theirs.length);
      }),
      { numRuns: 3000 },
    );
  });

  it('name the same first error for a text whose only mistakes are keys written twice', () => {
    let seen = 0;
    fc.assert(
      fc.property(TEXT, (text) => {
        const theirs = parseDocument(text, QUIET).errors;
        if (theirs.length === 0 || theirs.some((e) => e.code !== 'DUPLICATE_KEY')) return;
        seen++;
        const mine = firstYamlError(parseYamlDocument(text, QUIET));
        expect(mine?.code).toBe('DUPLICATE_KEY');
        // The same key: nothing but blanks between the two places (the parser's can be the line break before the key).
        const at = [theirs[0]!.pos[0], mine!.pos[0]].sort((a, b) => a - b);
        expect(text.slice(at[0], at[1])).toMatch(/^[ \n]*$/);
      }),
      { numRuns: 3000 },
    );
    expect(seen).toBeGreaterThan(30);
  });
});

describe('aliases', () => {
  // An anchor each: the library itself refuses a hundred uses of one anchor when it turns a text into values.
  const withAliases = (n: number): string => `${Array.from({ length: n }, (_, i) => `a${i}: &a${i} 1\nk${i}: *a${i}`).join('\n')}\n`;

  it(`are read up to ${MAX_YAML_ALIASES} in one text, and refused beyond that at the first of them`, () => {
    expect(errorsOf(withAliases(MAX_YAML_ALIASES))).toEqual([]);
    expect((parseYamlValue(withAliases(MAX_YAML_ALIASES)) as Record<string, unknown>)['k99']).toBe(1);
    expect(errorsOf(withAliases(MAX_YAML_ALIASES + 1))).toEqual(['RESOURCE_EXHAUSTION@14,15: The YAML text has more than 100 aliases (*name)']);
    expect(() => parseYamlValue(withAliases(101), {}, FRONT_MATTER_YAML)).toThrow('The front matter has more than 100 aliases (*name)');
    expect(readFrontMatter(`---\n${withAliases(101)}---\n`)).toMatchObject({ data: null, error: 'The front matter has more than 100 aliases (*name)' });
    expect(parseFrontMatter(`---\n${withAliases(101)}---\n`)).toMatchObject({
      data: null,
      error: { message: 'The front matter has more than 100 aliases (*name)', line: 2 },
    });
    expect(parse(`---\n${withAliases(101)}---\n`).frontMatter).toMatchObject({
      data: null,
      error: { message: 'The front matter has more than 100 aliases (*name)', line: 2 },
    });
  });

  it('are counted up to the limit the caller names', () => {
    expect(parseYamlDocument(withAliases(5), QUIET, { maxAliases: 4, subject: 'The example' }).errors.map(plain)).toEqual([
      'RESOURCE_EXHAUSTION@14,15: The example has more than 4 aliases (*name)',
    ]);
    expect(parseYamlDocument(withAliases(5000), QUIET, { maxAliases: Infinity }).errors).toEqual([]);
  });

  it('are named only when nothing else is wrong with the text', () => {
    const text = `${withAliases(101)}a0: 2\n`;
    expect(errorsOf(text).map((e) => e.split('@')[0])).toEqual(['DUPLICATE_KEY', 'RESOURCE_EXHAUSTION']);
    expect(first(text)).toMatch(/^DUPLICATE_KEY@/);
    expect(first(`${withAliases(101)}b: [`)).toMatch(/^BAD_INDENT@/);
  });

  it('are still limited in what they may stand for when the text is turned into values', () => {
    // Nine lists of nine times the list before: the library refuses to write them out.
    const laughs = `a0: &a0 [x, x]\n${Array.from({ length: 8 }, (_, i) => `a${i + 1}: &a${i + 1} [${`*a${i}, `.repeat(8)}*a${i}]`).join('\n')}\n`;
    expect(() => parseYamlValue(laughs, { maxAliasCount: 50 })).toThrow(/Excessive alias count/);
    expect(readFrontMatter(`---\n${laughs}---\n`)).toMatchObject({ data: null, error: expect.stringMatching(/Excessive alias count/) });
    // The place is the alias that is one too many, where the library named none.
    expect(parseFrontMatter(`---\n${laughs}---\n`)).toMatchObject({ data: null, error: { message: expect.stringMatching(/Excessive alias count/), line: 4 } });
    expect(readYamlValue(laughs)).toMatchObject({ ok: false, problem: { message: expect.stringMatching(/Excessive alias count/), pos: [132, 133] } });
  });

  // Values and aliases of them, nested, with few names so that a name is set again and used before it is set. `e` is
  // rare and not set at the start: an alias of it is often one without its anchor.
  const NAME = fc.oneof({ weight: 12, arbitrary: fc.constantFrom('a', 'b', 'c', 'd') }, { weight: 1, arbitrary: fc.constant('e') });
  const NODE: fc.Arbitrary<string> = fc.letrec<{ node: string }>((tie) => ({
    node: fc.oneof(
      { depthSize: 'small', maxDepth: 4 },
      { weight: 2, arbitrary: fc.constantFrom('1', 'x', '~') },
      { weight: 5, arbitrary: NAME.map((name) => `*${name}`) },
      { weight: 3, arbitrary: NAME.map((name) => `&${name} 1`) },
      {
        weight: 4,
        arbitrary: fc
          .tuple(fc.option(NAME, { nil: null }), fc.array(tie('node'), { maxLength: 4 }))
          .map(([name, items]) => `${name ? `&${name} ` : ''}[${items.join(', ')}]`),
      },
      {
        weight: 2,
        arbitrary: fc
          .tuple(fc.option(NAME, { nil: null }), fc.array(fc.tuple(fc.constantFrom('k', 'k', '? [1]', '*a', '&b q'), tie('node')), { maxLength: 3 }))
          .map(([name, pairs]) => `${name ? `&${name} ` : ''}{${pairs.map(([key, value], i) => `${key === 'k' ? `k${i}` : key}: ${value}`).join(', ')}}`),
      },
    ),
  })).node;
  // Every other name is set at the start, so that most aliases have their anchor.
  const ALIASED = fc
    .array(NODE, { minLength: 1, maxLength: 12 })
    .map((nodes) => ['s: [&a 1, &b [1], &c {k: 1}, &d []]', ...nodes.map((node, i) => `n${i}: ${node}`)].join('\n'));

  /** Whether a value contains itself. */
  const containsItself = (value: unknown, above: Set<unknown> = new Set()): boolean => {
    if (typeof value !== 'object' || value === null) return false;
    if (above.has(value)) return true;
    above.add(value);
    const inside = Object.values(value).some((v) => containsItself(v, above));
    above.delete(value);
    return inside;
  };

  it('are counted as the library counts them, for every limit, without its walk of the text for each of them', { timeout: 60_000 }, () => {
    fc.assert(
      fc.property(ALIASED, fc.constantFrom(1, 2, 3, 4, 6, 10, 20, 100), (text, maxAliasCount) => {
        const outcome = (read: () => unknown): { value: unknown } | string => {
          try {
            return { value: read() };
          } catch (e) {
            return (e as Error).message;
          }
        };
        const mine = outcome(() => parseYamlValue(text, { maxAliasCount }));
        const theirs = outcome(() => libraryParse(text, { ...PLAIN, maxAliasCount }));
        // The one difference: an alias inside the value it stands for, which the library makes a value that contains
        // itself of (unless a later key of the same mapping takes its place, or it refuses the text for something
        // behind that alias). Every value the reader does hand out is the library's, and none contains itself.
        if (mine === 'The YAML text has an alias (*name) inside the value it stands for') return;
        expect(mine).toEqual(theirs);
        expect(typeof mine !== 'string' && containsItself(mine.value)).toBe(false);
      }),
      { numRuns: 5000 },
    );
  });

  it('are refused inside the value they stand for, which the library makes a value that contains itself of', () => {
    const message = 'The front matter has an alias (*name) inside the value it stands for';
    for (const yaml of ['a: &a [*a]', 'a: &a {b: *a}', 'a: &a [1, {b: [*a]}]', 'a: &a\n  b: 1\n  c: *a'])
      expect([yaml, readFrontMatter(`---\n${yaml}\n---\n`)]).toEqual([yaml, expect.objectContaining({ data: null, error: message })]);
    expect(containsItself(libraryParse('a: &a [*a]', QUIET))).toBe(true);
    expect(parseFrontMatter('---\nt: 1\na: &a [*a]\n---\n')).toMatchObject({ data: null, error: { message, line: 2 } });
    expect(parse('---\nt: 1\na: &a [*a]\n---\n').frontMatter).toMatchObject({ data: null, error: { message, line: 2 } });
    // A name set again inside is another value: nothing contains itself.
    expect(readFrontMatter('---\na: &a [&a 1, *a]\n---\n')).toMatchObject({ data: { a: [1, 1] } });
    expect(readYamlValue('a: &a [*a]')).toEqual({
      ok: false,
      problem: { message: 'The YAML text has an alias (*name) inside the value it stands for', pos: [7, 8] },
    });
  });

  it('are refused past the limit also when a text checked for more is turned into values', () => {
    const doc = parseYamlDocument(withAliases(101), QUIET, { maxAliases: Infinity });
    expect(doc.errors).toEqual([]);
    expect(yamlDocumentValue(doc)).toMatchObject({ ok: false, problem: { message: 'The YAML text has more than 100 aliases (*name)' } });
    expect(yamlDocumentValue(parseYamlDocument(withAliases(100), QUIET))).toMatchObject({ ok: true, value: { k99: 1 } });
    // What the library says of an alias without its anchor, as a problem with its place and not as an error thrown.
    expect(() => libraryParse('a: *nope', QUIET)).toThrow('Unresolved alias (the anchor must be set before the alias): nope');
    expect(readYamlValue('a: *nope')).toEqual({
      ok: false,
      problem: { message: 'Unresolved alias (the anchor must be set before the alias): nope', pos: [3, 4] },
    });
    expect(parseFrontMatter('---\nt: 1\na: [*nope, *t]\n---\n')).toMatchObject({
      data: null,
      error: { message: expect.stringMatching(/^Unresolved alias .*: nope$/), line: 2 },
    });
    expect(readYamlValue('a: [')).toMatchObject({ ok: false, problem: { pos: [4, 5] } });
  });
});

describe('mappings and sequences inside one another (R3-14)', () => {
  // The library builds a document by calling itself for every level, and so does its token parser when it closes
  // them: a text nested thousands deep used up the stack, and in Node two such pages one after the other ended the
  // process (second review of pull request 160).
  const TOO_DEEP = `more than ${MAX_YAML_DEPTH} levels of mappings and sequences inside one another`;
  /** Where the 65th of the lines `a:`, each indented one more, has its `a`: behind 64 lines of 3 to 66 characters and 64 blanks. */
  const INDENTED = (64 * 63) / 2 + 3 * 64 + 64;
  /** Texts of `n` levels, and where level 65 starts in each. */
  const shapes: readonly (readonly [string, (n: number) => string, number])[] = [
    ['[[[a]]]', (n) => `${'['.repeat(n)}a${']'.repeat(n)}`, 64],
    ['{a: {a: 1}}', (n) => `${'{a: '.repeat(n)}1${'}'.repeat(n)}`, 4 * 64],
    ['- - - a', (n) => `${'- '.repeat(n)}a`, 2 * 64],
    ['- - - a and a line behind it', (n) => `${'- '.repeat(n)}a\nb`, 2 * 64],
    ['? ? ? a', (n) => `${'? '.repeat(n)}a`, 2 * 64],
    ['? ? ? a and its value', (n) => `${'? '.repeat(n)}a\n: b`, 2 * 64],
    ['? - ? - a', (n) => `${'? - '.repeat(Math.ceil(n / 2))}a`, 2 * 64],
    ['a: on lines indented one more each', (n) => Array.from({ length: n }, (_, i) => `${' '.repeat(i)}a:`).join('\n'), INDENTED],
    ['a: on such lines and a line behind them', (n) => `${Array.from({ length: n }, (_, i) => `${' '.repeat(i)}a:`).join('\n')}\nb: 1`, INDENTED],
    ['[[[ without an end', (n) => '['.repeat(n), 64],
  ];

  it.each(shapes)(`are read up to ${MAX_YAML_DEPTH} levels, and not at all beyond: %s`, (_name, make, at) => {
    // At the limit: the library's own answer, errors and values.
    const most = make(MAX_YAML_DEPTH);
    expect(errorsOf(most)).toEqual(libraryErrorsOf(most));
    const outcome = (read: () => unknown): unknown => {
      try {
        return { value: read() };
      } catch {
        return 'refused';
      }
    };
    // (Not turned into values by the library where the reader refuses the keys of the text: see the keys below.)
    const inKey = most.startsWith('?');
    expect(inKey || outcome(() => parseYamlValue(most))).toEqual(inKey || outcome(() => libraryParse(most, PLAIN)));
    // One level more, a few hundred and 100,000: one error at the place where the text passes the limit, an empty
    // document, and no time to speak of.
    for (const n of [MAX_YAML_DEPTH + 1, 300, 2000, 100_000]) {
      // The indented lines grow with the square of their number.
      if (n > 2000 && make(100).length > 2000) continue;
      const text = make(n);
      let doc = parseYamlDocument('', QUIET);
      expect(time(() => (doc = parseYamlDocument(text, QUIET)))).toBeLessThan(1000);
      expect([n, doc.errors.map(plain), doc.contents]).toEqual([n, [`RESOURCE_EXHAUSTION@${at},${at + 1}: The YAML text has ${TOO_DEEP}`], null]);
      expect([n, readYamlValue(text, {}, FRONT_MATTER_YAML)]).toEqual([
        n,
        { ok: false, problem: { message: `The front matter has ${TOO_DEEP}`, pos: [at, at + 1] } },
      ]);
      expect(parseYamlDocuments(text, QUIET).map((d) => d.errors.map((e) => e.code))).toEqual([['RESOURCE_EXHAUSTION']]);
    }
  });

  it('are counted over every document of a text, and a text with one that is too deep is not read', () => {
    const deep = '['.repeat(MAX_YAML_DEPTH + 1);
    expect(parseYamlDocuments(`a: 1\n---\n${deep}\n`, QUIET).map((d) => d.errors.map(plain))).toEqual([
      [`RESOURCE_EXHAUSTION@${9 + MAX_YAML_DEPTH},${10 + MAX_YAML_DEPTH}: The YAML text has ${TOO_DEEP}`],
    ]);
    expect(errorsOf(`a: 1\n---\n${deep}\n`)).toEqual([`RESOURCE_EXHAUSTION@${9 + MAX_YAML_DEPTH},${10 + MAX_YAML_DEPTH}: The YAML text has ${TOO_DEEP}`]);
    // Levels of one document are not those of the next, and a level that was closed is not counted again.
    const most = `${'['.repeat(MAX_YAML_DEPTH)}a${']'.repeat(MAX_YAML_DEPTH)}`;
    expect(parseYamlDocuments(`${most}\n---\n${most}\n---\n- ${most.slice(1, -1)}\n`, QUIET).map((d) => d.errors)).toEqual([[], [], []]);
    expect(errorsOf(`[${most.slice(1, -1)}, ${most.slice(1, -1)}, ${most.slice(1, -1)}]`)).toEqual([]);
    // A sequence that is the value of a key on the key's own column, and a key behind [ ]: each is a level.
    expect(errorsOf(`a:\n- ${most.slice(1, -1)}`)).toEqual([
      `RESOURCE_EXHAUSTION@${5 + MAX_YAML_DEPTH - 2},${5 + MAX_YAML_DEPTH - 1}: The YAML text has ${TOO_DEEP}`,
    ]);
    expect(errorsOf(`${most}: 1`)).toEqual([`RESOURCE_EXHAUSTION@${MAX_YAML_DEPTH - 1},${MAX_YAML_DEPTH}: The YAML text has ${TOO_DEEP}`]);
  });

  it('keeps the lines, the tokens and the errors of the library for a text that is not too deep', () => {
    const text = 'a:\n  - b\n  - [c, {d: e}]\nf: |\n  g\n  h\n# i\n';
    const counted: number[] = [];
    const doc = parseYamlDocument(text, { ...QUIET, keepSourceTokens: true, lineCounter: { addNewLine: (offset: number) => counted.push(offset) } as never });
    const theirs: number[] = [];
    const library = parseDocument(text, { ...QUIET, keepSourceTokens: true, lineCounter: { addNewLine: (offset: number) => theirs.push(offset) } as never });
    expect(counted).toEqual(theirs);
    expect(counted).toEqual([0, 3, 9, 25, 30, 34, 38, 42]);
    expect(String(doc)).toBe(String(library));
    expect(JSON.stringify(doc.contents?.srcToken)).toBe(JSON.stringify(library.contents?.srcToken));
    // A second document is the library's error of the first, with the library's message.
    expect(errorsOf('a: 1\n---\nb: 2\n')).toEqual(libraryErrorsOf('a: 1\n---\nb: 2\n'));
    expect(errorsOf('a: 1\n---\nb: 2\n')).toHaveLength(1);
    // The messages are never rewritten with line and column, whatever the caller asks for.
    expect(parseYamlDocument('a: [', {}).errors.map((e) => e.message)).toEqual(parseDocument('a: [', QUIET).errors.map((e) => e.message));
  });

  it('ends with an error for two pages that are nested hundreds of levels, one after the other', () => {
    // The two pages of the review: in Node the second one ended the process inside the library.
    const page = (n: number): string => `---\n? ${'['.repeat(n)}a${']'.repeat(n)}\n---\n# T\n`;
    for (const n of [800, 1600, 850, 3900]) {
      expect([n, readFrontMatter(page(n))]).toEqual([n, expect.objectContaining({ data: null, error: `The front matter has ${TOO_DEEP}` })]);
      expect(parseFrontMatter(page(n))).toMatchObject({
        data: null,
        rootKind: 'other',
        entries: [],
        error: { message: `The front matter has ${TOO_DEEP}`, line: 1 },
      });
      expect(parse(page(n)).frontMatter).toMatchObject({ data: null, error: { message: `The front matter has ${TOO_DEEP}`, line: 1 } });
    }
  });

  it('refuses 64 KB of [ in the front matter of a page at once', () => {
    const text = `---\ntitle: T\nx: ${'['.repeat(64_000)}\n---\n# Heading\n`;
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(1000);
    expect(read).toMatchObject({ data: null, error: `The front matter has ${TOO_DEEP}` });
    let edited = parseFrontMatter('');
    expect(time(() => (edited = parseFrontMatter(text)))).toBeLessThan(1000);
    expect(edited?.error).toEqual({ message: `The front matter has ${TOO_DEEP}`, line: 2 });
    let page = parse('');
    expect(time(() => (page = parse(text)))).toBeLessThan(2000);
    expect(page.frontMatter?.error).toEqual({ message: `The front matter has ${TOO_DEEP}`, line: 2 });
  });
});

describe('a key that is a mapping or a sequence (R3-14)', () => {
  // The library prints such a key as YAML text to name the property: all of it, again for every such key inside
  // it, and with a list of every anchor before it (second review of pull request 160).
  const KEY_LEVELS = `a key with more than ${MAX_YAML_KEY_LEVELS} levels of mappings and sequences`;
  const KEY_ANCHORS = `a mapping or a sequence as a key behind more than ${MAX_YAML_ALIASES} anchors (&name)`;

  it(`is read with up to ${MAX_YAML_KEY_LEVELS} levels, as the library reads it`, () => {
    for (const text of [
      '? [a, b]\n: 1',
      '[a, b]: 1',
      '{a: 1}: x',
      '{{ title }}: x',
      '{{{ title }}}: x',
      '[[[[a]]]]: 1',
      '? - - - - a\n: 1',
      '{? {? {? {a: 1} : 2} : 3} : 4}: 5',
      '? a:\n    b:\n      c:\n        d\n: 1',
      'x: {[[[[a]]]]: {[[[[b]]]]: 1}}',
      '? [[[*x]]]\n: &x [[[[[[deep]]]]]]',
    ]) {
      const mine = readYamlValue(text);
      // (The last one has an alias before its anchor, which is refused for that.)
      expect([text, mine.ok ? mine.value : 'refused']).toEqual([text, text.includes('*x') ? 'refused' : libraryParse(text, PLAIN)]);
    }
    expect(readYamlValue('{{ title }}: x')).toEqual({ ok: true, value: { '{ ? { title } }': 'x' } });
  });

  it('is refused with more levels when the text is turned into values, at the key', () => {
    for (const [text, at] of [
      ['[[[[[a]]]]]: 1', 0],
      ['x: 1\n? - - - - - a\n: 1', 7],
      ['{{{{{a: 1}: 1}: 1}: 1}: 1}: 1', 0],
      ['- {x: {? [[[[{a: b}]]]] : 1}}', 9],
      // (The library has a mapping of `key: value` lines start behind its first key.)
      ['? a:\n    b:\n      c:\n        d: {}\n: 1', 3],
      ['? ? ? ? ? ? a', 2],
    ] as const) {
      expect([text, readYamlValue(text)]).toEqual([text, { ok: false, problem: { message: `The YAML text has ${KEY_LEVELS}`, pos: [at, at + 1] } }]);
      // Only parsed, such a text is the library's document: an example in a page may have any key.
      expect([text, errorsOf(text)]).toEqual([text, libraryErrorsOf(text)]);
    }
    const page = '---\ntitle: T\n? [[[[[a]]]]]\n: 1\n---\n# H\n';
    expect(readFrontMatter(page)).toMatchObject({ data: null, error: `The front matter has ${KEY_LEVELS}` });
    expect(parseFrontMatter(page)).toMatchObject({ data: null, error: { message: `The front matter has ${KEY_LEVELS}`, line: 2 } });
    expect(parse(page).frontMatter).toMatchObject({ data: null, error: { message: `The front matter has ${KEY_LEVELS}`, line: 2 } });
    // A value may be as deep as a text may be: only keys are printed.
    expect(readYamlValue(`a: ${'['.repeat(60)}${']'.repeat(60)}`).ok).toBe(true);
  });

  it(`is refused behind more than ${MAX_YAML_ALIASES} anchors`, () => {
    const anchors = (n: number): string => Array.from({ length: n }, (_, i) => `a${i}: &a${i} 1\n`).join('');
    const most = `${anchors(MAX_YAML_ALIASES)}[b]: 1\n`;
    expect(readYamlValue(most)).toEqual({ ok: true, value: libraryParse(most, PLAIN) });
    const more = `${anchors(MAX_YAML_ALIASES + 1)}[b]: 1\n`;
    expect(readYamlValue(more, {}, FRONT_MATTER_YAML)).toEqual({
      ok: false,
      problem: { message: `The front matter has ${KEY_ANCHORS}`, pos: [more.length - 7, more.length - 6] },
    });
    // Anchors behind the key, and any number of anchors without such a key, cost nothing.
    const behind = `[b]: 1\n${anchors(500)}`;
    expect(readYamlValue(behind)).toEqual({ ok: true, value: libraryParse(behind, PLAIN) });
    // An anchor inside the key itself is not one before it.
    const inside = `${anchors(MAX_YAML_ALIASES)}? [&k b]\n: 1\n`;
    expect(readYamlValue(inside)).toEqual({ ok: true, value: libraryParse(inside, PLAIN) });
  });

  // Texts of mappings and sequences in which every key and value is one of them again, short and deep, with anchors
  // and aliases: what the reader hands out is the library's value, and it refuses what the two limits say.
  const NESTED: fc.Arbitrary<string> = fc.letrec<{ node: string; seq: string; map: string; deep: string }>((tie) => ({
    node: fc.oneof({ depthSize: 'small' }, fc.constantFrom('a', '1', '&x b', '*x', '[]', '{}'), tie('seq'), tie('map'), tie('deep')),
    seq: fc.array(tie('node'), { maxLength: 3 }).map((items) => `[${items.join(', ')}]`),
    map: fc
      .array(fc.tuple(fc.oneof(fc.constantFrom('a', 'b', '&x c'), tie('seq'), tie('map'), tie('deep')), tie('node')), { maxLength: 3 })
      .map((pairs) => `{${pairs.map(([key, value]) => `? ${key} : ${value}`).join(', ')}}`),
    deep: fc
      .tuple(fc.constantFrom(['[', ']'], ['{? ', '}'], ['{a: ', '}'], ['[{? [', ']}]']), fc.integer({ min: 1, max: 24 }), tie('node'))
      .map(([[open, close], n, inner]) => `${open!.repeat(n)}${inner}${close!.repeat(n)}`),
  })).node;
  const TEXT = fc.tuple(fc.constantFrom('', '- ', 'k: ', '? ', '- - ? '), NESTED).map(([start, nested]) => `${start}${nested}`);

  /** The levels of a document of the library, and whether a key of it is a mapping or sequence with more than four. */
  const measure = (node: unknown): { levels: number; tallKey: boolean } => {
    if (isPair(node)) {
      const key = measure(node.key);
      const value = measure(node.value);
      return {
        levels: Math.max(key.levels, value.levels),
        tallKey: key.tallKey || value.tallKey || (isCollection(node.key) && key.levels > MAX_YAML_KEY_LEVELS),
      };
    }
    if (!isCollection(node)) return { levels: 0, tallKey: false };
    const items = node.items.map(measure);
    return { levels: 1 + Math.max(0, ...items.map((item) => item.levels)), tallKey: items.some((item) => item.tallKey) };
  };

  it('is read as the library reads it, or refused for its levels, in every text of them', { timeout: 60_000 }, () => {
    const seen = { value: 0, deep: 0, key: 0, other: 0 };
    fc.assert(
      fc.property(TEXT, (text) => {
        const library = parseDocument(text, { ...PLAIN, uniqueKeys: false });
        const measured = measure(library.contents);
        const mine = readYamlValue(text);
        const said = mine.ok ? 'a value' : mine.problem.message;
        const outcome = measured.levels > MAX_YAML_DEPTH ? 'deep' : said === `The YAML text has ${KEY_LEVELS}` ? 'key' : mine.ok ? 'value' : 'other';
        seen[outcome]++;
        const theirs = (): unknown => {
          try {
            return libraryParse(text, PLAIN);
          } catch {
            return 'refused';
          }
        };
        const errors = (doc: { errors: YAMLError[] }): string[] => doc.errors.map(plain).sort();
        // What the reader said or handed out, and what it has to be for this text.
        const held: Record<typeof outcome, () => readonly [unknown, unknown]> = {
          deep: () => [said, `The YAML text has more than ${MAX_YAML_DEPTH} levels of mappings and sequences inside one another`],
          key: () => [measured.tallKey, true],
          // Its aliases: without an anchor or used too often, as the library says, or inside the value they stand for.
          other: () => [theirs() === 'refused' || said.includes('inside the value it stands for'), true],
          value: () => [
            [measured.tallKey, mine.ok && mine.value],
            [false, theirs()],
          ],
        };
        const [got, wanted] = held[outcome]();
        expect([text, outcome, got]).toEqual([text, outcome, wanted]);
        // The same errors as the library for a text that is not too deep (none but a key written twice, which the
        // reader lists in the order of the text).
        const deep = outcome === 'deep';
        expect([text, deep || errors(parseYamlDocument(text, QUIET))]).toEqual([text, deep || errors(parseDocument(text, PLAIN))]);
      }),
      { numRuns: 4000 },
    );
    // Every outcome was there.
    expect([seen.value > 500, seen.deep > 20, seen.key > 100, seen.other > 20]).toEqual([true, true, true, true]);
  });

  // Keys inside keys, written in the five ways of the review. Before: 600 characters of the first took 2 s in each
  // reader, 1 KB 17 s, 2 KB did not end.
  const inKeys: readonly (readonly [string, (n: number) => string])[] = [
    ['? ? ? a', (n) => `${'? '.repeat(n)}a`],
    ['? {{{a}}}', (n) => `? ${'{'.repeat(n)}a${'}'.repeat(n)}`],
    ['{{{a: 1}: 1}: 1}', (n) => `${'{'.repeat(n)}a: 1${'}: 1'.repeat(n - 1)}}`],
    ['? - ? - ? - a', (n) => `${'? - '.repeat(Math.ceil(n / 2))}a`],
    ['[[[a]: 1]: 1]: 1', (n) => `${'['.repeat(n)}a${']: 1'.repeat(n)}`],
  ];

  it.each(inKeys)('is refused at once when keys stand inside keys: %s', { timeout: 60_000 }, (_name, make) => {
    // As deep as a text may be, on every line of 64 KB (the library took 10 to 25 ms for each such line), and a
    // text of 300 and of 1,000 levels on one line.
    const line = make(60);
    const lines = `${line}\n`.repeat(Math.ceil(64_000 / (line.length + 1)));
    for (const yaml of [`x: 1\n- ${lines}`, `x: 1\n${lines}`, make(300), make(1000)]) {
      const text = `---\n${yaml}\n---\n# Heading\n`;
      let read = readFrontMatter('');
      expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(1500);
      expect([read.data, read.error !== undefined]).toEqual([null, true]);
      let edited = parseFrontMatter('');
      expect(time(() => (edited = parseFrontMatter(text)))).toBeLessThan(1500);
      expect([edited?.data, edited?.error !== undefined]).toEqual([null, true]);
      let page = parse('');
      expect(time(() => (page = parse(text)))).toBeLessThan(2500);
      expect([page.frontMatter?.data, page.frontMatter?.error !== undefined]).toEqual([null, true]);
    }
    expect(readYamlValue(line).ok).toBe(false);
    expect(readYamlValue(make(300), {}, FRONT_MATTER_YAML)).toMatchObject({
      ok: false,
      problem: { message: expect.stringContaining('levels of mappings and sequences') },
    });
  });

  it(`reads 64 KB of keys with ${MAX_YAML_KEY_LEVELS} levels at once`, () => {
    // What the limit leaves: every value is printed once for each such key it stands in. Measured: 0.25 s.
    for (const line of ['? ? ? ? a\n', '{{{{a: 1}: 1}: 1}: 1}: 1\n', '? [[[[a, b, c]]]]\n']) {
      const text = line.repeat(Math.ceil(64_000 / line.length));
      let read = readYamlValue('');
      expect(time(() => (read = readYamlValue(text)))).toBeLessThan(2500);
      expect([line, read.ok]).toEqual([line, true]);
    }
  });

  it('refuses half a megabyte of anchored sequences as keys at once', { timeout: 60_000 }, () => {
    // Before: the list of all anchors so far was made again for every such key, 3 s for a quarter megabyte and
    // 11 s for a half. Measured now: 1 s, the parser's.
    const text = '&a [b]: 1\n'.repeat(51_200);
    let read = readYamlValue('');
    expect(time(() => (read = readYamlValue(text, {}, FRONT_MATTER_YAML)))).toBeLessThan(5000);
    expect(read).toMatchObject({ ok: false, problem: { message: `The front matter has ${KEY_ANCHORS}`, pos: [1013, 1014] } });
  });
});

describe('plain YAML 1.2', () => {
  // The library resolves `!!omap`, `!!set`, `!!pairs`, `!!binary` and `!!timestamp` in every schema, and a `%YAML 1.1`
  // line selects the schema with merge keys: `!!omap` holds every key against all keys before it, `<<` copies.
  it('reads the tags of YAML 1.1 as the sequence, mapping or text they are written as', () => {
    expect(parseYamlValue('x: !!omap\n  - a: 1\n  - b: 2\n  - a: 3')).toEqual({ x: [{ a: 1 }, { b: 2 }, { a: 3 }] });
    expect(parseYamlValue('x: !!set {a, b}')).toEqual({ x: { a: null, b: null } });
    expect(parseYamlValue('x: !!pairs [a: 1, a: 2]')).toEqual({ x: [{ a: 1 }, { a: 2 }] });
    expect(parseYamlValue('x: !!binary aGk=\ny: !!timestamp 2026-12-18')).toEqual({ x: 'aGk=', y: '2026-12-18' });
    expect(parseYamlDocument('x: !!omap\n  - a: 1', QUIET)).toMatchObject({ errors: [], warnings: [{ code: 'TAG_RESOLVE_FAILED' }] });
    // The tags of YAML 1.2 are read as before.
    expect(parseYamlValue('x: !!str 1\ny: !!int "2"\nz: !!float "3.5"')).toEqual({ x: '1', y: 2, z: 3.5 });
    expect(readFrontMatter('---\ntags: !!set {a, b}\ntitle: T\n---\n')).toMatchObject({ data: { tags: { a: null, b: null }, title: 'T' } });
  });

  it('reads a text that names YAML 1.1 in the same way', () => {
    const text = '%YAML 1.1\n---\nbase: &b {a: 1}\nx: {<<: *b, c: 2}\ny: yes\nz: 0o14';
    expect(parseYamlValue(text)).toEqual({ base: { a: 1 }, x: { '<<': { a: 1 }, c: 2 }, y: 'yes', z: 12 });
    expect(libraryParse(text, QUIET)).toEqual({ base: { a: 1 }, x: { a: 1, c: 2 }, true: true, z: '0o14' });
    expect(parseYamlDocuments(text, QUIET).map((doc) => doc.schema.name)).toEqual(['core']);
  });

  it('reads 512 KB of !!omap entries at once', { timeout: 60_000 }, () => {
    // Before: 2 s for 256 KB, 4.8 s for 384 KB. Measured now: 0.65 s for the values, 1.1 s for the page.
    const lines: string[] = [];
    for (let i = 0, size = 0; size < 512_000; i++) size += lines.push(`  - k${i.toString(36)}:`) && lines[i]!.length + 1;
    const text = `x: !!omap\n${lines.join('\n')}`;
    let value: unknown;
    expect(time(() => (value = parseYamlValue(text)))).toBeLessThan(4000);
    expect((value as { x: unknown[] }).x).toHaveLength(lines.length);
    let page = parse('');
    expect(time(() => (page = parse(`---\n${text}\n---\n# T\n`)))).toBeLessThan(5000);
    expect(page.frontMatter?.error).toBeUndefined();
  });
});

describe('the parts of the reader', () => {
  it('finds a pair by its key in one step, the first one of a key written twice', () => {
    const doc = parseYamlDocument('a: 1\nb: 2\na: 3\n1: x\n"1": y\n', QUIET);
    const map = doc.contents as YAMLMap;
    expect(isMap(map)).toBe(true);
    expect(String(pairWithKey(map, 'a')?.value)).toBe('1');
    expect(String(pairWithKey(map, 1)?.value)).toBe('x');
    expect(String(pairWithKey(map, '1')?.value)).toBe('y');
    expect(pairWithKey(map, 'c')).toBeUndefined();
    // A mapping that was never checked is indexed when it is first asked.
    const unchecked = parseDocument('k: v\n').contents as YAMLMap;
    expect(String(pairWithKey(unchecked, 'k')?.value)).toBe('v');
  });

  it('checks a document that another reader of the library made', () => {
    const doc = checkYamlDocument(parseDocument('a: 1\na: 2\n', { ...QUIET, uniqueKeys: false }));
    expect(doc.errors.map(plain)).toEqual([`DUPLICATE_KEY@5,6: ${TWICE}`]);
    expect(firstYamlError(doc)).toBe(doc.errors[0]);
    expect(firstYamlError(checkYamlDocument(parseDocument('a: 1\n', { ...QUIET, uniqueKeys: false })))).toBeUndefined();
  });

  it('reads every document of a stream, each with its own errors', () => {
    const docs = parseYamlDocuments('a: 1\na: 2\n---\nb: 1\n---\nc: 1\nc: 2\n', QUIET);
    expect(docs.map((doc) => doc.errors.map((e) => e.code))).toEqual([['DUPLICATE_KEY'], [], ['DUPLICATE_KEY']]);
    expect(parseYamlDocuments('', QUIET)).toEqual([]);
  });

  it('gives the value of one document and throws the first error of a text with more', () => {
    expect(parseYamlValue('a: [1, 2]\nb: {c: d}\n')).toEqual({ a: [1, 2], b: { c: 'd' } });
    expect(parseYamlValue('')).toBeNull();
    expect(() => parseYamlValue('a: 1\n---\nb: 2\n')).toThrow(/multiple documents/);
    let thrown: unknown;
    try {
      parseYamlValue('a: 1\nb: 2\na: 3\n');
    } catch (e) {
      thrown = e;
    }
    // The message without line and column, as the callers ask the library for it.
    expect(thrown).toBeInstanceOf(YAMLParseError);
    expect((thrown as YAMLParseError).message).toBe(TWICE);
    expect(() => libraryParse('a: 1\nb: 2\na: 3\n', QUIET)).toThrow(TWICE);
  });
});

describe('the errors and warnings of one text (R3-16)', () => {
  // The library makes an object for every mistake, with the call stack of the place that found it. A megabyte of
  // `k: [-,-,-,…` was 1.5 million of them: 13 s and more than 2 GB, which ends a worker.
  const TOO_MANY = `more than ${MAX_YAML_ERRORS} YAML errors and is not read to its end`;
  const MORE_WARNINGS = `more than ${MAX_YAML_ERRORS} YAML warnings; the others are not listed`;
  /** The library's own reading, as the reader asks for it but without a limit. */
  const UNLIMITED = { ...PLAIN, uniqueKeys: false } as const;
  const stops = (text: string): boolean => parseYamlDocument(text, QUIET).errors.some((e) => e.message.endsWith(TOO_MANY));

  it('is 100 of each', () => {
    expect(MAX_YAML_ERRORS).toBe(100);
  });

  // `n` mistakes of one kind: three errors for every `-,`, one for each of the others.
  const mistakes: readonly (readonly [string, (n: number) => string])[] = [
    ['in a sequence, which the composer raises', (n) => `k: [${'-,'.repeat(n)}\n`],
    ['in lines the lexer cannot read, for which the composer makes the error itself', (n) => `a: 1\n${']\n'.repeat(n)}`],
    ['in tabs that indent', (n) => `a:\n${'\t- b\n'.repeat(n)}`],
    ['in directives', (n) => `${'%TAG !\n'.repeat(n)}---\na: 1\n`],
    ['in the escapes of one text', (n) => `a: "${'\\q'.repeat(n)}"\n`],
    ['in tags, inside sequences in sequences', (n) => `- - - [${'!<!> a, '.repeat(n)}b]\n`],
  ];
  const libraryErrors = (text: string): YAMLError[] => parseDocument(text, UNLIMITED).errors;

  it.each(mistakes)('are the first hundred errors of the library and one that says so, for mistakes %s', (_name, make) => {
    // 2,000 of them: 6,000 errors without the limit for the first shape.
    const text = make(2000);
    const library = libraryErrors(text);
    expect(library.length).toBeGreaterThanOrEqual(2000);
    const doc = parseYamlDocument(text, QUIET);
    expect(doc.errors).toHaveLength(MAX_YAML_ERRORS + 1);
    expect(doc.errors.slice(0, MAX_YAML_ERRORS).map(plain)).toEqual(library.slice(0, MAX_YAML_ERRORS).map(plain));
    // The last one stands where the next error of the library starts.
    const next = library[MAX_YAML_ERRORS]!.pos[0];
    expect(plain(doc.errors[MAX_YAML_ERRORS]!)).toBe(`RESOURCE_EXHAUSTION@${next},${next + 1}: The YAML text has ${TOO_MANY}`);
    // Not read: no values, and the first error is the library's first.
    expect([doc.contents, doc.warnings]).toEqual([null, []]);
    expect(firstYamlError(doc)).toBe(doc.errors[0]);
    expect(readYamlValue(text)).toEqual({ ok: false, problem: { message: library[0]!.message, pos: library[0]!.pos } });
  });

  it.each(mistakes)('are every error of the library up to a hundred, for mistakes %s', (_name, make) => {
    // The most mistakes that are a hundred errors or fewer.
    let most = 1;
    while (most < MAX_YAML_ERRORS && libraryErrors(make(most + 1)).length <= MAX_YAML_ERRORS) most++;
    expect(libraryErrors(make(most + 1)).length).toBeGreaterThan(MAX_YAML_ERRORS);
    for (const n of [1, most]) {
      const text = make(n);
      const library = parseDocument(text, UNLIMITED);
      const doc = parseYamlDocument(text, QUIET);
      expect([n, doc.errors.map(plain)]).toEqual([n, library.errors.map(plain)]);
      expect([n, doc.contents === null]).toEqual([n, library.contents === null]);
    }
    // One mistake more is over the limit.
    expect([stops(make(most)), stops(make(most + 1))]).toEqual([false, true]);
  });

  it('names the front matter or the file that has them', () => {
    const text = `a: 1\n${']\n'.repeat(MAX_YAML_ERRORS + 1)}`;
    expect(parseYamlDocument(text, QUIET, FRONT_MATTER_YAML).errors.at(-1)?.message).toBe(`The front matter has ${TOO_MANY}`);
    expect(parseYamlDocument(text, QUIET, { subject: 'The file' }).errors.at(-1)?.message).toBe(`The file has ${TOO_MANY}`);
    // The page says its first error, as before. For the form it has no entries.
    const page = `---\n${text}---\n\n# Title\n`;
    const error = { message: libraryErrors(text)[0]!.message, line: 2 };
    expect(parse(page).frontMatter).toMatchObject({ data: null, error });
    expect(readFrontMatter(page)).toMatchObject({ data: null, error: error.message });
    expect(parseFrontMatter(page)).toMatchObject({ data: null, rootKind: 'other', entries: [], error });
  });

  it('does not look for a key written twice in a text that is not read to its end', () => {
    const twice = 'a: 1\na: 2\n';
    // Inside the limit the key comes first, as the parser raises it.
    expect(first(`${twice}${']\n'.repeat(MAX_YAML_ERRORS)}`)).toBe(`DUPLICATE_KEY@5,6: ${TWICE}`);
    const over = parseYamlDocument(`${twice}${']\n'.repeat(MAX_YAML_ERRORS + 1)}`, QUIET);
    expect(over.errors.map((e) => e.code).filter((code) => code === 'DUPLICATE_KEY')).toEqual([]);
    expect(firstYamlError(over)?.pos).toEqual([10, 11]);
  });

  it('counts the errors of every document of a stream, and gives one empty document for a stream with too many', () => {
    // Two errors in every document but the first.
    const stream = (docs: number): string => `a: 1\n${'--- ]\n- [\n'.repeat(docs)}`;
    const library = (docs: number) => parseAllDocuments(stream(docs), UNLIMITED) as unknown as ReturnType<typeof parseYamlDocuments>;
    const inside = parseYamlDocuments(stream(50), QUIET);
    expect(inside.map((doc) => doc.errors.map(plain))).toEqual(library(50).map((doc) => doc.errors.map(plain)));
    expect([inside.length, inside.flatMap((doc) => doc.errors).length]).toEqual([51, 100]);
    const over = parseYamlDocuments(stream(51), QUIET);
    expect(over).toHaveLength(1);
    expect(over[0]!.contents).toBeNull();
    const all = library(51).flatMap((doc) => doc.errors);
    expect(over[0]!.errors.slice(0, -1).map(plain)).toEqual(all.slice(0, MAX_YAML_ERRORS).map(plain));
    expect(over[0]!.errors.at(-1)?.message).toBe(`The YAML text has ${TOO_MANY}`);
    expect(over[0]!.errors.at(-1)?.pos[0]).toBe(all[MAX_YAML_ERRORS]!.pos[0]);
  });

  it('counts the errors of a second document, for which a text that may have one makes no objects', () => {
    const second = (n: number): string => `a: 1\n---\nk: [${'-,'.repeat(n)}\n`;
    // 99 errors in the second document: the library's answer, which is the first document and one error about the second.
    const inside = parseYamlDocument(second(33), QUIET);
    expect(inside.errors.map(plain)).toEqual(libraryErrorsOf(second(33)));
    expect([inside.errors.map((e) => e.code), inside.toJS()]).toEqual([['MULTIPLE_DOCS'], { a: 1 }]);
    // 102 of them: not read to its end. The one error stands in the second document.
    const over = parseYamlDocument(second(34), QUIET);
    expect([over.errors.map((e) => e.message), over.contents]).toEqual([[`The YAML text has ${TOO_MANY}`], null]);
    expect(over.errors[0]!.pos[0]).toBeGreaterThan(second(0).length - 2);
    // And with errors in the first document: those, then the end.
    const both = parseYamlDocument(`a: 1\n${']\n'.repeat(3)}---\nk: [${'-,'.repeat(40)}\n`, QUIET);
    expect(both.errors.map((e) => e.code)).toEqual(['UNEXPECTED_TOKEN', 'UNEXPECTED_TOKEN', 'UNEXPECTED_TOKEN', 'RESOURCE_EXHAUSTION']);
    // Nothing behind the second document is read: a third one full of mistakes costs nothing and changes nothing.
    const third = `${second(1)}---\nk: [${'-,'.repeat(2000)}\n`;
    expect(parseYamlDocument(third, QUIET).errors.map(plain)).toEqual(libraryErrorsOf(third));
  });

  it('makes the first hundred warnings and one that says there are more, and reads the text as before', () => {
    const tagged = (n: number): string => `k: [${'!a 1, '.repeat(n)}2]\n`;
    const library = (n: number) => parseDocument(tagged(n), UNLIMITED);
    const few = parseYamlDocument(tagged(MAX_YAML_ERRORS), QUIET);
    expect(few.warnings.map(plain)).toEqual(library(MAX_YAML_ERRORS).warnings.map(plain));
    expect(few.warnings).toHaveLength(MAX_YAML_ERRORS);
    const many = parseYamlDocument(tagged(300), QUIET, { subject: 'The file' });
    const all = library(300).warnings;
    expect(all).toHaveLength(300);
    expect(many.warnings).toHaveLength(MAX_YAML_ERRORS + 1);
    expect(many.warnings.slice(0, MAX_YAML_ERRORS).map(plain)).toEqual(all.slice(0, MAX_YAML_ERRORS).map(plain));
    // In the place of the next warning, and a warning itself.
    const next = all[MAX_YAML_ERRORS]!;
    expect(plain(many.warnings[MAX_YAML_ERRORS]!)).toBe(`RESOURCE_EXHAUSTION@${next.pos.join(',')}: The file has ${MORE_WARNINGS}`);
    expect(many.warnings[MAX_YAML_ERRORS]!.name).toBe('YAMLWarning');
    expect([many.errors, many.toJS()]).toEqual([[], library(300).toJS()]);
    expect(readYamlValue(tagged(300))).toEqual({ ok: true, value: library(300).toJS() });
  });

  it('gives the warning about more of them to the document that has them', () => {
    // 150 warnings in the second document of three.
    const text = `a: 1\n---\nk: [${'!a 1, '.repeat(150)}2]\n---\nb: !c 3\n`;
    const docs = parseYamlDocuments(text, QUIET);
    expect(docs.map((doc) => doc.warnings.length)).toEqual([0, MAX_YAML_ERRORS + 1, 0]);
    expect(docs[1]!.warnings.at(-1)?.message).toBe(`The YAML text has ${MORE_WARNINGS}`);
    expect(docs.map((doc) => doc.errors.length)).toEqual([0, 0, 0]);
    // And none to the one document of a text whose second document has them.
    const one = parseYamlDocument(text, QUIET);
    expect([one.warnings, one.errors.map((e) => e.code)]).toEqual([[], ['MULTIPLE_DOCS']]);
  });

  it('keeps the warnings of a text that is not read to its end: those before its first document and those of its documents', () => {
    // Two unknown directives (a warning each), then 101 bad ones (an error each), all before the first document.
    const before = `${'%FOO x\n'.repeat(2)}${'%TAG !\n'.repeat(MAX_YAML_ERRORS + 1)}---\na: 1\n`;
    expect(parseDocument(before, UNLIMITED).warnings).toHaveLength(2);
    expect(parseYamlDocument(before, QUIET).errors.at(-1)?.message).toBe(`The YAML text has ${TOO_MANY}`);
    expect(parseYamlDocument(before, QUIET).warnings.map(plain)).toEqual(parseDocument(before, UNLIMITED).warnings.map(plain));
    // Two warnings in the document, then 101 lines the lexer cannot read.
    const inside = `k: [!a 1, !b 2]\n${']\n'.repeat(MAX_YAML_ERRORS + 1)}`;
    expect(parseYamlDocument(inside, QUIET).errors.at(-1)?.message).toBe(`The YAML text has ${TOO_MANY}`);
    expect(parseYamlDocument(inside, QUIET).warnings.map(plain)).toEqual(parseDocument(inside, UNLIMITED).warnings.map(plain));
    expect(parseYamlDocument(inside, QUIET).warnings.map((w) => w.message)).toEqual(['Unresolved tag: !a', 'Unresolved tag: !b']);
    // And those of the finished documents of a stream.
    const docs = parseYamlDocuments(`k: !a 1\n---\nj: !b 2\n---\n${']\n'.repeat(MAX_YAML_ERRORS + 1)}`, QUIET);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.warnings.map((w) => w.message)).toEqual(['Unresolved tag: !a', 'Unresolved tag: !b']);
  });

  it('gives the document of a text that is not read the range of the text', () => {
    const text = `a: 1\n${']\n'.repeat(MAX_YAML_ERRORS + 1)}`;
    expect(parseYamlDocument(text, QUIET).range).toEqual([0, text.length, text.length]);
    expect(parseYamlDocuments(text, QUIET)[0]!.range).toEqual([0, text.length, text.length]);
    // As for a text that is nested too deep.
    const deep = '['.repeat(MAX_YAML_DEPTH + 1);
    expect(parseYamlDocument(deep, QUIET).range).toEqual([0, deep.length, deep.length]);
  });

  it('does not count the end of a document (...) behind a document: nothing is wrong with it', () => {
    // 150 documents, each ended.
    const stream = 'a: 1\n...\n'.repeat(150);
    const docs = parseYamlDocuments(stream, QUIET);
    expect([docs.length, docs.flatMap((doc) => doc.errors).length]).toEqual([150, 0]);
    // A hundred errors and the end of the document: inside the limit.
    const one = `a: 1\n${']\n'.repeat(MAX_YAML_ERRORS)}...\n`;
    expect(parseYamlDocument(one, QUIET).errors.map(plain)).toEqual(libraryErrors(one).map(plain));
    expect(parseYamlDocument(one, QUIET).errors).toHaveLength(MAX_YAML_ERRORS);
  });

  it('counts errors and warnings apart: sixty of each in one text are all there', () => {
    const text = `k: [${'!<!> a, '.repeat(60)}${'!a 1, '.repeat(60)}2]\n`;
    const library = parseDocument(text, UNLIMITED);
    expect([library.errors.length, library.warnings.length]).toEqual([60, 60]);
    const doc = parseYamlDocument(text, QUIET);
    expect(doc.errors.map(plain)).toEqual(library.errors.map(plain));
    expect(doc.warnings.map(plain)).toEqual(library.warnings.map(plain));
  });

  it('makes a hundred and one error objects for a quarter megabyte of mistakes', { timeout: 60_000 }, () => {
    // Before: 390,000 objects in 3 s. Measured now: 0.6 s, which is the time of the tokens.
    const text = `k: [${'-,'.repeat(128 * 1024)}\n`;
    let doc = parseYamlDocument('');
    expect(time(() => (doc = parseYamlDocument(text, QUIET)))).toBeLessThan(2500);
    expect(doc.errors).toHaveLength(MAX_YAML_ERRORS + 1);
  });
});

describe('the directives of one text (R3-17)', () => {
  // A `%TAG` line gives a handle a prefix, and the library makes the name of every tag written with the handle from
  // it: the whole prefix, as a text of its own, for every value. 64 KB with a third of it as the prefix took one to
  // two minutes, a megabyte with a prefix of 16,000 characters 11 s and more than 2 GB. No mistake is needed.
  const TOO_LONG = 'directives (lines that start with %) of more than 1,024 characters for one document and is not read past them';
  /** The library's own reading, as the reader asks for it. */
  const LIBRARY = { ...PLAIN, uniqueKeys: false } as const;
  /** A `%TAG` line of `length` characters. */
  const tagLine = (length: number, handle = '!e!'): string => `%TAG ${handle} tag:${'A'.repeat(length - 10 - handle.length)}`;
  /** `n` `%TAG` lines of 11 characters and the prefix, each with a handle of its own. */
  const tagLines = (n: number, prefix = ''): string => Array.from({ length: n }, (_, i) => `%TAG !${i.toString(36).padStart(2, '0')}! p${prefix}\n`).join('');

  it('may have 1,024 characters for one document', () => {
    expect(MAX_YAML_DIRECTIVES).toBe(1024);
    expect([tagLine(1024).length, tagLines(3, 'q').length, TOO_LONG.includes(MAX_YAML_DIRECTIVES.toLocaleString('en-US'))]).toEqual([1024, 3 * 13, true]);
  });

  it('are read up to that many characters as the library reads them, and end the reading with one more', () => {
    const text = (length: number): string => `${tagLine(length)}\n---\nk: !e!x 1\n`;
    const at = text(MAX_YAML_DIRECTIVES);
    const library = parseDocument(at, LIBRARY);
    const doc = parseYamlDocument(at, QUIET);
    expect([doc.errors, doc.toJS()]).toEqual([[], library.toJS()]);
    expect(doc.warnings.map(plain)).toEqual(library.warnings.map(plain));
    // The name of the tag is the whole prefix and what follows the handle.
    expect(doc.warnings.map((w) => w.message)).toEqual([`Unresolved tag: tag:${'A'.repeat(MAX_YAML_DIRECTIVES - 13)}x`]);
    // One character more: not read. The error stands at the directive.
    const over = text(MAX_YAML_DIRECTIVES + 1);
    const refused = parseYamlDocument(over, QUIET);
    expect(refused.errors.map(plain)).toEqual([`RESOURCE_EXHAUSTION@0,1: The YAML text has ${TOO_LONG}`]);
    expect([refused.contents, refused.warnings, refused.range]).toEqual([null, [], [0, over.length, over.length]]);
    expect(readYamlValue(over)).toEqual({ ok: false, problem: { message: `The YAML text has ${TOO_LONG}`, pos: [0, 1] } });
    expect(parseYamlDocuments(over, QUIET).map((d) => d.errors.map(plain))).toEqual([[`RESOURCE_EXHAUSTION@0,1: The YAML text has ${TOO_LONG}`]]);
  });

  it('are counted without the comment behind each, and whatever they are directives for', () => {
    const commented = `%YAML 1.2 #${'c'.repeat(3000)}\n---\na: 1\n`;
    expect([parseYamlDocument(commented, QUIET).errors, readYamlValue(commented)]).toEqual([[], { ok: true, value: { a: 1 } }]);
    for (const line of [`%YAML ${'1'.repeat(MAX_YAML_DIRECTIVES)}`, `%${'X'.repeat(MAX_YAML_DIRECTIVES)}`, `%TAG ${'!'.repeat(MAX_YAML_DIRECTIVES)}`]) {
      expect([line.length > MAX_YAML_DIRECTIVES, parseYamlDocument(`${line}\n---\na: 1\n`, QUIET).errors.map((e) => e.message)]).toEqual([
        true,
        [`The YAML text has ${TOO_LONG}`],
      ]);
    }
  });

  it('are counted together for the document they stand before: the error is at the one that is too many', () => {
    // Two directives of 1,024 characters, with a comment and an empty line that do not count.
    const two = (length: number): string => `%YAML 1.2 # the version\n\n# The tags.\n${tagLine(length)}\n---\nk: !e!x 1\n`;
    const at = two(MAX_YAML_DIRECTIVES - 9);
    expect([parseYamlDocument(at, QUIET).errors, parseYamlDocument(at, QUIET).toJS()]).toEqual([[], parseDocument(at, LIBRARY).toJS()]);
    const over = two(MAX_YAML_DIRECTIVES - 8);
    expect(parseYamlDocument(over, QUIET).errors.map(plain)).toEqual([
      `RESOURCE_EXHAUSTION@${over.indexOf('%TAG')},${over.indexOf('%TAG') + 1}: The YAML text has ${TOO_LONG}`,
    ]);
    // 93 handles in 1,023 characters, and one line more. The library says each handle that no tag uses.
    const many = (n: number): string => `${tagLines(n)}---\na: 1\n`;
    expect(tagLines(93)).toHaveLength(93 * 12);
    expect([parseYamlDocument(many(93), QUIET).errors, Object.keys(parseYamlDocument(many(93), QUIET).directives!.tags)]).toEqual([
      [],
      Object.keys(parseDocument(many(93), LIBRARY).directives!.tags),
    ]);
    expect(readYamlValue(many(93))).toEqual({ ok: true, value: { a: 1 } });
    expect(readYamlValue(many(94))).toEqual({ ok: false, problem: { message: `The YAML text has ${TOO_LONG}`, pos: [93 * 12, 93 * 12 + 1] } });
    // Lines of `%a`, which are directives of no kind: 512 of them, and the next.
    const short = (n: number): string => `${'%a\n'.repeat(n)}---\na: 1\n`;
    expect([parseYamlDocument(short(512), QUIET).errors, parseYamlDocument(short(512), QUIET).warnings.length]).toEqual([[], MAX_YAML_ERRORS + 1]);
    expect(parseYamlDocument(short(513), QUIET).errors.map(plain)).toEqual([`RESOURCE_EXHAUSTION@${512 * 3},${512 * 3 + 1}: The YAML text has ${TOO_LONG}`]);
  });

  it('are counted anew for the next document that has directives, and stay in force where the library keeps them', () => {
    // Each document with 1,024 characters of its own.
    const each = `${tagLine(MAX_YAML_DIRECTIVES)}\n---\na: !e!x 1\n...\n${tagLine(MAX_YAML_DIRECTIVES, '!f!')}\n---\nb: !f!y 2\n`;
    const docs = parseYamlDocuments(each, QUIET);
    const library = parseAllDocuments(each, LIBRARY) as unknown as typeof docs;
    expect([docs.length, docs.flatMap((doc) => doc.errors)]).toEqual([2, []]);
    expect(docs.map((doc) => [doc.toJS(), doc.warnings.map(plain)])).toEqual(library.map((doc) => [doc.toJS(), doc.warnings.map(plain)]));
    // The directives of a later document are counted together like those of the first.
    const later = (length: number): string => `%YAML 1.2\n---\na: 1\n...\n%YAML 1.2\n${tagLine(length)}\n---\nb: !e!x 2\n`;
    expect(parseYamlDocuments(later(MAX_YAML_DIRECTIVES - 9), QUIET).map((doc) => doc.errors)).toEqual([[], []]);
    const tooMany = later(MAX_YAML_DIRECTIVES - 8);
    expect(parseYamlDocuments(tooMany, QUIET).map((doc) => doc.errors.map((e) => `${e.pos[0]}: ${e.message}`))).toEqual([
      [`${tooMany.indexOf('%TAG')}: The YAML text has ${TOO_LONG}`],
    ]);
    // After a `%YAML 1.1` line a document without directives has those of the one before, in YAML 1.2 none: the
    // tag of the second document is known in the one and an error in the other, as for the library.
    for (const version of ['1.1', '1.2']) {
      const text = `%YAML ${version}\n${tagLine(MAX_YAML_DIRECTIVES - 9)}\n---\na: !e!x 1\n---\nb: !e!y 2\n`;
      const read = parseYamlDocuments(text, QUIET);
      const own = parseAllDocuments(text, LIBRARY) as unknown as typeof read;
      expect(read.map((doc) => doc.errors.map(plain))).toEqual(own.map((doc) => doc.errors.map(plain)));
      expect(read.map((doc) => doc.errors.length)).toEqual([0, version === '1.1' ? 0 : 1]);
      expect(read.map((doc) => Object.keys(doc.directives!.tags))).toEqual(own.map((doc) => Object.keys(doc.directives!.tags)));
    }
    // 20 documents with 919 characters of directives each, in YAML 1.1: all the directives before the second would
    // be too many for it, were they not dropped at its first directive.
    const twenty = Array.from({ length: 20 }, (_, d) => `%YAML 1.1\n${tagLines(70, d.toString().padStart(2, '0'))}---\na: ${d}\n...\n`).join('');
    const all = parseYamlDocuments(twenty, QUIET);
    const theirs = parseAllDocuments(twenty, LIBRARY) as unknown as typeof all;
    expect([all.length, all.flatMap((doc) => doc.errors)]).toEqual([20, []]);
    expect(all.map((doc) => Object.keys(doc.directives!.tags).length)).toEqual(theirs.map((doc) => Object.keys(doc.directives!.tags).length));
    expect([Object.keys(all[19]!.directives!.tags).length, all.map((doc) => doc.toJS())]).toEqual([71, theirs.map((doc) => doc.toJS())]);
  });

  it('keep the errors and warnings before them, and the error names the front matter or the file that has them', () => {
    // A warning and an error in the first document, then the directive of the second.
    const text = `k: !a 1\n]\n...\n${tagLine(MAX_YAML_DIRECTIVES + 1)}\n---\nb: 2\n`;
    const at = text.indexOf('%TAG');
    const docs = parseYamlDocuments(text, QUIET, FRONT_MATTER_YAML);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.errors.map((e) => `${e.code}@${e.pos[0]}`)).toEqual(['UNEXPECTED_TOKEN@8', `RESOURCE_EXHAUSTION@${at}`]);
    expect(docs[0]!.errors.at(-1)?.message).toBe(`The front matter has ${TOO_LONG}`);
    expect([docs[0]!.warnings.map((w) => w.message), docs[0]!.contents]).toEqual([['Unresolved tag: !a'], null]);
    expect(firstYamlError(docs[0]!)).toBe(docs[0]!.errors[0]);
    // The page says the error, with its line in the front matter. For the form it has no entries.
    const page = `---\ntitle: A\n...\n${tagLine(MAX_YAML_DIRECTIVES + 1)}\n---\n\n# Title\n`;
    const error = { message: `The front matter has ${TOO_LONG}`, line: 3 };
    expect(parse(page).frontMatter).toMatchObject({ data: null, error });
    expect(readFrontMatter(page)).toMatchObject({ data: null, error: error.message });
    expect(parseFrontMatter(page)).toMatchObject({ data: null, rootKind: 'other', entries: [], error });
  });

  it('end the reading of a text that may have one document only where the library would read it', () => {
    // Between the first document and the second: the second is read for the error about it, with its tags.
    const between = `a: 1\n...\n${tagLine(MAX_YAML_DIRECTIVES + 1)}\n---\nb: !e!x 2\n`;
    expect(parseYamlDocument(between, QUIET).errors.map((e) => e.message)).toEqual([`The YAML text has ${TOO_LONG}`]);
    // Behind the second document nothing is read: the library's answer, which is the error about a second document.
    const behind = `a: 1\n---\nb: 2\n...\n${tagLine(MAX_YAML_DIRECTIVES + 1)}\n---\nc: !e!x 3\n`;
    expect(parseYamlDocument(behind, QUIET).errors.map(plain)).toEqual(libraryErrorsOf(behind));
    expect(parseYamlDocument(behind, QUIET).errors.map((e) => e.code)).toEqual(['MULTIPLE_DOCS']);
    expect(parseYamlDocuments(behind, QUIET).map((d) => d.errors.map((e) => e.message))).toEqual([[`The YAML text has ${TOO_LONG}`]]);
  });

  it('refuses 48 KB of tags behind a prefix of a third of the text at once', { timeout: 120_000 }, () => {
    // Before: 21 to 29 s (64 KB: one to two minutes), every name held against every other. Measured now: 60 ms.
    const size = 48 * 1024;
    const prefix = Math.floor(size / 3);
    const tags = Array.from({ length: Math.floor((size - prefix - 40) / 7) }, (_, i) => `!e!${i.toString(36).padStart(3, '0')},`);
    const text = `%TAG !e! tag:${'A'.repeat(prefix)}\n--- {k: [${tags.join('')}]}\n`;
    let doc = parseYamlDocument('');
    expect(time(() => (doc = parseYamlDocument(text, QUIET)))).toBeLessThan(2500);
    expect(doc.errors.map((e) => e.message)).toEqual([`The YAML text has ${TOO_LONG}`]);
    // And as the front matter of a page, which the full parse hands over whole.
    const page = `---\n${text}---\n\n# Title\n`;
    expect(time(() => expect(parse(page).frontMatter?.error?.message).toBe(`The front matter has ${TOO_LONG}`))).toBeLessThan(2500);
  });

  it('refuses 6,000 handles before a key of 6,000 tagged values at once', { timeout: 120_000 }, () => {
    // The handles cost as well, each one: where the library prints a key that is a sequence, it looks through all
    // of them for every tagged value in the key. Before: 9 s for these 100 KB (half the text: a quarter of that).
    // Measured now: 0.1 s.
    const text = `${tagLines(6000)}--- {[${'!x a,'.repeat(6000)}]: 1}\n`;
    let read = readYamlValue('');
    expect(time(() => (read = readYamlValue(text)))).toBeLessThan(2500);
    const at = 93 * 12;
    expect(read).toEqual({ ok: false, problem: { message: `The YAML text has ${TOO_LONG}`, pos: [at, at + 1] } });
    // And as the front matter of a page, in each of its readers.
    const page = `---\n${text}---\n\n# Title\n`;
    const error = { message: `The front matter has ${TOO_LONG}`, line: 94 };
    expect(time(() => expect(parse(page).frontMatter).toMatchObject({ data: null, error }))).toBeLessThan(2500);
    expect(time(() => expect(readFrontMatter(page)).toMatchObject({ data: null, error: error.message }))).toBeLessThan(2500);
    expect(time(() => expect(parseFrontMatter(page)).toMatchObject({ data: null, entries: [], error }))).toBeLessThan(2500);
  });

  // Another way directives multiply: every document gets its own copy of the handles in force, and after a
  // `%YAML 1.1` line they stay in force for every document that follows. 6,000 `%TAG` lines before 6,000 documents
  // (98 KB) took 15 s and 2.3 GB, and directives of 1,021 characters (92 `%TAG` lines behind the `%YAML 1.1` line)
  // before a megabyte of documents 7 s and 1.9 GB.
  const IN_FORCE =
    'directives (lines that start with %) of more than 1,000,000 characters, counted for every document and every tag they apply to, and is not read to its end';

  it('count for every document they are in force for: a million characters for all documents of a text', { timeout: 60_000 }, () => {
    expect(MAX_YAML_DIRECTIVES_IN_FORCE).toBe(1_000_000);
    expect(IN_FORCE.includes(MAX_YAML_DIRECTIVES_IN_FORCE.toLocaleString('en-US'))).toBe(true);
    // Directives of 1,000 characters (91 of them) before `n` documents.
    const head = `%YAML 1.1\n${tagLines(89)}%TAG !zz! pp\n`;
    expect(head.length - 91).toBe(1000);
    const stream = (n: number): string => `${head}${'---\n'.repeat(n)}`;
    const inside = parseYamlDocuments(stream(1000), QUIET);
    const library = parseAllDocuments(stream(1000), LIBRARY) as unknown as typeof inside;
    expect(inside.map((doc) => doc.errors.map(plain))).toEqual(library.map((doc) => doc.errors.map(plain)));
    expect([inside.length, inside.flatMap((doc) => doc.errors).length]).toEqual([1000, 0]);
    // Each of them has the handles: the library's own and the 90.
    expect(Object.keys(inside[999]!.directives!.tags)).toHaveLength(91);
    // One document more: not read. The error stands at that document.
    const text = stream(1001);
    const at = text.length - 4;
    const over = parseYamlDocuments(text, QUIET, FRONT_MATTER_YAML);
    expect(over.map((doc) => doc.errors.map(plain))).toEqual([[`RESOURCE_EXHAUSTION@${at},${at + 1}: The front matter has ${IN_FORCE}`]]);
    expect([over[0]!.contents, over[0]!.range]).toEqual([null, [0, text.length, text.length]]);
    // Counted as the library keeps them at most: one `%YAML 1.2` line counts for every document behind it.
    const plainStream = (n: number): string => `%YAML 1.2\n${'---\n'.repeat(n)}`;
    expect(parseYamlDocuments(plainStream(111_111), QUIET)).toHaveLength(111_111);
    expect(parseYamlDocuments(plainStream(111_112), QUIET).map((doc) => doc.errors.map((e) => e.message))).toEqual([[`The YAML text has ${IN_FORCE}`]]);
  });

  it('refuses 3,000 handles before 3,000 documents at once, in a stream and in the front matter of a page', { timeout: 120_000 }, () => {
    // Before: 3.5 s and 0.6 GB for these 49 KB (twice the text: four times as much). Measured now: 0.1 s.
    const text = `%YAML 1.1\n${tagLines(3000)}${'---\n'.repeat(3000)}`;
    let docs = parseYamlDocuments('');
    expect(time(() => (docs = parseYamlDocuments(text, QUIET)))).toBeLessThan(2500);
    expect(docs.map((doc) => doc.errors.map((e) => e.message))).toEqual([[`The YAML text has ${TOO_LONG}`]]);
    // Front matter ends at a line of `---`, so its documents are divided by `...`. The form reads it as a stream.
    const page = `---\n%YAML 1.1\n${tagLines(3000)}--- a\n${'...\nb\n'.repeat(3000)}---\n\n# Title\n`;
    let form = parseFrontMatter('');
    expect(time(() => (form = parseFrontMatter(page)))).toBeLessThan(2500);
    expect(form).toMatchObject({ data: null, rootKind: 'other', entries: [], error: { message: `The front matter has ${TOO_LONG}` } });
    expect(parse(page).frontMatter?.error?.message).toBe(`The front matter has ${TOO_LONG}`);
  });

  it('refuses 50,000 documents behind 1,021 characters of directives at once', { timeout: 120_000 }, () => {
    // Before: 1.9 s and 0.5 GB for these 196 KB (a megabyte: 7 s and 1.9 GB). Measured now: 0.3 s.
    const head = `%YAML 1.1\n${tagLines(92)}`;
    const text = `${head}${'---\n'.repeat(50_000)}`;
    let docs = parseYamlDocuments('');
    expect(time(() => (docs = parseYamlDocuments(text, QUIET)))).toBeLessThan(2500);
    // 1,021 characters for each document: the 980th takes them over a million.
    const at = head.length + 4 * 979;
    expect(docs.map((doc) => doc.errors.map(plain))).toEqual([[`RESOURCE_EXHAUSTION@${at},${at + 1}: The YAML text has ${IN_FORCE}`]]);
    // The same as the front matter of a page, for the form.
    const page = `---\n${head}--- a\n${'...\nb\n'.repeat(50_000)}---\n\n# Title\n`;
    let form = parseFrontMatter('');
    expect(time(() => (form = parseFrontMatter(page)))).toBeLessThan(2500);
    expect(form).toMatchObject({ data: null, rootKind: 'other', entries: [], error: { message: `The front matter has ${IN_FORCE}` } });
  });

  // And every tag pays for the directives of its document. Its name is made from a prefix, and where a key that is
  // a mapping or a sequence is printed, the tag is held against every handle and the handle is written out for it,
  // once for every key it stands in. Behind one handle of 1,010 characters a megabyte of `[!,!,…]` as a key became
  // a name of 533 million characters (7 s and 2.8 GB; in four keys 14 s and 5.5 GB); behind 128 handles it took
  // 55 s in four keys; and keys printed to one length of more than 16,383 characters were held against each other
  // (256 KB: one minute, a megabyte: 20 minutes).
  /** Directives of 1,000 characters: a `%YAML` line and a `%TAG` line. */
  const THOUSAND = `%YAML 1.2\n${tagLine(991)}\n`;
  /** `n` values with a tag, as lines of a mapping. */
  const tagged = (n: number): string => Array.from({ length: n }, (_, i) => `k${i}: !e!t ${i}\n`).join('');

  it('count for every tag of their document as well: a thousand characters stand before 999 tags', () => {
    expect(THOUSAND.length - 2).toBe(1000);
    // 999 tags and the document: 1,000 times 1,000.
    const text = (tags: number): string => `${THOUSAND}---\n${tagged(tags)}`;
    const inside = parseYamlDocument(text(999), QUIET);
    const library = parseDocument(text(999), LIBRARY);
    expect([inside.errors, inside.toJS()]).toEqual([[], library.toJS()]);
    expect(inside.warnings.slice(0, MAX_YAML_ERRORS).map(plain)).toEqual(library.warnings.slice(0, MAX_YAML_ERRORS).map(plain));
    expect([inside.warnings.length, library.warnings.length]).toEqual([MAX_YAML_ERRORS + 1, 999]);
    // One tag more: not read. The error stands at the document.
    const over = text(1000);
    const at = over.indexOf('---');
    expect(parseYamlDocument(over, QUIET).errors.map(plain)).toEqual([`RESOURCE_EXHAUSTION@${at},${at + 1}: The YAML text has ${IN_FORCE}`]);
    expect(readYamlValue(over)).toEqual({ ok: false, problem: { message: `The YAML text has ${IN_FORCE}`, pos: [at, at + 1] } });
    expect(parseYamlDocuments(over, QUIET, FRONT_MATTER_YAML).map((doc) => doc.errors.map((e) => e.message))).toEqual([[`The front matter has ${IN_FORCE}`]]);
    // Without a directive a text may have any number of tags, and so may a document before the first directive.
    const none = Array.from({ length: 5000 }, (_, i) => `k${i}: !t ${i}\n`).join('');
    const read = readYamlValue(none);
    expect(read.ok && Object.keys(read.value as object)).toHaveLength(5000);
    expect(parseYamlDocuments(`${none}...\n${text(999)}`, QUIET).map((doc) => doc.errors)).toEqual([[], []]);
  });

  it('count every tag once, wherever it stands in its document', () => {
    // One tag in each place a tag can stand, beside 998 others: read. Beside 999: one too many.
    const places: [string, string][] = [
      ['on the value of a key', 'v: !e!t 1\n'],
      ['on a key', '!e!t kk: 1\n'],
      ['on a key written with ?', '? !e!t kq\n: 1\n'],
      ['on an item of a sequence', 's:\n  - !e!t 1\n'],
      ['on an item in [ ]', 'f: [!e!t 1]\n'],
      ['on a key in { }', 'g: {!e!t a: 1}\n'],
      ['on a value in { }', 'h: {a: !e!t 1}\n'],
      ['on a block of text', 'b: !e!t |\n  text\n'],
      ['behind an anchor', 'c: &x !e!t 1\n'],
      ['four levels in', 'd:\n  e:\n    - {x: [!e!t 1]}\n'],
      ['on no value', 'n: !e!t\n'],
      ['in a key that is a sequence', '[!e!t a]: 1\n'],
      ['on a sequence', 'q: !e!t\n  - 1\n'],
    ];
    for (const [name, lines] of places) {
      const text = (others: number): string => `${THOUSAND}---\n${tagged(others)}${lines}`;
      expect([name, parseYamlDocument(text(998), QUIET).errors.map((e) => e.message)]).toEqual([name, []]);
      expect([name, parseYamlDocument(text(999), QUIET).errors.map((e) => e.message)]).toEqual([name, [`The YAML text has ${IN_FORCE}`]]);
    }
    // And on the document's own value, on the line of `---`.
    const root = (others: number): string => `${THOUSAND}--- !e!t\n${tagged(others)}`;
    expect(parseYamlDocument(root(998), QUIET).errors).toEqual([]);
    expect(parseYamlDocument(root(999), QUIET).errors.map((e) => e.message)).toEqual([`The YAML text has ${IN_FORCE}`]);
    // An anchor, an alias and a `!` inside a text are no tags.
    const none = `${THOUSAND}---\n${tagged(998)}a: &a "!e!t"\nb: *a\nc: !e!t 1\n`;
    expect(parseYamlDocument(none, QUIET).errors).toEqual([]);
  });

  it('add up over the documents of a text, each with the tags it has', () => {
    // Ten documents with a thousand characters of directives and 99 tags each: a million.
    const ten = `${THOUSAND}---\n${tagged(99)}...\n`.repeat(10);
    const docs = parseYamlDocuments(ten, QUIET);
    const library = parseAllDocuments(ten, LIBRARY) as unknown as typeof docs;
    expect([docs.length, docs.flatMap((doc) => doc.errors)]).toEqual([10, []]);
    expect(docs.map((doc) => doc.toJS())).toEqual(library.map((doc) => doc.toJS()));
    // One document more, without a directive or a tag: the directives before it count for it, once.
    const last = '---\nlast: 1\n';
    const eleven = `${ten}${last}`;
    const at = eleven.length - last.length;
    expect(parseYamlDocuments(eleven, QUIET).map((doc) => doc.errors.map(plain))).toEqual([
      [`RESOURCE_EXHAUSTION@${at},${at + 1}: The YAML text has ${IN_FORCE}`],
    ]);
    // And a document with tags behind the directives of the one before, which YAML 1.1 keeps for it: 499 tags in each.
    const kept = (tags: number): string => `%YAML 1.1\n${tagLine(991)}\n---\n${tagged(499)}---\n${tagged(tags)}`;
    expect(parseYamlDocuments(kept(499), QUIET).map((doc) => doc.errors)).toEqual([[], []]);
    expect(parseYamlDocuments(kept(500), QUIET).map((doc) => doc.errors.map((e) => e.message))).toEqual([[`The YAML text has ${IN_FORCE}`]]);
  });

  it('refuses 64 KB of tags in a key behind one long handle at once', { timeout: 120_000 }, () => {
    // The library wrote the handle out for every tag of a key it printed: these 64 KB became a name of 32 million
    // characters, in 0.4 s and 270 MB (a megabyte: 533 million, 7 s and 2.8 GB). Measured now: 0.2 s, and no name.
    const text = `%TAG ${'H'.repeat(1010)} !\n--- {[${'!,'.repeat(31_000)}]: 1}\n`;
    let read = readYamlValue('');
    expect(time(() => (read = readYamlValue(text)))).toBeLessThan(2500);
    const at = text.indexOf('---');
    expect(read).toEqual({ ok: false, problem: { message: `The YAML text has ${IN_FORCE}`, pos: [at, at + 1] } });
    // And as the front matter of a page, for the full parse and for the form.
    const page = `---\n${text}---\n\n# Title\n`;
    const error = { message: `The front matter has ${IN_FORCE}`, line: 2 };
    expect(time(() => expect(parse(page).frontMatter).toMatchObject({ data: null, error }))).toBeLessThan(2500);
    expect(time(() => expect(parseFrontMatter(page)).toMatchObject({ data: null, entries: [], error }))).toBeLessThan(2500);
  });

  it('refuses 128 KB of tags in a key in four keys behind 128 handles at once', { timeout: 120_000 }, () => {
    // The library asks for no form of a handle: 128 lines of 8 characters are the most one document may have. Every
    // tag was held against each of them every time its key was printed. Before: 5 s for these 128 KB (a megabyte:
    // 55 s). Measured now: 0.4 s.
    const handles = Array.from({ length: 128 }, (_, i) => `%TAG ${String.fromCharCode(0x100 + i)} b\n`).join('');
    expect(handles.length - 128).toBe(MAX_YAML_DIRECTIVES);
    const text = `${handles}--- {{{{[${'!,'.repeat(64_000)}]: 1}: 1}: 1}: 1}\n`;
    let read = readYamlValue('');
    expect(time(() => (read = readYamlValue(text)))).toBeLessThan(2500);
    expect(read).toMatchObject({ ok: false, problem: { message: `The YAML text has ${IN_FORCE}` } });
    // With the 975 tags that 1,024 characters of directives stand before, it is read; with one more, not.
    const few = (tags: number): string => `${handles}--- {{{{[${'!,'.repeat(tags)}]: 1}: 1}: 1}: 1}\n`;
    expect([readYamlValue(few(975)).ok, Object.keys(parseYamlDocument(few(975), QUIET).directives!.tags)]).toEqual([
      true,
      Object.keys(parseDocument(few(975), LIBRARY).directives!.tags),
    ]);
    expect(readYamlValue(few(976))).toMatchObject({ ok: false, problem: { message: `The YAML text has ${IN_FORCE}` } });
    // One line more is one directive too many.
    expect(readYamlValue(`%TAG a b\n${few(1)}`)).toMatchObject({ ok: false, problem: { message: `The YAML text has ${TOO_LONG}` } });
  });

  it('refuses 128 KB of keys that are printed to one long length at once', { timeout: 120_000 }, () => {
    // Behind a handle of 1,010 characters a key of 17 tags is printed with 17,294, and the engine tells names of
    // more than 16,383 characters apart by their length alone: these 3,000 were held against each other. Before:
    // 7 s (256 KB: one minute, a megabyte: 20 minutes). Measured now: 0.3 s.
    const keys = Array.from({ length: 3000 }, (_, i) => `[${'!,'.repeat(16)}!${i.toString(36).padStart(3, '0')}]: 1,`).join('');
    const text = `%TAG ${'H'.repeat(1010)} !\n--- {${keys}}\n`;
    let read = readYamlValue('');
    expect(time(() => (read = readYamlValue(text)))).toBeLessThan(2500);
    expect(read).toMatchObject({ ok: false, problem: { message: `The YAML text has ${IN_FORCE}` } });
    const page = `---\n${text}---\n\n# Title\n`;
    expect(time(() => expect(parse(page).frontMatter?.error?.message).toBe(`The front matter has ${IN_FORCE}`))).toBeLessThan(2500);
  });

  it('refuses a megabyte of tags behind a prefix of the most characters at once', { timeout: 120_000 }, () => {
    // 131,000 names of 1 KB before: 1.7 to 3.3 s and 0.4 to 0.8 GB. Measured now: 0.8 s, the time of the tokens.
    const line = tagLine(MAX_YAML_DIRECTIVES);
    const tags = Array.from({ length: Math.floor((1024 * 1024 - line.length - 40) / 8) }, (_, i) => `!e!${i.toString(36).padStart(4, '0')},`);
    const text = `${line}\n--- {k: [${tags.join('')}]}\n`;
    let doc = parseYamlDocument('');
    expect(time(() => (doc = parseYamlDocument(text, QUIET)))).toBeLessThan(15_000);
    expect(doc.errors.map((e) => e.message)).toEqual([`The YAML text has ${IN_FORCE}`]);
  });

  it('reads every text as YAML 1.2 or 1.1, whatever version the caller names', () => {
    // With the library's `next` a handle is never dropped: 4,000 documents with a `%TAG` line each (89 KB) took
    // 3.3 s and 0.5 GB, the last of them with 4,001 handles.
    expect(REPOSITORY_YAML.version).toBe('1.2');
    const text = Array.from({ length: 300 }, (_, i) => `%TAG !h${i}! p${i}\n---\na: !h${i}!x 1\n...\n`).join('');
    const docs = parseYamlDocuments(text, { ...QUIET, version: 'next' });
    expect([docs.length, docs.flatMap((doc) => doc.errors)]).toEqual([300, []]);
    expect(Object.keys(docs[299]!.directives!.tags)).toEqual(['!!', '!h299!']);
    expect(Object.keys(parseYamlDocument(text.slice(0, text.indexOf('...')), { ...QUIET, version: 'next' }).directives!.tags)).toEqual(['!!', '!h0!']);
  });
});

describe('the time for a text of many keys (R3-14)', () => {
  // The library's check held every key against all keys before it. `x:` with a mapping in it sends the readers of a
  // page's front matter past their own scanner of `key: value` lines to the YAML parser. Before: 7 s and more for
  // each of these in each reader. Measured now: 0.3 s for the readers of the front matter, 0.6 s with the Markdown
  // parser for the page.
  const keys = (write: (key: string) => string, between: string): string => Array.from({ length: 30_000 }, (_, i) => write(`k${i}`)).join(between);
  const shapes: [string, string][] = [
    ['30,000 keys', keys((key) => `${key}: 1`, '\n')],
    ['30,000 keys in { }', `y: {${keys((key) => `${key}: 1`, ', ')}}`],
    ['30,000 keys written with ?', keys((key) => `? ${key}\n: 1`, '\n')],
    ['30,000 keys in a mapping of a mapping', `y:\n${keys((key) => `    ${key}: 1`, '\n')}`],
  ];

  it.each(shapes)('reads the front matter of a page with %s at once', { timeout: 60_000 }, (_name, yaml) => {
    const text = `---\nx:\n  y: 1\n${yaml}\ntitle: The title\n---\n# Heading\n`;
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(2500);
    expect([read.error, read.data?.['title']]).toEqual([undefined, 'The title']);
    let edited = parseFrontMatter('');
    expect(time(() => (edited = parseFrontMatter(text)))).toBeLessThan(2500);
    expect([edited?.error, edited?.data?.['title'], edited?.entries.at(-1)?.key]).toEqual([undefined, 'The title', 'title']);
    let page = parse('');
    expect(time(() => (page = parse(text)))).toBeLessThan(4000);
    expect([page.frontMatter?.error, page.frontMatter?.data?.['title']]).toEqual([undefined, 'The title']);
  });

  it('finds 30,000 keys written twice at once', () => {
    const text = `---\nx:\n  y: 1\n${'k: 1\n'.repeat(30_000)}---\n`;
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(2500);
    expect(read).toMatchObject({ data: null, error: TWICE });
    expect(parseFrontMatter(text)?.error).toEqual({ message: TWICE, line: 4 });
  });

  it(`makes an error for the first ${MAX_DUPLICATE_KEY_ERRORS} keys written twice, and still names the one the parser raises first`, () => {
    const many = parseYamlDocument('k: 1\n'.repeat(30_000), QUIET);
    expect(many.errors).toHaveLength(MAX_DUPLICATE_KEY_ERRORS);
    expect(many.errors.map((e) => e.pos[0])).toEqual(Array.from({ length: MAX_DUPLICATE_KEY_ERRORS }, (_, i) => 5 * (i + 1)));
    expect(plain(firstYamlError(many)!)).toBe(`DUPLICATE_KEY@5,6: ${TWICE}`);
    // Mappings in { }, each with its key twice and the next mapping as the value: the parser raises the innermost
    // key first.
    const nested = (n: number): string => `${'{a: 1, a: '.repeat(n)}1${'}'.repeat(n)}`;
    const doc = parseYamlDocument(nested(60), QUIET);
    expect(doc.errors).toHaveLength(60);
    expect(plain(firstYamlError(doc)!)).toBe(`DUPLICATE_KEY@${10 * 59 + 7},${10 * 59 + 8}: ${TWICE}`);
    expect(plain(firstYamlError(doc)!)).toBe(libraryErrorsOf(nested(60))[0]);
    expect(() => parseYamlValue(nested(60))).toThrow(TWICE);
    // 150 of them: the innermost key is past the keys that got an error object. Deeper than the reader takes a
    // text, so the document is the library's own, checked here.
    const deep = checkYamlDocument(parseDocument(nested(150), { ...QUIET, uniqueKeys: false }));
    expect(deep.errors).toHaveLength(MAX_DUPLICATE_KEY_ERRORS);
    expect(plain(firstYamlError(deep)!)).toBe(`DUPLICATE_KEY@${10 * 149 + 7},${10 * 149 + 8}: ${TWICE}`);
    expect(plain(firstYamlError(deep)!)).toBe(libraryErrorsOf(nested(150))[0]);
  });

  it('reads 100 aliases at once when half of them stand inside 50 anchored values, one in the other', () => {
    // The text of the review of pull request 160: 50 aliases in a sequence that is anchored 50 times over, and an
    // alias of each of those. The library's guard walked the text for every alias inside every anchored value:
    // 6 s for these 64 KB in each reader. Measured now: about 0.1 s in each.
    const inner = Array.from({ length: 50 }, (_, i) => `*x${i}`).join(', ');
    let nest = `[${inner}]`;
    for (let i = 0; i < 50; i++) nest = `&n${i} [${nest}]`;
    const lines = [
      `x: [${Array.from({ length: 50 }, (_, i) => `&x${i} 1`).join(', ')}]`,
      `n: ${nest}`,
      `o: [${Array.from({ length: 50 }, (_, i) => `*n${i}`).join(', ')}]`,
    ];
    for (let i = 0, size = 0; size < 62_000; i++) size += lines.push(`k${i.toString(36)}: 1`) && 8;
    const text = `---\n${lines.join('\n')}\ntitle: The title\n---\n# Heading\n`;
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(1500);
    expect([read.error, read.data?.['title'], (read.data?.['o'] as unknown[] | undefined)?.length]).toEqual([undefined, 'The title', 50]);
    let edited = parseFrontMatter('');
    expect(time(() => (edited = parseFrontMatter(text)))).toBeLessThan(1500);
    expect([edited?.error, edited?.data?.['title']]).toEqual([undefined, 'The title']);
    let page = parse('');
    expect(time(() => (page = parse(text)))).toBeLessThan(2500);
    expect([page.frontMatter?.error, page.frontMatter?.data?.['title']]).toEqual([undefined, 'The title']);
  });

  it('refuses 20,000 aliases of 20,000 anchors at once', () => {
    // Before: every anchor and alias of the text was walked for every alias when the text was turned into values.
    const text = `---\n${Array.from({ length: 20_000 }, (_, i) => `a${i}: &a${i} 1\nk${i}: *a${i}`).join('\n')}\n---\n`;
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(2500);
    expect(read.error).toBe('The front matter has more than 100 aliases (*name)');
  });
});
