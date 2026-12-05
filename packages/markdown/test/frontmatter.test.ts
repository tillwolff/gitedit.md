import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parse as parseYaml } from 'yaml';
import { applyEdits, decode, encode } from '@gitedit/text';
import { editFrontMatter, extractTitle, fileNameTitle, parse, parseFrontMatter, readFrontMatter, scanFrontMatter, titleFromDocument } from '../src/index';

const fm = (yaml: string, body = '\n# Body\n'): string => `---\n${yaml}\n---\n${body}`;

describe('scanFrontMatter (fast path)', () => {
  it('reads flat keys and types like YAML 1.2 core', () => {
    const text = fm(
      [
        'title: Deploy to production',
        'description: "Ship a \\"release\\" \\u00e9"',
        "owner: '@platform-team'",
        'status: published # comment',
        'last_reviewed: 2026-09-12',
        'tags: [deploy, "ops", \'x y\']',
        'order: 3',
        'ratio: 0.5',
        'draft: false',
        'empty:',
        'tilde: ~',
        'url: https://example.com/a#b',
        '# full-line comment',
        '',
      ].join('\n'),
    );
    const scan = scanFrontMatter(text);
    expect(scan.present).toBe(true);
    expect(scan.needsFullParse).toBe(false);
    expect({ ...scan.values }).toEqual({
      title: 'Deploy to production',
      description: 'Ship a "release" é',
      owner: '@platform-team',
      status: 'published',
      last_reviewed: '2026-09-12',
      tags: ['deploy', 'ops', 'x y'],
      order: 3,
      ratio: 0.5,
      draft: false,
      empty: null,
      tilde: null,
      url: 'https://example.com/a#b',
    });
    expect({ ...scan.values }).toEqual(parseYaml(scan.raw));
    expect(text.slice(scan.range!.from, scan.range!.to)).toBe(`---\n${scan.raw}\n---`);
  });

  it.each([
    ['nested map', 'a:\n  b: 1'],
    ['block sequence', 'tags:\n- a\n- b'],
    ['block scalar', 'text: |\n  hello'],
    ['anchor', 'a: &x 1'],
    ['duplicate key', 'a: 1\na: 2'],
    ['multi-line quoted', 'a: "x\n  y"'],
    ['flow map', 'a: {b: 1}'],
    ['mixed flow seq', 'a: [1, b]'],
    ['nested mapping in plain', 'a: b: c'],
    ['root scalar', 'just text'],
  ])('flags %s for the yaml fallback', (_name, yaml) => {
    expect(scanFrontMatter(fm(yaml)).needsFullParse).toBe(true);
  });

  it('recognizes the block exactly like parse()', () => {
    for (const text of [
      '---\n---\n',
      '---  \na: 1\n---\t\nx',
      '--- \na: 1\n---',
      '---\na: 1\n...\n',
      '----\na: 1\n----\n',
      ' ---\na: 1\n---\n',
      'x\n---\na: 1\n---\n',
    ]) {
      const scan = scanFrontMatter(text);
      const doc = parse(text);
      expect([text, scan.present]).toEqual([text, doc.frontMatter !== null]);
      const fmDoc = doc.frontMatter;
      expect([scan.range, scan.raw, scan.valueRange]).toEqual(fmDoc ? [fmDoc.range, fmDoc.raw, fmDoc.valueRange] : [null, '', null]);
    }
  });

  it('agrees with yaml.parse whenever it does not ask for a full parse (property)', () => {
    const key = fc.constantFrom('title', 'tags', 'a', 'b_c', 'my key', 'x.y', 'order', 'draft', 'k-1');
    const value = fc.constantFrom(
      'plain text',
      'a#b',
      'a # c',
      '"dq \\" \\\\ \\t \\u00e9"',
      "'it''s'",
      "''",
      '""',
      '42',
      '-7',
      '0x1F',
      '0o17',
      '1e3',
      '.5',
      '+1.5',
      '.inf',
      '-.Inf',
      '.nan',
      'true',
      'False',
      'NULL',
      '~',
      '',
      '[a, b]',
      '[ "a, b" , \'c\' ]',
      '[]',
      '[a,]',
      '[1, 2]',
      '[a: b]',
      '{a: 1}',
      '2026-09-12',
      'a: b',
      'a:b',
      '-x',
      '- x',
      ':x',
      '@x',
      '`x`',
      '%x',
      '!tag x',
      '&a x',
      '*a',
      '|',
      '"unterminated',
      '"x" y',
      'x]',
      ',x',
      'é ü',
    );
    const line = fc.oneof(
      fc.tuple(key, value).map(([k, v]) => (v === '' ? `${k}:` : `${k}: ${v}`)),
      fc.constantFrom('# comment', '', '  indented: 1', '...', 'no colon'),
    );
    fc.assert(
      fc.property(fc.array(line, { maxLength: 8 }), (lines) => {
        const raw = lines.join('\n');
        const scan = scanFrontMatter(`---\n${raw}\n---\n`);
        expect(scan.present).toBe(true);
        let expected: unknown;
        let invalid = false;
        try {
          expected = parseYaml(raw, { logLevel: 'error' }) ?? {};
        } catch {
          invalid = true;
        }
        // Invalid YAML must never be reported as read; otherwise the flat values equal yaml.parse.
        expect(invalid && !scan.needsFullParse).toBe(false);
        const trusted = !invalid && !scan.needsFullParse;
        expect(trusted ? { ...scan.values } : null).toEqual(trusted ? expected : null);
      }),
      { numRuns: 1500 },
    );
  });

  it('readFrontMatter falls back to yaml', () => {
    expect(readFrontMatter(fm('a:\n  b: 1')).data).toEqual({ a: { b: 1 } });
    expect(readFrontMatter(fm('a: [unclosed')).error).toBeTruthy();
    expect(readFrontMatter('# none').present).toBe(false);
  });
});

describe('parseFrontMatter (key order and ranges)', () => {
  it('reports entries in order with exact key/value ranges', () => {
    const text = fm('title: "Deploy guide"   # shown in tree\ntags: [ops, k8s]\nempty:\nlist:\n  - x\n  - y\nlast: end');
    const doc = parseFrontMatter(text)!;
    expect(doc.rootKind).toBe('block-map');
    expect(
      doc.entries.map((e) => [
        e.key,
        e.style,
        text.slice(e.keyRange.from, e.keyRange.to),
        e.valueRange ? text.slice(e.valueRange.from, e.valueRange.to) : null,
        e.value,
      ]),
    ).toEqual([
      ['title', 'double-quoted', 'title', '"Deploy guide"', 'Deploy guide'],
      ['tags', 'flow-seq', 'tags', '[ops, k8s]', ['ops', 'k8s']],
      ['empty', 'empty', 'empty', null, null],
      ['list', 'block-seq', 'list', '- x\n  - y', ['x', 'y']],
      ['last', 'plain', 'last', 'end', 'end'],
    ]);
    expect(doc.entries.map((e) => text.slice(e.lineRange.from, e.lineRange.to))).toEqual([
      'title: "Deploy guide"   # shown in tree\n',
      'tags: [ops, k8s]\n',
      'empty:\n',
      'list:\n  - x\n  - y\n',
      'last: end',
    ]);
  });

  it('reports YAML errors with a line', () => {
    const doc = parseFrontMatter(fm('a: 1\nb: [x\n'))!;
    expect(doc.error?.line).toBeGreaterThanOrEqual(2);
    expect(doc.data).toBeNull();
  });
});

describe('editFrontMatter (byte-exact CST edits, FR-EDIT-13)', () => {
  const base = fm(
    'title: "Deploy guide"   # shown in tree\nowner: team-a\nquote: \'single\'\ntags: [ops, k8s]\nlist:\n- x\n- y\nbody: |\n  line1\n  line2\nlast: end',
    '\nBody text\n',
  );

  const changedOnly = (before: string, after: string, edit: { from: number; to: number; insert: string }): void => {
    expect(after).toBe(before.slice(0, edit.from) + edit.insert + before.slice(edit.to));
  };

  it.each([
    ['owner', 'team-b', 'owner: team-b\n'],
    ['title', 'Deploy guide (v2)', 'title: "Deploy guide (v2)"   # shown in tree\n'],
    ['quote', "it's", "quote: 'it''s'\n"],
    ['owner', 'a: b', "owner: 'a: b'\n"],
    ['owner', 'true', "owner: 'true'\n"],
    ['owner', 42, 'owner: 42\n'],
    ['owner', false, 'owner: false\n'],
    ['owner', null, 'owner: null\n'],
    ['tags', ['ops', 'k8s', 'new tag'], 'tags: [ops, k8s, new tag]\n'],
    ['list', ['x', 'z'], 'list:\n- x\n- z\n'],
    ['body', 'one line', 'body: one line\n'],
    ['body', 'a\nb\n', 'body: |\n  a\n  b\n'],
    ['last', 'fin', 'last: fin'],
  ] as const)('set %s = %j changes only that entry', (key, value, expectedLine) => {
    const res = editFrontMatter(base, { op: 'set', key, value: value as never })!;
    expect(res.edits).toHaveLength(1);
    changedOnly(base, res.text, res.edits[0]!);
    expect(res.text.includes(expectedLine)).toBe(true);
    const before = parseYaml(parseFrontMatter(base)!.raw);
    const after = parseYaml(parseFrontMatter(res.text)!.raw);
    expect(after).toEqual({ ...before, [key]: value });
    // Lines of other entries are byte-identical.
    const otherLines = (t: string): string[] => t.split('\n').filter((l) => !l.startsWith(key) && !/^(- |  )/.test(l));
    expect(otherLines(res.text)).toEqual(otherLines(base));
  });

  it('adds keys after the last entry and removes keys with their lines', () => {
    const added = editFrontMatter(base, { op: 'set', key: 'status', value: 'draft' })!;
    expect(added.text).toBe(base.replace('last: end\n---', 'last: end\nstatus: draft\n---'));
    const removedMiddle = editFrontMatter(base, { op: 'remove', key: 'owner' })!;
    expect(removedMiddle.text).toBe(base.replace('owner: team-a\n', ''));
    const removedBlock = editFrontMatter(base, { op: 'remove', key: 'list' })!;
    expect(removedBlock.text).toBe(base.replace('list:\n- x\n- y\n', ''));
    const removedLast = editFrontMatter(base, { op: 'remove', key: 'last' })!;
    expect(removedLast.text).toBe(base.replace('\nlast: end', ''));
    expect(editFrontMatter(base, { op: 'remove', key: 'missing' })!.edits).toEqual([]);
    expect(editFrontMatter(base, { op: 'set', key: 'owner', value: 'team-a' })!.edits).toEqual([]);
  });

  it('creates, fills and empties the block', () => {
    expect(editFrontMatter('# Title\n', { op: 'set', key: 'title', value: 'New' })!.text).toBe('---\ntitle: New\n---\n# Title\n');
    expect(editFrontMatter('---\n---\nx', { op: 'set', key: 'a', value: 1 })!.text).toBe('---\na: 1\n---\nx');
    expect(editFrontMatter('---\na: 1\n---\nx', { op: 'remove', key: 'a' })!.text).toBe('---\n---\nx');
    expect(editFrontMatter('---\nempty:\n---\n', { op: 'set', key: 'empty', value: 'v' })!.text).toBe('---\nempty: v\n---\n');
  });

  it('refuses invalid YAML and non-mapping roots', () => {
    expect(editFrontMatter(fm('a: [x'), { op: 'set', key: 'a', value: 1 })).toBeNull();
    expect(editFrontMatter(fm('- a\n- b'), { op: 'set', key: 'a', value: 1 })).toBeNull();
    expect(editFrontMatter(fm('{a: 1}'), { op: 'set', key: 'b', value: 1 })).toBeNull();
  });

  it('round-trips CRLF and BOM files through the codec', () => {
    const raw = '\uFEFF---\r\ntitle: Old   # c\r\ntags: [a]\r\n---\r\n\r\n# Old\r\n';
    const { text, encoding } = decode(new TextEncoder().encode(raw));
    const res = editFrontMatter(text, { op: 'set', key: 'title', value: 'New title' })!;
    const out = encode(applyEdits(text, res.edits), encoding);
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(out)).toBe('\uFEFF---\r\ntitle: New title   # c\r\ntags: [a]\r\n---\r\n\r\n# Old\r\n');
  });

  it('random set/remove edits keep every other line and produce the expected data (property)', () => {
    const key = fc.constantFrom('title', 'owner', 'tags', 'order', 'new_key', 'draft');
    const value = fc.oneof(
      fc.string({ maxLength: 12 }),
      fc.constantFrom('a: b', '#x', 'true', '1.5', "it's", '"q"', ' padded ', 'multi\nline', '- dash', '@at'),
      fc.integer({ min: -1000, max: 1000 }),
      fc.boolean(),
      fc.constant(null),
      fc.array(fc.constantFrom('a', 'b c', 'd,e', "f'g", '1'), { maxLength: 3 }),
    );
    const edit = fc.oneof(
      fc.tuple(key, value).map(([k, v]) => ({ op: 'set' as const, key: k, value: v })),
      key.map((k) => ({ op: 'remove' as const, key: k })),
    );
    const start = fm('title: "Deploy"  # c\nowner: team-a\ntags: [x, y]\norder: 3\nlist:\n  - p\n  - q', '\nBody\n');
    fc.assert(
      fc.property(fc.array(edit, { maxLength: 5 }), (edits) => {
        let text = start;
        let data = parseYaml(parseFrontMatter(text)!.raw) as Record<string, unknown>;
        for (const e of edits) {
          const res = editFrontMatter(text, e);
          expect(res).not.toBeNull();
          expect(res!.edits.length).toBeLessThanOrEqual(1);
          const ed = res!.edits[0];
          expect(res!.text).toBe(ed ? text.slice(0, ed.from) + ed.insert + text.slice(ed.to) : text);
          text = res!.text;
          data = { ...data };
          if (e.op === 'set') data[e.key] = e.value;
          else delete data[e.key];
          expect(parseYaml(parseFrontMatter(text)!.raw) ?? {}).toEqual(data);
          expect(text.endsWith('---\n\nBody\n')).toBe(true);
        }
      }),
      { numRuns: 400 },
    );
  });
});

describe('titles (FR-TREE-03)', () => {
  it.each([
    ['front matter title wins', fm('title: From FM'), 'From FM'],
    ['first H1', '# The `foo` *tool*\n\n# Second\n', 'The foo tool'],
    ['setext H1', 'Intro line\nTitle text\n===\n', 'Intro line Title text'],
    ['H2 is not a title', '## Sub\n', 'page'],
    ['H1 inside a fence is ignored', '```\n# not\n```\n\n# Real\n', 'Real'],
    ['H1 inside a list is ignored', '- # nested\n\n# Top\n', 'Top'],
    ['H1 in a quote is ignored', '> # quoted\n', 'page'],
    ['empty H1 is skipped', '#\n\n# Named\n', 'Named'],
    ['numeric title', fm('title: 2024'), '2024'],
    ['block scalar title (yaml fallback)', fm('title: >-\n  Folded\n  title'), 'Folded title'],
    ['invalid YAML falls back to H1', fm('title: [x', '\n# H1\n'), 'H1'],
    ['empty title falls back', fm('title: ""', '\n# H1\n'), 'H1'],
    ['file name', 'no headings\n', 'page'],
    ['HTML block hides the heading', '<div>\n# x\n</div>\n', 'page'],
  ])('%s', (_name, text, expected) => {
    expect(extractTitle(text, 'docs/page.md')).toBe(expected);
    expect(titleFromDocument(parse(text), 'docs/page.md')).toBe(expected);
  });

  it('title sources from the repo config', () => {
    const text = fm('title: FM', '\n# H1\n');
    expect(extractTitle(text, 'a/b.md', 'h1-filename')).toBe('H1');
    expect(extractTitle(text, 'a/b.md', 'filename')).toBe('b');
    expect(fileNameTitle('docs/Deploy guide.md')).toBe('Deploy guide');
    expect(fileNameTitle('.order')).toBe('.order');
  });

  it('finds an H1 after a fence line misread inside an HTML comment', () => {
    const text = '<!--\n```\n-->\n# A\n```\n';
    expect(titleFromDocument(parse(text), 'x/name.md')).toBe('A');
    expect(extractTitle(text, 'x/name.md')).toBe('A');
  });

  it('the fast path equals the full parse (property)', () => {
    const part = fc.constantFrom(
      '# A\n',
      '## B\n',
      'para\n',
      '===\n',
      '---\n',
      '```\n',
      '~~~\n',
      '- item\n',
      '  # indented\n',
      '> # q\n',
      '<div>\n',
      '\n',
      'title: T\n',
      '#\n',
      '    # code\n',
      '<!--\n',
      '-->\n',
    );
    fc.assert(
      fc.property(fc.array(part, { maxLength: 14 }), (parts) => {
        const text = parts.join('');
        expect(extractTitle(text, 'x/name.md')).toBe(titleFromDocument(parse(text), 'x/name.md'));
      }),
      { numRuns: 800 },
    );
  });
});
