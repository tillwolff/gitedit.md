import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { YAMLParseError, isMap, parse as libraryParse, parseDocument, type YAMLError, type YAMLMap } from 'yaml';
import {
  FRONT_MATTER_YAML,
  MAX_YAML_ALIASES,
  checkYamlDocument,
  firstYamlError,
  pairWithKey,
  parse,
  parseFrontMatter,
  parseYamlDocument,
  parseYamlDocuments,
  parseYamlValue,
  readFrontMatter,
} from '../src/index';

/**
 * The YAML reader for a repository's own texts (R3-14): the library's parser with its check for a key written twice
 * off, and that check made here in one walk. What it has to keep: the values and the errors of the library, for
 * every text.
 */

const QUIET = { prettyErrors: false, logLevel: 'error' } as const;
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

  it('give the same value, or both refuse the text', () => {
    fc.assert(
      fc.property(TEXT, (text) => {
        // A value, an error of the parser, or what the library throws for an alias without its anchor.
        const outcome = (read: () => unknown): unknown => {
          try {
            return { value: read() };
          } catch (e) {
            return e instanceof YAMLParseError ? 'refused' : String(e);
          }
        };
        expect(outcome(() => parseYamlValue(text))).toEqual(outcome(() => libraryParse(text, QUIET)));
      }),
      { numRuns: 3000 },
    );
  });

  it('find the same errors: every other error in the same order, and as many keys written twice', () => {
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

  it.each(shapes)('reads the front matter of a page with %s at once', (_name, yaml) => {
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

  it('refuses 20,000 aliases of 20,000 anchors at once', () => {
    // Before: every anchor and alias of the text was walked for every alias when the text was turned into values.
    const text = `---\n${Array.from({ length: 20_000 }, (_, i) => `a${i}: &a${i} 1\nk${i}: *a${i}`).join('\n')}\n---\n`;
    let read = readFrontMatter('');
    expect(time(() => (read = readFrontMatter(text)))).toBeLessThan(2500);
    expect(read.error).toBe('The front matter has more than 100 aliases (*name)');
  });
});
