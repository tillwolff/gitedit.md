import { describe, expect, it } from 'vitest';
import { compileGlob, compileGlobs, GLOB_OVER_BUDGET, globBudget, globWarning, MAX_GLOB_CHARACTERS, MAX_GLOB_LENGTH } from '../src/index';

/**
 * What a glob of a repository's settings means, and how long a match takes (review round 3: R3-8, and P2 and P8 of the
 * review of its fixes). The rows follow the list at the top of `src/glob.ts`, one group per rule;
 * `packages/checks/test/glob-picomatch.test.ts` compares generated globs with picomatch.
 */

type Row = readonly [glob: string, matches: readonly string[], others: readonly string[]];

/** What `compileGlob` and a list of this one glob answer wrongly for a row: nothing, when the row holds. */
function wrong([glob, matches, others]: Row): string[] {
  const out: string[] = [];
  const isMatch = compileGlob(glob);
  const list = compileGlobs([glob]);
  for (const path of matches) {
    if (!isMatch(path)) out.push(`${JSON.stringify(glob)} does not match ${JSON.stringify(path)}`);
    if (!list.matches(path)) out.push(`a list with ${JSON.stringify(glob)} does not match ${JSON.stringify(path)}`);
  }
  for (const path of others) {
    if (isMatch(path)) out.push(`${JSON.stringify(glob)} matches ${JSON.stringify(path)}`);
    if (list.matches(path)) out.push(`a list with ${JSON.stringify(glob)} matches ${JSON.stringify(path)}`);
  }
  return out;
}

const rules: Record<string, readonly Row[]> = {
  'a character stands for itself, punctuation too': [
    ['docs/a.md', ['docs/a.md'], ['docs/a.mdx', 'docs/A.md', 'docs/axmd', 'docs', 'a.md']],
    ['docs/Guide (old)/**', ['docs/Guide (old)/a.md', 'docs/Guide (old)'], ['docs/Guide old/a.md', 'docs/Guide /a.md']],
    ['notes (1).md', ['notes (1).md'], ['notes 1.md']],
    ['a+b.md', ['a+b.md'], ['aab.md', 'ab.md', 'aaab.md']],
    ['c++/**', ['c++/a.md', 'c++'], ['c/a.md', 'cc/a.md', 'ccc/a.md']],
    ['a|b', ['a|b'], ['a', 'b']],
    ['x/a|b', ['x/a|b'], ['x/a', 'b']],
    ['price$$.md', ['price$$.md'], ['price.md', 'price$.md']],
    ['a^^b', ['a^^b'], ['ab']],
    ['"a".md', ['"a".md'], ['a.md']],
    ['@#~,=;.md', ['@#~,=;.md'], ['@#~,=;xmd']],
  ],
  '/ separates names; ? is one character and * any number of them, neither takes a /': [
    ['?.md', ['a.md', 'é.md', '..md'], ['ab.md', '.md', 'd/a.md']],
    ['*.md', ['a.md', '.md', '.hidden.md'], ['docs/a.md', 'a.mdx', 'md']],
    ['*', ['a', '.a'], ['a/b']],
    ['docs/*', ['docs/a', 'docs/.a'], ['docs', 'docs/a/b', 'docsa']],
    ['a*b*c', ['abc', 'a-b-c', 'abbc', 'abcbc'], ['ab', 'a/b/c', 'abcd']],
    ['docs/?', ['docs/a'], ['docs/', 'docs/ab', 'docs']],
    ['*/x.md', ['.github/x.md', 'a/x.md'], ['x.md', 'a/b/x.md']],
    // `?` and a set take one UTF-16 unit: an emoji is two.
    ['?.md', [], ['😀.md']],
    ['??.md', ['😀.md', 'ab.md'], ['a.md']],
  ],
  '** as a whole part of the path stands for folders': [
    ['**', ['a', 'a/b/c', '.a/b'], []],
    ['**/x.md', ['x.md', 'a/x.md', 'a/b/x.md'], ['ax.md', 'a/bx.md', 'x.md/a', 'x.mdx']],
    ['docs/**', ['docs/a', 'docs/a/b', 'docs'], ['docsx', 'docsx/a', 'a/docs', 'doc']],
    ['docs/**/x.md', ['docs/x.md', 'docs/a/x.md', 'docs/a/b/x.md'], ['docs', 'docs/x.mdx', 'docsx.md', 'docs/ax.md']],
    ['**/node_modules/**', ['node_modules', 'node_modules/a', 'a/node_modules', 'a/b/node_modules/c/d'], ['node_modules2/a', 'a/xnode_modules/b', 'a/b']],
    ['**/*.md', ['a.md', 'a/b.md', '.md', 'a/.md'], ['a.mdx', 'a.md/b']],
    ['**/*.drawio*', ['a.drawio', 'd/a.drawio.svg'], ['d/a.draw', 'a.drawio/b']],
    ['**/a/b', ['a/b', 'x/a/b'], ['xa/b', 'a/b/c', 'a']],
    // Several such parts in a row count once.
    ['a/**/**/b', ['a/b', 'a/x/b', 'a/x/y/b'], ['ab', 'a']],
    ['**/**', ['a', 'a/b'], []],
    ['**/**/a', ['a', 'x/y/a'], ['xa']],
    ['a/**/*', ['a/b', 'a/b/c'], ['a']],
    // The two exceptions: after a name that ends in `*`, and for a pattern that begins with `/`.
    ['*/**', ['a/b', 'a/b/c'], ['a']],
    ['docs*/**', ['docs1/a', 'docs/a/b'], ['docs1', 'docs']],
    ['x{/**,y}', ['x/a', 'x/a/b', 'xy'], ['x']],
  ],
  '** next to other characters is a *, and so are three or more stars; **.md matches in every folder': [
    ['docs/**.md', ['docs/a.md'], ['docs/a/b.md']],
    ['a**b', ['ab', 'axb'], ['a/b']],
    ['**-x.md', ['a-x.md'], ['d/a-x.md']],
    ['***', ['a'], ['a/b']],
    ['a/***/b', ['a/x/b'], ['a/b', 'a/x/y/b']],
    ['**.md', ['a.md', 'd/e/a.md', '.md'], ['a.mdx', 'a.md/b']],
    ['**.d.ts', ['a.d.ts', 'a/b.d.ts'], ['a.ts']],
    ['./**.md', ['d/a.md'], ['d/a.txt']],
    // An ending is letters, digits and `_`.
    ['**.m-d', ['a.m-d'], ['d/a.m-d']],
  ],
  sets: [
    ['[abc].md', ['a.md', 'c.md'], ['d.md', 'ab.md', '.md']],
    ['[a-c]x', ['ax', 'bx', 'cx'], ['dx', 'x']],
    ['[^abc]', ['d', '!'], ['a']],
    ['[!abc]', ['d', '^', '!'], ['a']],
    ['x[^a]y', ['xby'], ['xay', 'x/y']],
    ['x[!a]y', ['xby'], ['xay', 'x/y']],
    ['a[b/]c', ['abc', 'a/c'], ['adc']],
    // A `]` right after the opening is a member, and `\` takes the next character as a member.
    ['[]a]', [']', 'a'], ['b']],
    ['[^]a]', ['b'], [']', 'a']],
    ['[\\]a]', [']', 'a'], ['\\']],
    ['[a\\-c]', ['-', 'a', 'c'], ['b']],
    ['[a-]', ['a', '-'], ['b']],
    ['[[:alpha:]]x', ['ax', 'Zx'], ['1x', '[x']],
    ['[[:digit:]_]', ['5', '_'], ['a']],
    ['[😀]', ['\ud83d', '\ude00'], ['😀']],
    // A set that only lists characters also matches its own text.
    ['[id].md', ['i.md', 'd.md', '[id].md'], ['id.md']],
    ['[abc].*', ['a.md', '[abc].md'], ['[ab].md']],
    ['[a-c].*', ['b.md'], ['[a-c].md']],
    ['[^ab].*', ['c.md'], ['[^ab].md']],
    // A `[` without a `]` after it, and one whose `]` does not close it, are plain characters.
    ['a[b', ['a[b'], ['ab', 'a']],
    ['a[\\]', ['a[]'], ['a]', 'a']],
    // A range that runs backwards holds nothing.
    ['[z-a]x', [], ['mx', 'zx', 'ax', '-x']],
  ],
  '{a,b} is a choice': [
    ['*.{md,mdx}', ['a.md', 'a.mdx'], ['a.txt', 'd/a.md', 'a.']],
    ['{a,b}', ['a', 'b'], ['ab', '{a,b']],
    ['{a,}x', ['ax', 'x'], ['a', 'bx']],
    ['{,a,}', ['a'], ['b']],
    ['{docs,guides}/**/*.{md,mdx}', ['docs/a.md', 'guides/x/y.mdx'], ['api/a.md', 'docs/a.txt', 'docs']],
    ['{a/b,c}/d', ['a/b/d', 'c/d'], ['a/d', 'b/d']],
    ['{a,{b,c}d}', ['a', 'bd', 'cd'], ['b', 'ad']],
    ['{*.md,*.txt}', ['a.md', 'a.txt'], ['a.png', 'd/a.md']],
    ['x{?,[ab]c}', ['xz', 'xac', 'xbc'], ['x', 'xcc']],
    // Each alternative is read like a pattern of its own.
    ['{**/a,b}', ['a', 'x/a', 'x/y/a', 'b'], ['x/b', 'xa']],
    ['{a/**,b}', ['a', 'a/x', 'a/x/y', 'b'], ['b/x', 'ax']],
    ['{docs/**,README.md}', ['docs', 'docs/a', 'README.md'], ['a/README.md']],
    ['{**,x}', ['a', 'a/b'], []],
    ['**{.md,.txt}', ['a.md', 'a.txt'], ['d/a.md']],
    ['a/**/{b,}', ['a/b', 'a/x/b'], ['a', 'a/x']],
    ['{a.*,b}', ['a.', 'a.x', 'b'], ['a']],
    // Braces without a comma, and a `{` that is never closed, are plain characters.
    ['{a}.md', ['{a}.md'], ['a.md']],
    ['{a,b', ['{a,b'], ['a', 'b']],
    ['a,b}', ['a,b}'], ['a']],
    ['x{a..c}', ['x{a..c}'], ['xa', 'xb']],
    ['{1..3,x}', ['1..3', 'x'], ['1', '2']],
    ['{a,b}+', ['a+', 'b+'], ['a', 'aa', 'ab']],
    ['[ab]+', ['a+', 'b+'], ['a', 'ab']],
  ],
  '\\ takes the next character as it is written': [
    ['\\*.md', ['*.md'], ['a.md']],
    ['a\\?', ['a?'], ['ab']],
    ['\\[a\\]', ['[a]'], ['a']],
    ['\\{a,b\\}', ['{a,b}'], ['a', 'b']],
    ['notes \\(1\\).md', ['notes (1).md'], ['notes 1.md']],
    ['\\!a', ['!a'], ['b', 'a']],
    ['a\\\\b', ['a\\b'], ['ab', 'a\\\\\\b']],
    ['a\\+b/\\*.md', ['a+b/*.md'], ['a+b/c.md']],
    // A letter or digit after it is that letter or digit, not a class.
    ['\\d.md', ['d.md'], ['1.md']],
    ['a\\b', ['ab'], ['a']],
    // At the very end it is a backslash; two are always one.
    ['a\\', ['a\\'], ['a']],
    ['docs/**\\', ['docs/a\\'], ['docs/a', 'docs/x/a\\']],
    ['a\\\\\\\\', ['a\\\\'], ['a\\', 'a']],
    ['a\\\\\\\\\\', ['a\\\\\\'], ['a\\\\']],
    ['**\\/a', ['a', 'x/a'], ['xa']],
  ],
  'a leading ! turns the answer around, a leading ./ is dropped': [
    ['!docs/**', ['src/a', 'docsx'], ['docs/a', 'docs']],
    ['!a', ['b', 'a/b'], ['a']],
    ['!!a', ['a'], ['b']],
    ['!!!a', ['b'], ['a']],
    ['./a.md', ['a.md'], ['b.md']],
    ['././a.md', ['a.md'], ['b.md']],
    ['!./a', ['b'], ['a']],
    ['./!a', ['b'], ['a']],
    ['a!b', ['a!b'], ['a']],
    ['!**.md', ['a.txt', 'd/a.txt'], ['a.md', 'd/a.md']],
    ['!*.md', ['d/a.md', 'a.txt'], ['a.md']],
  ],
  'paths with a line break': [
    ['**', ['a\nb'], []],
    ['!x', ['a\nb'], []],
    ['a?b', ['a\nb'], []],
  ],
};

describe('compileGlob: what a glob means', () => {
  describe.each(Object.entries(rules))('%s', (_rule, rows) => {
    it.each(rows.map((row) => [row[0], row] as const))('%s', (_glob, row) => {
      expect(wrong(row)).toEqual([]);
    });
  });

  it('matches a path written exactly like the glob, whatever the glob is, and never the empty path', () => {
    const globs = ['[a-c]x', '{a}', '**/*.md', '!a', 'a\\*', '(a|b)', '[z-a]', '{a,b', 'a\\', '*', '**', '{a,}', '!x', '[^a]'];
    for (const glob of globs) {
      expect([glob, compileGlob(glob)(glob), compileGlob(glob)('')]).toEqual([glob, true, false]);
      expect([glob, compileGlobs([glob]).matches(glob), compileGlobs([glob]).matches('')]).toEqual([glob, true, false]);
    }
  });

  it('is case-sensitive', () => {
    expect(compileGlob('Docs/*.MD')('Docs/a.MD')).toBe(true);
    expect(compileGlob('Docs/*.MD')('docs/a.md')).toBe(false);
    expect(compileGlob('[a-c]')('B')).toBe(false);
  });

  it('answers the same when it is asked again, and for another glob in between', () => {
    const first = compileGlob('{docs,guides}/**/*.{md,mdx}');
    const second = compileGlob('*a*b*');
    for (let round = 0; round < 3; round++) {
      expect(first('docs/a/b.mdx')).toBe(true);
      expect(second('xaxbx')).toBe(true);
      expect(first('docs/a/b.txt')).toBe(false);
      expect(second('xbxax')).toBe(false);
    }
  });

  it('reads a glob of more than 1,024 characters only as a path', () => {
    const longest = `${'a'.repeat(MAX_GLOB_LENGTH - 1)}*`;
    expect(compileGlob(longest)(`${'a'.repeat(MAX_GLOB_LENGTH - 1)}b`)).toBe(true);
    const tooLong = `${'a'.repeat(MAX_GLOB_LENGTH)}*`;
    expect(compileGlob(tooLong)(`${'a'.repeat(MAX_GLOB_LENGTH)}b`)).toBe(false);
    expect(compileGlob(tooLong)(tooLong)).toBe(true);
    expect(compileGlobs([tooLong, '*.md']).matches(`${'a'.repeat(MAX_GLOB_LENGTH)}b`)).toBe(false);
    expect(compileGlobs([tooLong, '*.md']).matches(tooLong)).toBe(true);
    expect(compileGlobs([tooLong, '*.md']).matches('a.md')).toBe(true);
    expect(globWarning(longest)).toBeNull();
    expect(globWarning(tooLong)).toBe('Not used as a pattern, only as a path written exactly like this: it is longer than 1,024 characters.');
  });
});

/**
 * Globs a documentation repository plausibly has (P8: the list of the review, `plausible.mts`; 15 of them were refused
 * before): each is taken and matches what a person expects.
 */
const endings =
  'png,jpg,jpeg,gif,svg,webp,avif,bmp,ico,tif,tiff,pdf,zip,gz,tar,mp4,mov,webm,mp3,wav,ogg,woff,woff2,ttf,otf,eot,psd,ai,sketch,fig,xd,drawio,drawio.svg';
const plausible: readonly (readonly [glob: string, match: string, other: string])[] = [
  ['**/*.md', 'docs/a.md', 'docs/a.txt'],
  ['docs/**', 'docs/a/b.md', 'src/a.md'],
  ['docs/**/*.md', 'docs/a/b.md', 'docs/a/b.txt'],
  ['**/node_modules/**', 'a/node_modules/x/y.md', 'a/node_modules2/x.md'],
  ['**/_*/**', 'docs/_drafts/a.md', 'docs/drafts/a.md'],
  ['**/.*/**', '.github/a.md', 'github/a.md'],
  ['*.{md,mdx}', 'a.mdx', 'docs/a.md'],
  ['docs/{guides,reference}/**/*.md', 'docs/reference/api/a.md', 'docs/blog/a.md'],
  ['**/CHANGELOG*.md', 'pkg/CHANGELOG-2024.md', 'pkg/changes.md'],
  ['**/*-draft*.md', 'docs/intro-draft2.md', 'docs/intro.md'],
  ['**/*.draft.*', 'docs/a.draft.md', 'docs/a.md'],
  ['**/*_*_*.md', 'docs/a_b_c.md', 'docs/a_b.md'],
  ['2024-*-*-*.md', '2024-05-01-news.md', '2024-05-news.md'],
  ['docs/*-*-*.md', 'docs/a-b-c.md', 'docs/a-b.md'],
  ['**/release-notes-*.*.*.md', 'docs/release-notes-1.2.3.md', 'docs/release-notes-1.2.md'],
  ['v*.*.*/**', 'v1.2.3/a.md', 'v1.2/a.md'],
  ['**/v[0-9]*.[0-9]*.[0-9]*/**', 'docs/v1.20.3/a.md', 'docs/vx.y.z/a.md'],
  ['docs/**/api/**/generated/**', 'docs/x/api/y/generated/a.md', 'docs/x/api/y/a.md'],
  ['**/a/**/b/**/c.md', 'a/b/c.md', 'a/c.md'],
  ['**/archive/**/old/**/*.md', 'x/archive/2020/old/a.md', 'x/archive/2020/a.md'],
  ['notes (1).md', 'notes (1).md', 'notes 1.md'],
  ['docs/Guide (old)/**', 'docs/Guide (old)/a.md', 'docs/Guide old/a.md'],
  ['c++/**', 'c++/a.md', 'c/a.md'],
  ['docs/c++/*.md', 'docs/c++/a.md', 'docs/cc/a.md'],
  ['a+b.md', 'a+b.md', 'aab.md'],
  ['**/*+*.md', 'docs/a+b.md', 'docs/ab.md'],
  ['docs/[!_]*/**', 'docs/guides/a.md', 'docs/_drafts/a.md'],
  [`**/*.{${endings}}`, 'img/a.drawio.svg', 'img/a.md'],
  ['{docs,guides,api,reference,tutorials,examples}/{en,de,fr,es,it,ja}/**', 'api/ja/a.md', 'api/pt/a.md'],
  ['**/*.test.*', 'src/a.test.ts', 'src/a.ts'],
  ['**/*.spec.*', 'src/a.spec.ts', 'src/a.ts'],
  ['**/__*__/**', 'src/__tests__/a.md', 'src/_tests_/a.md'],
  ['**/*.min.*.js', 'dist/app.min.abc.js', 'dist/app.min.js'],
  ['docs/**/*.*.md', 'docs/a/page.de.md', 'docs/a/page.md'],
  ['**/*@*x.png', 'img/logo@2x.png', 'img/logo.png'],
  ['**/translations/*/LC_MESSAGES/*.po', 'app/translations/de/LC_MESSAGES/django.po', 'app/translations/de/django.po'],
  ['*/*/*/*/*.md', 'a/b/c/d/e.md', 'a/b/c/e.md'],
  ['**/*-*-*', 'docs/a-b-c', 'docs/a-b'],
  ['vendor/**/*', 'vendor/a/b', 'vendor'],
  ['!docs/**', 'src/a.md', 'docs/a.md'],
  ['**/README*', 'pkg/README.de.md', 'pkg/index.md'],
  ['docs/**/index.{md,markdown}', 'docs/a/index.markdown', 'docs/a/index.txt'],
  ['**/*.generated.*.md', 'api/a.generated.v2.md', 'api/a.generated.md'],
  ['**/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]-*.md', 'blog/2024-05-01-news.md', 'blog/24-05-01-news.md'],
  ['docs/**/_category_.json', 'docs/a/b/_category_.json', 'docs/a/category.json'],
  ['**/*(copy)*', 'docs/a(copy).md', 'docs/a.md'],
  ['**/Copy of *', 'docs/Copy of a.md', 'docs/a.md'],
  ['**/* - Copy.md', 'docs/a - Copy.md', 'docs/a.md'],
  ['**/* - Copy (*).md', 'docs/a - Copy (2).md', 'docs/a - Copy.md'],
  ['docs/v*/**/v*/**', 'docs/v1/x/v2/a.md', 'docs/v1/x/a.md'],
  ['**/drafts/**/wip-*-*.md', 'a/drafts/b/wip-1-x.md', 'a/drafts/b/wip-1.md'],
];

describe('compileGlob: globs a documentation repository plausibly has', () => {
  it('holds the 51 globs of the review', () => {
    expect(plausible).toHaveLength(51);
    expect(new Set(plausible.map(([glob]) => glob)).size).toBe(51);
  });

  it.each(plausible)('%s is read as a pattern: it matches %s and not %s', (glob, match, other) => {
    expect(wrong([glob, [match], [other]])).toEqual([]);
    // Nothing is refused for its stars, its alternatives or its brackets: within a budget it counts its length.
    const budget = { left: MAX_GLOB_LENGTH };
    const list = compileGlobs([glob], budget);
    expect(list.overBudget).toEqual([]);
    expect(list.matches(match)).toBe(true);
    expect(list.matches(other)).toBe(false);
    // One of them has brackets in a shape picomatch read as a group; it says so, and still matches what it says.
    expect(globWarning(glob) === null).toBe(glob !== '**/*(copy)*');
  });
});

/**
 * Where the answers differ from picomatch's on purpose: the list at the top of `src/glob.ts`, one group per item. What
 * picomatch answered for each row is held in `packages/checks/test/glob-picomatch.test.ts`.
 */
const differences: Record<string, readonly Row[]> = {
  'round brackets and | are plain characters': [
    ['docs/Guide (old)/**', ['docs/Guide (old)/a.md'], ['docs/Guide old/a.md']],
    ['notes (1).md', ['notes (1).md'], ['notes 1.md']],
    ['(a|b).md', ['(a|b).md'], ['a.md', 'b.md']],
    ['docs/@(en|de)/**', ['docs/@(en|de)/a.md'], ['docs/en/a.md']],
    ['?(a).md', ['x(a).md'], ['a.md', '.md']],
    ['*(a)', ['(a)', 'x(a)'], ['a', 'aa']],
    ['+(a)', ['+(a)'], ['a', 'aa']],
    ['x/a|b', ['x/a|b'], ['x/a', 'b']],
  ],
  '+, $, ^ and " are plain characters': [
    ['++?x', ['++ax'], ['+ax', '+++ax']],
    ['{a,b}+', ['a+', 'b+'], ['aa', 'ab', 'a']],
    ['[ab]+', ['a+'], ['ab', 'a']],
    ['price$$.md', ['price$$.md'], ['price.md']],
    ['a^^b', ['a^^b'], ['ab']],
    ['"a".md', ['"a".md'], ['a.md']],
  ],
  'a \\ takes the next character, whatever it is': [
    ['\\d.md', ['d.md'], ['1.md']],
    ['docs\\guide', ['docsguide'], ['docs/guide']],
    ['a\\', ['a\\'], ['a']],
    ['a/\\\\\\', ['a/\\\\'], ['a/\\']],
    ['a/\\\\\\\\', ['a/\\\\'], ['a/\\', 'a/']],
    ['**\\/a', ['a', 'x/a'], ['xa']],
  ],
  sets: [
    ['[!a]', ['b', '!'], ['a']],
    ['docs/[!_]*/**', ['docs/guides/a.md'], ['docs/_drafts/a.md']],
    ['[^[:alpha:]]x', ['1x'], ['/x', 'ax']],
    ['[z-a]x', [], ['mx', 'zx']],
    ['a[\\]', ['a[]'], ['a]', 'a']],
    ['x.[[:alpha:]]', ['x.a'], ['xya']],
  ],
  braces: [
    ['{a', ['{a'], ['a']],
    ['*{', ['a{', '{'], ['a']],
    ['x{a..c}', ['x{a..c}'], ['xa', 'xb']],
    ['{1..3,x}', ['1..3', 'x'], ['1', '2']],
    ['{**/a,b}', ['a', 'x/a', 'b'], ['xa']],
    ['{a/**,b}', ['a', 'a/x', 'b'], ['ax']],
    ['**{.md,.txt}', ['a.md'], ['d/a.md']],
    ['a/**/{b,}', ['a/b', 'a/x/b'], ['a']],
    ['{a.*,b}', ['a.', 'a.x'], ['a']],
  ],
  'a name that ends in a dot, and !**.md': [
    ['*.*', ['a.', 'a.b'], ['a']],
    ['**/*.*', ['a.', 'x/a.'], ['x/a']],
    ['!**.md', ['a.txt', 'd/a.txt'], ['a.md', 'd/a.md']],
  ],
  'three stars': [['***..', ['a..', '..'], ['a.x', 'ab']]],
  'paths with a line break': [
    ['**', ['a\nb'], []],
    ['!x', ['a\nb'], []],
  ],
};

describe('compileGlob: where it differs from picomatch, on purpose', () => {
  describe.each(Object.entries(differences))('%s', (_what, rows) => {
    it.each(rows.map((row) => [row[0], row] as const))('%s', (_glob, row) => {
      expect(wrong(row)).toEqual([]);
    });
  });
});

describe('globWarning', () => {
  it.each([
    '**/*.md',
    'docs/Guide (old)/**',
    'notes (1).md',
    'a|b',
    '(a)',
    'x (a) (b).md',
    '\\(a\\|b\\).md',
    '\\@(a).md',
    '**/* - Copy (*).md',
    'c++/**',
    '{a,b}',
    '{(a),b}',
    '(a|b',
    'a|b)',
    // What the app writes for a page ("Ignore rule on this page"): every glob character with a `\` before it.
    'a\\*b\\?c\\[d\\]\\{e\\}\\(f\\)\\!g\\+h\\@i\\\\j.md',
    'a\\_b',
    'a\\\\d',
    '[\\d]',
    '',
  ])('says nothing about %s', (glob) => {
    expect(globWarning(glob)).toBeNull();
  });

  it.each(['(a|b).md', 'docs/@(a|b)/**', 'docs/(en|de)/**', '?(a).md', '*(a)', '+(a)', '!(a)', 'x/!(a)', '@(a)', '**/*(copy)*', '((a|b))', 'x(a(b|c))'])(
    'says that the round brackets of %s are matched as they are written',
    (glob) => {
      expect(globWarning(glob)).toBe(
        'The round brackets are matched as they are written, not as a group: for alternatives write {a,b}, and \\( and \\) for brackets in a name.',
      );
    },
  );

  it('says what a \\ before a letter or a digit is read as', () => {
    expect(globWarning('docs\\guide\\**')).toBe('A \\ before a letter or a digit changes nothing: \\g is read as g. Folders are separated by /.');
    expect(globWarning('page-\\d.md')).toBe('A \\ before a letter or a digit changes nothing: \\d is read as d. Folders are separated by /.');
    expect(globWarning('v\\1')).toBe('A \\ before a letter or a digit changes nothing: \\1 is read as 1. Folders are separated by /.');
    // The brackets come first: they change more.
    expect(globWarning('\\d(a|b)')).toContain('round brackets');
  });
});

describe('compileGlobs', () => {
  it('matches when some glob of the list matches', () => {
    const list = compileGlobs(['a.md', 'docs/\\(1\\).md', '**/*.txt', '', 'drafts/**']);
    expect(['a.md', 'docs/(1).md', 'docs/\\(1\\).md', 'x/y.txt', 'drafts/a/b.md', 'drafts'].filter((path) => !list.matches(path))).toEqual([]);
    expect(['b.md', 'docs/1.md', 'x/y.md', 'draftsx', ''].filter((path) => list.matches(path))).toEqual([]);
    expect(list.overBudget).toEqual([]);
  });

  it('matches nothing for an empty list', () => {
    expect(compileGlobs([]).matches('a')).toBe(false);
    expect(compileGlobs(['']).matches('')).toBe(false);
  });

  it('turns a negated glob around inside the list', () => {
    const list = compileGlobs(['!a', 'never']);
    expect(list.matches('b')).toBe(true);
    expect(list.matches('a')).toBe(false);
  });

  it('counts the characters of the patterns against the budget and reads what is over it as a path', () => {
    const budget = { left: 9 };
    const list = compileGlobs(['*.md', 'a.md', 'notes \\(1\\).md', '*.txt', '*.png', 'b.md', '?'], budget);
    // Globs without a wildcard cost nothing; `*.md` and `*.txt` use the nine characters up.
    expect(list.overBudget).toEqual([4, 6]);
    expect(budget.left).toBe(0);
    // After the first glob that does not fit, none is compiled: also not a shorter one that would have fitted.
    const short = { left: 5 };
    expect(compileGlobs(['*.md', '*.txt', '?', 'a.md'], short).overBudget).toEqual([1, 2]);
    expect(short.left).toBe(0);
    expect(['x.md', 'a.md', 'notes (1).md', 'x.txt', 'b.md', '*.png', '?'].filter((path) => !list.matches(path))).toEqual([]);
    expect(['x.png', 'c'].filter((path) => list.matches(path))).toEqual([]);
  });

  it('shares one budget between lists', () => {
    const budget = { left: 6 };
    expect(compileGlobs(['a/*'], budget).overBudget).toEqual([]);
    expect(compileGlobs(['b/*', 'c/*'], budget).overBudget).toEqual([1]);
    expect(compileGlobs(['d/*', 'd'], budget).overBudget).toEqual([0]);
  });

  it('starts a file with 16,384 characters of patterns', () => {
    expect(MAX_GLOB_CHARACTERS).toBe(16_384);
    expect(globBudget()).toEqual({ left: 16_384 });
    expect(globBudget()).not.toBe(globBudget());
    expect(GLOB_OVER_BUDGET).toContain('16,384');
    // Sixteen of the longest globs fit, the seventeenth does not.
    const longest = `${'a'.repeat(MAX_GLOB_LENGTH - 1)}*`;
    const list = compileGlobs(
      Array.from({ length: 17 }, () => longest),
      globBudget(),
    );
    expect(list.overBudget).toEqual([16]);
  });

  it('holds a hundred thousand plain paths without asking them one by one', () => {
    const paths = Array.from({ length: 100_000 }, (_, i) => `docs/part-${i}/page.md`);
    const list = compileGlobs(paths, { left: 0 });
    expect(list.overBudget).toEqual([]);
    const started = performance.now();
    let hits = 0;
    for (let i = 0; i < 10_000; i++) if (list.matches(`docs/part-${i * 20}/page.md`)) hits++;
    expect(hits).toBe(5000);
    // Measured: 2 ms for the ten thousand questions. One by one they are a thousand million comparisons: seconds.
    expect(performance.now() - started).toBeLessThan(500);
  });
});

/**
 * Time (P2): the shapes that froze picomatch, and the worst this matcher has. A match walks the path once, so the
 * limits are far above what was measured (in the comments, on a busy machine). The sizes are chosen so that a matcher
 * that took `steps × path × path` or `steps × steps × path` operations would need seconds, not hours: these tests
 * then fail, they do not hang.
 */
describe('compileGlob: time', () => {
  const page = 'docs/guides/getting-started/installing-on-windows.md';
  const longPath = `${'a'.repeat(63)}/`.repeat(16).slice(0, -1);
  const fill = (unit: string, tail = '') => unit.repeat(Math.floor((MAX_GLOB_LENGTH - tail.length) / unit.length)) + tail;
  const group = (alternative: string, count: number) => `{${Array.from({ length: count }, () => alternative).join(',')}}`;

  /** Milliseconds for reading `glob` as the settings do (its warning, its matcher) and asking it for each of `paths`. */
  function time(glob: string, paths: readonly string[]): number {
    const started = performance.now();
    globWarning(glob);
    const isMatch = compileGlob(glob);
    for (const path of paths) isMatch(path);
    return performance.now() - started;
  }

  it('has a path of 1,023 characters to ask about', () => {
    expect(longPath).toHaveLength(1023);
  });

  it('answers the globs that took picomatch seconds and more, in less than a millisecond each', () => {
    // picomatch: 170 ms for a name of 40 plus signs, 2 s for 60, 8 s for 70 (P2 of the review).
    const plus = Array.from({ length: 60 }, (_, i) => `${'+'.repeat(i + 1)}.md`);
    expect(time(`${'++?'.repeat(8)}x`, plus)).toBeLessThan(100);
    expect(compileGlob(`${'++?'.repeat(8)}x`)(`${'++a'.repeat(8)}x`)).toBe(true);
    // picomatch: over a second for a name of 255 `a` with four stars, over a minute with five.
    const names = ['a'.repeat(40), `${'a'.repeat(40)}.md`, `docs/${'a'.repeat(40)}`];
    expect(time('*a*a*a*a*b', names)).toBeLessThan(100);
    expect(time('*a*a*a*a*a*b', names)).toBeLessThan(100);
    expect(time('**/*a*a*a*a*a*b/**', names)).toBeLessThan(100);
    expect(compileGlob('*a*a*a*a*a*b')(`${'a'.repeat(40)}b`)).toBe(true);
    expect(compileGlob('*a*a*a*a*a*b')('a'.repeat(40))).toBe(false);
  });

  it('answers the globs picomatch never finished compiling: the ones that end in backslashes', () => {
    const slow: string[] = [];
    for (const start of ['docs/a', '[', '*', 'a/', 'docs/**/x', '{']) {
      for (let count = 1; count <= 12; count++) {
        const glob = `${start}${'\\'.repeat(count)}`;
        if (time(glob, [page, glob]) > 100) slow.push(glob);
      }
    }
    expect(slow).toEqual([]);
    for (let count = 1; count <= 12; count++) {
      // Two are one backslash, and one at the very end is one too.
      const glob = `docs/a${'\\'.repeat(count)}`;
      expect([count, compileGlob(glob)(`docs/a${'\\'.repeat(Math.ceil(count / 2))}`)]).toEqual([count, true]);
    }
    expect(time(`**/*${'\\'.repeat(1001)}`, [page, longPath])).toBeLessThan(100);
  });

  it.each([
    // Measured for the 1,023-character path: 6 ms for the slowest (stars and question marks), most under 1 ms.
    ['plain characters', 'a'.repeat(MAX_GLOB_LENGTH)],
    ['stars and letters', fill('*a', 'b')],
    ['stars and letters, to the end', fill('*a', '*')],
    ['stars and question marks', fill('*?')],
    ['many **', fill('**/a/', '**')],
    ['many ** and stars', fill('**/*a*/')],
    // Every alternative keeps its `**` going over the whole path.
    ['a group of **/a', group('**/a', 204)],
    ['a group of **', group('**', 341)],
    ['a group of stars', group('*', 511)],
    ['three groups of stars', group('*', 170) + group('*', 169) + group('*', 169)],
    ['a star before a large group', `*${group('a', 511)}`],
    ['groups of ? and *', fill('{*,?}')],
    ['groups in groups', `${'{*,'.repeat(255)}a${'}'.repeat(255)}`],
    ['groups that are never closed', '{a,'.repeat(341)],
    ['sets and stars', fill('[a-z]*')],
    ['sets that also match their own text', fill('[abc]', '*')],
    ['sets that are never closed', '['.repeat(MAX_GLOB_LENGTH)],
    ['classes that are never closed', '[[:'.repeat(341)],
    ['round brackets', fill('*(a|', ')')],
  ])('answers the longest allowed glob in milliseconds: %s', (_name, glob) => {
    expect(glob.length).toBeLessThanOrEqual(MAX_GLOB_LENGTH);
    expect(glob.length).toBeGreaterThan(MAX_GLOB_LENGTH - 8);
    expect(time(glob, [page, longPath, 'a'.repeat(1023), 'ab'.repeat(511), `${'+'.repeat(70)}.md`])).toBeLessThan(500);
  });

  it('takes time in proportion to the path: four times the path is not sixteen times the time', () => {
    const isMatch = compileGlob(group('**/a', 40));
    const measure = (path: string) => {
      let best = Infinity;
      for (let round = 0; round < 7; round++) {
        const started = performance.now();
        isMatch(path);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    measure('b'.repeat(1000));
    const short = measure('b'.repeat(1000));
    const long = measure('b'.repeat(4000));
    // Measured 3.9 to 4.2 (0.1 ms and 0.4 ms).
    expect(long / short).toBeLessThan(8);
    expect(long).toBeLessThan(1000);
  });

  it('takes time in proportion to the glob: four times the glob is not sixteen times the time', () => {
    const path = 'b'.repeat(1000);
    const measure = (glob: string) => {
      const isMatch = compileGlob(glob);
      let best = Infinity;
      for (let round = 0; round < 7; round++) {
        const started = performance.now();
        isMatch(path);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    measure(group('**/a', 50));
    const short = measure(group('**/a', 50));
    const long = measure(group('**/a', 200));
    expect(long / short).toBeLessThan(8);
    expect(long).toBeLessThan(1000);
  });
});
