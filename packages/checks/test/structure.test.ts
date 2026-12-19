import { describe, expect, it } from 'vitest';
import { applyEdits } from '@gitedit/text';
import { planAutofix } from '../src/index';
import { applyFix, check, covered } from './helpers';

/** Structure and Markdown hygiene rules (FR-CHECK-16, FR-AI-05). */

describe('structure/heading-skip, multiple-h1, empty-heading, duplicate-slug', () => {
  it('reports a skipped level on the heading, not the first heading', () => {
    const text = '## Start at two\n\n# Title\n\n### Deep\n\n## Back\n\n#### Deeper\n';
    const ps = check(text, 'structure/heading-skip');
    expect(ps.map((p) => [covered(text, p), p.message, p.severity])).toEqual([
      ['### Deep', 'Heading level skipped: H1 to H3.', 'warning'],
      ['#### Deeper', 'Heading level skipped: H2 to H4.', 'warning'],
    ]);
  });

  it('reports every extra H1 with the first as related; a front matter title does not count', () => {
    const text = '---\ntitle: Front title\n---\n\n# First\n\nText\n\nSecond\n======\n';
    const [p, ...rest] = check(text, 'structure/multiple-h1');
    expect(rest).toEqual([]);
    expect(covered(text, p!)).toBe('Second\n======');
    expect(p!.related).toEqual([{ page: 'docs/page.md', from: text.indexOf('# First'), to: text.indexOf('# First') + 7, message: 'The first H1 heading.' }]);
    expect(check('---\ntitle: T\n---\n\n# Only\n', 'structure/multiple-h1')).toEqual([]);
  });

  it('counts only page-level H1 headings, not H1s inside quotes or list items', () => {
    const text = '# Title\n\n> # Quoted title\n\n- # In a list\n\n  # Nested deeper\n\nText.\n';
    expect(check(text, 'structure/multiple-h1')).toEqual([]);
    const two = '> # Quoted\n\n# First\n\n# Second\n';
    const ps = check(two, 'structure/multiple-h1');
    expect(ps.map((p) => covered(two, p))).toEqual(['# Second']);
    expect(ps[0]!.related?.[0]).toMatchObject({ from: two.indexOf('# First'), message: 'The first H1 heading.' });
  });

  it('reports empty headings but not image-only headings', () => {
    const text = '#\n\n## ##\n\n### ![Logo](l.png)\n\n## Fine\n';
    expect(check(text, 'structure/empty-heading').map((p) => covered(text, p))).toEqual(['#', '## ##']);
  });

  it('reports headings whose anchor repeats an earlier one', () => {
    const text = '## Setup\n\nA\n\n## Setup\n\n## Set-up\n\n## Other\n';
    const ps = check(text, 'structure/duplicate-slug');
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['## Setup', 'Another heading on this page has the anchor #setup, so links to it always go to the first one.'],
    ]);
    expect(ps[0]!.from).toBe(text.lastIndexOf('## Setup'));
    expect(ps[0]!.related?.[0]).toMatchObject({ from: 0, to: 8 });
  });

  it('reports repeated anchors among siblings only (a changelog repeats "New" under every version)', () => {
    const text = [
      '# Changelog',
      '## 1.1.0',
      '### New',
      '### Fixed',
      '## 1.0.0',
      '### New',
      '### Fixed',
      '### New',
      '#### Details',
      '### Notes',
      '#### Details',
      '',
    ].join('\n\n');
    const ps = check(text, 'structure/duplicate-slug');
    expect(ps.map((p) => [covered(text, p), p.line])).toEqual([['### New', text.slice(0, text.lastIndexOf('### New')).split('\n').length]]);
    expect(ps[0]!.related?.[0]).toMatchObject({ from: text.indexOf('### New', text.indexOf('## 1.0.0')) });
  });

  it('ignores headings invented by conflict markers', () => {
    const text = '# Title\n\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n';
    expect(check(text, 'structure/multiple-h1')).toEqual([]);
  });
});

describe('structure/table-columns', () => {
  it('reports rows with more or fewer cells than the header', () => {
    const text = '| a | b |\n| - | - |\n| 1 | 2 |\n| 1 | 2 | 3 |\n| only |\n';
    const ps = check(text, 'structure/table-columns');
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['| 1 | 2 | 3 |', 'This table row has 3 cells, but the header has 2.'],
      ['| only |', 'This table row has 1 cell, but the header has 2.'],
    ]);
  });

  it('counts escaped pipes as text', () => {
    expect(check('| a | b |\n| - | - |\n| x \\| y | z |\n', 'structure/table-columns')).toEqual([]);
  });
});

describe('structure/code-language and structure/invalid-data-block', () => {
  it('reports fenced code without a language on the opening fence, never indented code', () => {
    const text = '```\nplain\n```\n\n~~~\ntilde\n~~~\n\n    indented code\n\n```sh\nls\n```\n';
    const ps = check(text, 'structure/code-language');
    expect(ps.map((p) => [covered(text, p), p.severity])).toEqual([
      ['```', 'info'],
      ['~~~', 'info'],
    ]);
  });

  it('reports JSON and YAML examples that do not parse, on the offending line', () => {
    const text = '```json\n{\n  "a": 1,\n  "b": 2,,\n}\n```\n\n```yaml\nkey: value\n  bad: indent\n```\n\n```json\n{ "ok": true }\n```\n';
    const ps = check(text, 'structure/invalid-data-block');
    expect(ps.map((p) => [covered(text, p), p.message])).toEqual([
      ['  "b": 2,,', 'This JSON example is not valid JSON (line 3 of the block).'],
      ['key: value', 'This YAML example is not valid YAML (line 1 of the block).'],
    ]);
  });

  it('accepts JSON with comments, elided and templated examples, empty blocks and multi-document YAML', () => {
    const text = [
      '```json\n{\n  // comment\n  "a": "http://x" /* note */\n}\n```',
      '```json\n{ "a": 1, ... }\n```',
      '```yaml\nimage: {{ .Values.image }}\n```',
      '```json\n```',
      '```yaml\na: 1\n---\nb: 2\n```',
    ].join('\n\n');
    expect(check(text, 'structure/invalid-data-block')).toEqual([]);
  });

  it('reads a YAML example of 30,000 keys at once (R3-14)', () => {
    // The YAML library's check for a key written twice held every key against all keys before it: 9 s for this
    // example, on every check of its page. Measured now: 0.5 s, half of it the Markdown parser for the page.
    const text = `# T\n\n\`\`\`yaml\n${Array.from({ length: 30_000 }, (_, i) => `k${i}: 1`).join('\n')}\n\`\`\`\n`;
    const started = performance.now();
    expect(check(text, 'structure/invalid-data-block')).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('refuses a YAML example of 3,000 %TAG lines before 3,000 documents at once (R3-17)', () => {
    // After a `%YAML 1.1` line the YAML library gave every document its own copy of every handle: 3.5 s and 0.6 GB
    // for this example of 49 KB, 15 s and 2.3 GB for twice as much, on every check of its page.
    const tags = Array.from({ length: 3000 }, (_, i) => `%TAG !${i.toString(36).padStart(2, '0')}! p`).join('\n');
    const text = `# T\n\n\`\`\`yaml\n%YAML 1.1\n${tags}\n${'---\n'.repeat(3000)}\`\`\`\n`;
    const started = performance.now();
    const ps = check(text, 'structure/invalid-data-block');
    expect(performance.now() - started).toBeLessThan(2500);
    // At the directive that is one too many for a document: 9 characters and 92 lines of 11 are 1,021.
    expect(ps.map((p) => p.message)).toEqual(['This YAML example is not valid YAML (line 94 of the block).']);
  });

  it('refuses a YAML example of 50,000 documents behind a few %TAG lines at once (R3-17)', { timeout: 120_000 }, () => {
    // Directives of 1,021 characters, in force for every document behind them: 1.9 s and 0.5 GB for this example
    // of 196 KB before.
    const tags = Array.from({ length: 92 }, (_, i) => `%TAG !${i.toString(36).padStart(2, '0')}! p`).join('\n');
    const text = `# T\n\n\`\`\`yaml\n%YAML 1.1\n${tags}\n${'---\n'.repeat(50_000)}\`\`\`\n`;
    const started = performance.now();
    const ps = check(text, 'structure/invalid-data-block');
    expect(performance.now() - started).toBeLessThan(2500);
    // At the document that takes them over a million characters, counted for every document: the 980th.
    expect(ps.map((p) => p.message)).toEqual([`This YAML example is not valid YAML (line ${93 + 980} of the block).`]);
  });

  it('counts the directives of a YAML example for every tag of its document as well (review of R3-17)', () => {
    // The YAML library pays for the directives once for every tag, and the one reader counts what it pays although
    // an example is never turned into values: a `%TAG` line of 1,000 characters may stand before 999 tags.
    const example = (tags: number): string =>
      `# T\n\n\`\`\`yaml\n%TAG !e! tag:${'A'.repeat(987)}\n---\n${Array.from({ length: tags }, (_, i) => `k${i}: !e!t ${i}\n`).join('')}\`\`\`\n`;
    expect(check(example(999), 'structure/invalid-data-block')).toEqual([]);
    // One more: reported at the line of the document.
    expect(check(example(1000), 'structure/invalid-data-block').map((p) => p.message)).toEqual(['This YAML example is not valid YAML (line 2 of the block).']);
    // What a person writes is far from it: a usual `%TAG` line before 5,000 tags, and any number without a directive.
    const usual = `# T\n\n\`\`\`yaml\n%YAML 1.2\n%TAG !e! tag:example.com,2000:\n---\n${'- !e!t 1\n'.repeat(5000)}\`\`\`\n\n\`\`\`yaml\n${'- !Ref a\n'.repeat(20_000)}\`\`\`\n`;
    expect(check(usual, 'structure/invalid-data-block')).toEqual([]);
  });

  it('reports a key written twice in a YAML example on its line, and accepts any number of aliases', () => {
    const twice = '```yaml\nservices:\n  web:\n    image: a\n    ports: [80]\n    image: b\n```\n';
    expect(check(twice, 'structure/invalid-data-block').map((p) => [covered(twice, p), p.message])).toEqual([
      ['    image: b', 'This YAML example is not valid YAML (line 5 of the block).'],
    ]);
    // An example is never turned into values, so the limit for a page's front matter does not apply to it.
    const aliases = `\`\`\`yaml\nbase: &base {a: 1}\n${Array.from({ length: 300 }, (_, i) => `k${i}: *base`).join('\n')}\n\`\`\`\n`;
    expect(check(aliases, 'structure/invalid-data-block')).toEqual([]);
  });
});

describe('structure/front-matter', () => {
  it('reports invalid YAML as an error on the failing line', () => {
    const text = '---\ntitle: ok\ndescription: [unclosed\n---\n\n# T\n';
    const [p] = check(text, 'structure/front-matter');
    expect(p!.severity).toBe('error');
    expect(p!.message).toMatch(/^The front matter is not valid YAML \(line \d\)\.$/);
    expect(p!.from).toBeGreaterThan(3);
    expect(p!.to).toBeLessThanOrEqual(text.indexOf('\n---\n', 4));
  });

  it('names the page line of the YAML error, like its Problems row and the Read view’s properties', () => {
    // Regression: the message named the line inside the YAML (one less: without the opening `---`).
    for (const [text, line] of [
      ['---\ntitle: x\nbad: [unclosed\n---\n\n# T\n', 3],
      ['---\ntitle: "unclosed\n---\n\n# T\n', 2],
      ['---\na: 1\na: 2\n---\n', 3],
    ] as const) {
      const [p] = check(text, 'structure/front-matter');
      expect(covered(text, p!).length).toBeGreaterThan(0);
      expect(p!.line).toBe(line);
      expect(p!.message).toBe(`The front matter is not valid YAML (line ${line}).`);
    }
  });

  it('reports front matter that is not a mapping', () => {
    const [p] = check('---\njust a string\n---\n\nText\n', 'structure/front-matter');
    expect(p!.message).toBe('The front matter should be a list of “key: value” lines.');
  });

  it('reports missing required fields as a warning (page-level without front matter)', () => {
    const config = JSON.stringify({ frontMatter: { required: ['title', 'owner'] } });
    const text = '---\ntitle: T\nowner: ""\n---\n\nText\n';
    const [p] = check(text, 'structure/front-matter', { config });
    expect(p).toMatchObject({ from: 0, to: 3, severity: 'warning', message: 'The front matter has no “owner”, which this repository requires.' });
    const [q] = check('Text only\n', 'structure/front-matter', { config });
    expect(q).toMatchObject({
      from: 0,
      to: 0,
      severity: 'warning',
      message: 'This page has no front matter with “title”, “owner”, which this repository requires.',
    });
    expect(check('---\ntitle: T\nowner: me\n---\n', 'structure/front-matter', { config })).toEqual([]);
  });
});

describe('structure/bare-url', () => {
  it('reports literal URLs and emails with an autofix to <…>, www. without a fix, never inside raw syntax', () => {
    const text = 'Go to https://example.com/a, mail me@example.com or www.example.com. {{< x src="https://example.com/b" >}} <https://ok.example>\n';
    const ps = check(text, 'structure/bare-url');
    expect(ps.map((p) => [covered(text, p), p.message, p.fixes.map((f) => f.label)])).toEqual([
      ['https://example.com/a', 'This web address is written as plain text.', ['Change to <https://example.com/a>']],
      ['me@example.com', 'This email address is written as plain text.', ['Change to <me@example.com>']],
      ['www.example.com', 'This web address is written as plain text.', []],
    ]);
    expect(applyEdits(text, planAutofix(text, ps).edits)).toContain('Go to <https://example.com/a>, mail <me@example.com> or www.example.com.');
  });

  it('offers <…> only when it makes an autolink: other emails get a link fix that Autofix does not apply', () => {
    const long = `a@${'x'.repeat(64)}.com`;
    const text = `Mail ops@my_host.example.com, a@b_c.d.example or ${long} now.\n`;
    const ps = check(text, 'structure/bare-url');
    expect(ps.map((p) => [covered(text, p), p.fixes.map((f) => [f.label, f.autofix])])).toEqual([
      ['ops@my_host.example.com', [['Change to [ops@my_host.example.com](mailto:ops@my_host.example.com)', false]]],
      ['a@b_c.d.example', [['Change to [a@b_c.d.example](mailto:a@b_c.d.example)', false]]],
      [long, [[`Change to [${long}](mailto:${long})`, false]]],
    ]);
    expect(planAutofix(text, ps).edits).toEqual([]);
    // The link fix gives a real link, which the rule does not report again.
    const fixed = applyFix(text, ps[0]!);
    expect(fixed).toBe(`Mail [ops@my_host.example.com](mailto:ops@my_host.example.com), a@b_c.d.example or ${long} now.\n`);
    expect(check(fixed, 'structure/bare-url').map((p) => covered(fixed, p))).toEqual(['a@b_c.d.example', long]);
    // Valid ones still become autolinks, and the result is clean.
    const ok = 'Mail ops@host.example.com or see https://example.com/a_b?x=1.\n';
    const done = applyEdits(ok, planAutofix(ok, check(ok, 'structure/bare-url')).edits);
    expect(done).toBe('Mail <ops@host.example.com> or see <https://example.com/a_b?x=1>.\n');
    expect(check(done, 'structure/bare-url')).toEqual([]);
  });
});

describe('structure/trailing-whitespace', () => {
  it('reports trailing spaces and tabs with an autofix, never hard breaks, code, front matter or HTML', () => {
    const text = [
      '---',
      'title: T   ',
      '---',
      '',
      'Line with one space ',
      'hard break  ',
      'continues here.\t',
      'last line of paragraph   ',
      '',
      '```',
      'code   ',
      '```',
      '',
      '<div>   ',
      '</div>',
      '',
      '   ',
      'end',
    ].join('\n');
    const ps = check(text, 'structure/trailing-whitespace');
    expect(ps.map((p) => [p.line, JSON.stringify(covered(text, p))])).toEqual([
      [5, '" "'],
      [7, '"\\t"'],
      [8, '"   "'],
      [17, '"   "'],
    ]);
    expect(ps[0]!.fixes).toEqual([{ label: 'Remove trailing whitespace', edits: [{ from: ps[0]!.from, to: ps[0]!.to, insert: '' }], autofix: true }]);
    const fixed = applyEdits(text, planAutofix(text, ps).edits);
    expect(fixed).toContain('Line with one space\nhard break  \ncontinues here.\nlast line of paragraph\n');
    expect(check(fixed, 'structure/trailing-whitespace')).toEqual([]);
  });
});

describe('structure/empty-page', () => {
  it('reports pages with only front matter or whitespace (page-level)', () => {
    expect(check('---\ntitle: T\n---\n\n  \n', 'structure/empty-page')).toMatchObject([{ from: 0, to: 0, message: 'This page has no content yet.' }]);
    expect(check('', 'structure/empty-page')).toHaveLength(1);
    expect(check('# Title\n', 'structure/empty-page')).toEqual([]);
  });
});

describe('fix application', () => {
  it('applyFix helper sanity', () => {
    const text = 'x  \n';
    const [p] = check(text, 'structure/trailing-whitespace');
    expect(applyFix(text, p!)).toBe('x\n');
  });
});
