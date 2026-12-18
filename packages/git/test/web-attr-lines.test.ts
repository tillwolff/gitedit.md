/**
 * The lines of `.gitattributes` in the web engine (`attributes.ts`; the review of the round 3 fixes, P6): read as git's
 * `attr.c` reads them, compared with `git check-attr`. The direction that matters is a line that gives a file a filter
 * in git and none here: the local folder mode would stage the file as it lies in the folder.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAttributeReader, needsFilter } from '../src/web/attributes';
import { cleanupTempDirs, git, isolatedGitEnv, tempDir, writeFiles } from './helpers/node';

beforeAll(() => {
  isolatedGitEnv();
});
afterAll(async () => {
  await cleanupTempDirs();
});

type Files = Record<string, string>;
/** `filter` and `text` of a path as `git check-attr` prints them: `unspecified`, `set`, `unset` or the value. */
type Answer = { readonly filter: string; readonly text: string };

function gitSays(files: Files, paths: readonly string[]): Map<string, Answer> {
  const dir = tempDir();
  git(dir, ['init', '-q', '-b', 'main']);
  writeFiles(dir, files);
  const fields = git(dir, ['check-attr', '-z', '--stdin', 'filter', 'text'], { input: `${paths.join('\0')}\0` }).split('\0');
  const out = new Map<string, { filter: string; text: string }>(paths.map((p) => [p, { filter: 'unspecified', text: 'unspecified' }]));
  for (let i = 0; i + 2 < fields.length; i += 3) out.get(fields[i]!)![fields[i + 1] as 'filter' | 'text'] = fields[i + 2]!;
  return out;
}

async function weSay(files: Files, paths: readonly string[]): Promise<Map<string, Answer>> {
  const read = createAttributeReader(async (p) => files[p] ?? null);
  const out = new Map<string, Answer>();
  for (const path of paths) {
    const a = await read(path);
    expect({ path, unknown: a.unknown }).toEqual({ path });
    out.set(path, {
      // A filter that is set without a name (`filter`) names no driver: git prints `set`, and nothing is filtered.
      filter: a.filter === undefined ? 'unspecified' : a.filter === false ? 'unset' : a.filter,
      text: a.text === undefined ? 'unspecified' : a.text === true ? 'set' : a.text === false ? 'unset' : a.text,
    });
  }
  return out;
}

/** What `git check-attr` prints for a filter that is set without a name, as this reader gives it. */
const asHere = (answers: Map<string, Answer>) =>
  new Map([...answers].map(([path, a]) => [path, { ...a, filter: a.filter === 'set' ? 'unspecified' : a.filter }]));

const BOM = '\ufeff';

describe('the lines of .gitattributes as git reads them (P6)', () => {
  // [what the case shows, the files, the paths asked about, the filter git 2.43 gives the first path]
  const cases: readonly (readonly [string, Files, readonly string[], string])[] = [
    [
      'a pattern in double quotes, the way to write a name with a space',
      { '.gitattributes': '"secret plans.txt" filter=git-crypt\n"assets/big file.psd" filter=lfs\n' },
      ['secret plans.txt', 'assets/big file.psd', 'x/secret plans.txt', 'x/assets/big file.psd', 'secret', '"secret'],
      'git-crypt',
    ],
    ['octal escapes in the quotes', { '.gitattributes': '"caf\\303\\251.bin" filter=lfs\n' }, ['café.bin', 'cafe.bin'], 'lfs'],
    // Unquoted, `\\c` is the pattern's own escape for a `c`; `\x` is no escape of the quotes, so that line stays as it stands.
    ['the other escapes', { '.gitattributes': '"a\\tb\\\\c\\"d*" filter=lfs\n"\\101\\x" text\n' }, ['a\tbc"d.bin', 'a\tb\\c"d.bin', '"101x"', 'Ax'], 'lfs'],
    ['no blank after the closing quote', { '.gitattributes': '"a b"filter=lfs\n' }, ['a b', 'a'], 'lfs'],
    ['quotes that do not close: the line as it stands', { '.gitattributes': '"open filter=lfs\n"bad\\q" filter=lfs\n' }, ['"open', 'open', '"bad\\q"'], 'lfs'],
    ['a quoted macro', { '.gitattributes': '"[attr]big" filter=lfs\n*.psd big\n' }, ['a.psd', '[attr]big'], 'lfs'],
    [
      'an attribute name git does not take drops the whole line',
      {
        '.gitattributes':
          '*.key filter=git-crypt\n*.key -filter bad$name\n*.bin filter=lfs bad$name\n*.dat filter=lfs --x\n*.iso =v filter=lfs\n*.img - filter=lfs\n*.raw ! filter=lfs\n',
      },
      ['a.key', 'a.bin', 'a.dat', 'a.iso', 'a.img', 'a.raw'],
      'git-crypt',
    ],
    [
      '`-name=value` unsets and `!name=value` leaves unspecified',
      { '.gitattributes': '* filter=lfs\n*.a -filter=x\n*.b !filter=x\n*.c filter=\n' },
      ['x.a', 'x.b', 'x.c', 'x.d'],
      'unset',
    ],
    [
      'only space, tab and carriage return stand between the parts: no form feed, no no-break space',
      { '.gitattributes': '\f*.bin filter=lfs\n\u00a0*.key filter=git-crypt\n\t *.dat\tfilter=lfs \r\n' },
      ['a.dat', 'a.bin', 'a.key', '\fa.bin', '\u00a0a.key'],
      'lfs',
    ],
    [
      'a carriage return alone does not end a line',
      { '.gitattributes': '*.bin filter=lfs\r*.key filter=git-crypt\n*.dat filter=lfs\rtext\n' },
      ['a.dat', 'a.bin', 'a.key'],
      'lfs',
    ],
    ['a file with CRLF line ends', { '.gitattributes': '*.bin filter=lfs\r\n*.key filter=git-crypt\r\n' }, ['a.bin', 'a.key'], 'lfs'],
    [
      'a byte order mark at the start, and only there',
      { '.gitattributes': `${BOM}*.bin filter=lfs\n${BOM}*.key filter=git-crypt\n` },
      ['a.bin', 'a.key'],
      'lfs',
    ],
    ['a NUL ends a line', { '.gitattributes': '*.bin filter=lfs\0 bad$name\n*.key filter=git-crypt\n' }, ['a.bin', 'a.key'], 'lfs'],
    ['`[attr]` and a blank is a pattern, a set of four letters', { '.gitattributes': '[attr] foo filter=x\n' }, ['a', 't', 'x', 'foo'], 'x'],
    ['a pattern with `!` in front is not used', { '.gitattributes': '*.bin filter=lfs\n!*.bin -filter\n' }, ['a.bin', '!a.bin'], 'lfs'],
    [
      'a macro that is unset or unspecified keeps a line with less say from setting it',
      { '.gitattributes': '[attr]nofilter -filter\n*.bin filter=lfs\n*.bin nofilter\nx.bin !nofilter\ny.bin -nofilter\n' },
      ['x.bin', 'y.bin', 'a.bin'],
      'lfs',
    ],
    [
      "what a line sets first in git's order stays: the later line, and in a line the later attribute",
      { '.gitattributes': '*.bin filter=a filter=lfs\n*.key filter=lfs\n*.key filter=git-crypt\n' },
      ['a.bin', 'a.key'],
      'lfs',
    ],
    [
      'a macro brings its attributes in where it stands',
      { '.gitattributes': '[attr]big filter=lfs -text\n*.a big filter=x\n*.b filter=x big\n*.c big text\n' },
      ['x.a', 'x.b', 'x.c'],
      'x',
    ],
    ['a macro of macros', { '.gitattributes': '[attr]one filter=lfs\n[attr]two one -text\n[attr]three two\n*.bin three\n' }, ['a.bin', 'a.md'], 'lfs'],
    ['`binary` is built in, and a file may give it another meaning', { '.gitattributes': '*.bin binary\n' }, ['a.bin', 'a.md'], 'unspecified'],
    ['`binary` given another meaning', { '.gitattributes': '[attr]binary filter=lfs\n*.bin binary\n' }, ['a.bin', 'a.md'], 'lfs'],
    [
      'a macro in the file of a folder is not one',
      { '.gitattributes': '*.bin filter=lfs\n', 'sub/.gitattributes': '[attr]plain -filter\n*.bin plain\n' },
      ['sub/a.bin', 'a.bin'],
      'lfs',
    ],
    [
      'the file of the folder before the one above it, info/attributes before both',
      {
        '.gitattributes': '*.bin filter=lfs\n*.key filter=git-crypt\n',
        'sub/.gitattributes': '*.bin -filter\n*.key !filter\n',
        '.git/info/attributes': 'sub/deep/*.bin filter=other\n',
      },
      ['sub/deep/a.bin', 'sub/a.bin', 'sub/a.key', 'a.bin', 'a.key'],
      'other',
    ],
  ];

  it.each(cases)('%s', async (_what, files, paths, first) => {
    const here = await weSay(files, paths);
    expect(here).toEqual(asHere(gitSays(files, paths)));
    // What git 2.43 answered when this was written, so that the case also holds where git changes.
    expect(here.get(paths[0]!)!.filter).toBe(first);
  });

  it('gives the files of the review their filter', async () => {
    const text = '"secret plans.txt" filter=git-crypt\n"assets/big file.psd" filter=lfs\n*.key filter=git-crypt\n*.key -filter bad$name\n';
    const read = createAttributeReader(async (p) => (p === '.gitattributes' ? text : null));
    expect(needsFilter(await read('secret plans.txt'))).toBe('filter');
    expect(needsFilter(await read('assets/big file.psd'))).toBe('lfs');
    expect(needsFilter(await read('a.key'))).toBe('filter');
    expect(needsFilter(await read('plans.txt'))).toBeNull();
  });

  // git 2.43 uses such a line (`git check-attr` there: `filter: lfs`); git since 2.44 keeps the names that start with
  // `builtin_` for itself and drops the whole line. No newer git was at hand to ask, so only this engine's answer is held.
  it('answers "not known" for a path matched by a line with a `builtin_` name, which git versions read differently', async () => {
    const reader = (text: string) => createAttributeReader(async (p) => (p === '.gitattributes' ? text : null));
    expect(needsFilter(await reader('*.bin filter=lfs builtin_x\n')('a.bin'))).toBe('unknown');
    expect(needsFilter(await reader('* filter=lfs\n*.bin -filter builtin_objectmode=100644\n')('a.bin'))).toBe('unknown');
    expect(needsFilter(await reader('[attr]big filter=lfs builtin_x\n*.bin big\n')('a.bin'))).toBe('unknown');
    // A path the line does not match, and a line that sets nothing read here, are known.
    expect(needsFilter(await reader('*.bin filter=lfs builtin_x\n')('a.md'))).toBeNull();
    expect(await reader('*.bin builtin_x linguist-generated\n')('a.bin')).toEqual({});
  });

  it('reads thousands of macros that name each other without a call for each', async () => {
    const macros = Array.from({ length: 5000 }, (_, i) => `[attr]m${i} ${i === 0 ? 'filter=lfs' : `m${i - 1}`}`).join('\n');
    const read = createAttributeReader(async (p) => (p === '.gitattributes' ? `${macros}\n*.bin m4999\n` : null));
    expect(needsFilter(await read('a.bin'))).toBe('lfs');
  });
});
