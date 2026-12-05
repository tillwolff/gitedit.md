import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { EditorState } from 'prosemirror-state';
import { Mark, type Node as PMNode } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { assertProjectionInSync, createCanonicalDocument, projectText, type CanonicalDocument, type Projection } from '../src/index';
import type { Atom, SrcNode, TextSrc } from '../src/internal/model';
import * as inlinePrint from '../src/internal/inline-print';
import * as parser from '../src/internal/parser';
import type { Index } from '../src/internal/records';
import { expandRuns } from '../src/internal/runs';

/**
 * Typing in one long paragraph (NFR-03: a keystroke under 16 ms). A keystroke must not cost more in a paragraph of
 * 200 KB than in one of a line: plain text typed or deleted is spliced into the bytes without printing or parsing the
 * paragraph, its plain characters are runs (a handful of atoms, not one per character), and the general printer's cost
 * does not grow with the number of marks. Counted, not timed (the printer calls, the characters handed to the parser,
 * the mark comparisons and the atoms), so the checks hold on a loaded machine. Every change must still mean what a fresh
 * parse of the text means, with the source map a fresh projection builds, and change no byte outside the edit.
 */

vi.mock('../src/internal/parser', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/internal/parser')>();
  return { ...m, parseFragment: vi.fn(m.parseFragment) };
});
vi.mock('../src/internal/inline-print', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/internal/inline-print')>();
  return { ...m, printInline: vi.fn(m.printInline) };
});
/** With `slow.on` the printer takes its general path: the block printed and validated by a parse, no splice. */
const slow = { on: false };
vi.mock('../src/internal/fastpath', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/internal/fastpath')>();
  return { ...m, fastPath: vi.fn((...a: Parameters<typeof m.fastPath>) => (slow.on ? null : m.fastPath(...a))) };
});
const parseFragment = vi.mocked(parser.parseFragment);
const printInline = vi.mocked(inlinePrint.printInline);

const WORDS = 'the quick brown fox jumps over a lazy dog while every tag runs through one build pipeline and release notes link to them'.split(' ');

/** About `bytes` of prose on one line; with `marks`, links, bold and emphasis now and then (every link its own page). */
function prose(bytes: number, marks: boolean): string {
  let out = '';
  for (let i = 0; out.length < bytes; i++) {
    const w = WORDS[i % WORDS.length]!;
    if (marks && i % 7 === 3) out += `[${w}](page-${i}.md) `;
    else if (marks && i % 31 === 5) out += `**${w} ${w}** `;
    else if (marks && i % 37 === 9) out += `_${w}_, `;
    else out += i % 17 === 16 ? `${w}. ` : `${w} `;
  }
  return out.trimEnd() + '.';
}

const open = (text: string): CanonicalDocument => createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null });

/** The position `fraction` into the content of the document's second block (the long paragraph). */
function posIn(doc: PMNode, fraction: number): number {
  return doc.child(0).nodeSize + 1 + Math.floor(doc.child(1).content.size * fraction);
}

/**
 * A position inside a word of unmarked text (or of text with exactly the mark `mark`) about `fraction` into the long
 * paragraph: two letters before it and one after, so what is typed or deleted there is plain text in that frame.
 */
function wordPos(doc: PMNode, fraction: number, mark: string | null = null): number {
  const base = doc.child(0).nodeSize + 1;
  const para = doc.child(1);
  const target = Math.floor(para.content.size * fraction);
  let found = -1;
  para.forEach((n, off) => {
    if (found >= 0 || !n.isText || off + n.nodeSize < target) return;
    const names = n.marks.map((m) => m.type.name);
    if (mark === null ? names.length : names.join() !== mark) return;
    const t = n.text!;
    for (let k = Math.max(2, target - off); k < t.length; k++)
      if (/^\p{L}{3}$/u.test(t.slice(k - 2, k + 1))) {
        found = base + off + k;
        return;
      }
  });
  if (found < 0) throw new Error(`no word at ${fraction}`);
  return found;
}

/** Calls of `Mark#eq` and `Mark#isInSet` while `run` runs (counted, not recorded: there may be millions). */
function markComparisons(run: () => void): number {
  const proto = Mark.prototype as unknown as { eq: (o: Mark) => boolean; isInSet: (s: readonly Mark[]) => boolean };
  const { eq, isInSet } = proto;
  let n = 0;
  proto.eq = function (this: Mark, o: Mark) {
    n++;
    return eq.call(this, o);
  };
  proto.isInSet = function (this: Mark, s: readonly Mark[]) {
    n++;
    return isInSet.call(this, s);
  };
  try {
    run();
  } finally {
    proto.eq = eq;
    proto.isInSet = isInSet;
  }
  return n;
}

/**
 * Applies `edit` through the printer; returns what the inline printer and the parser were handed meanwhile, and
 * whether the projection kept the editor's document (no correction).
 */
function apply(canon: CanonicalDocument, edit: (s: EditorState) => EditorState['tr']): { prints: number; parsed: number; strategy: string; kept: boolean } {
  const doc = canon.projection.doc;
  const tr = edit(EditorState.create({ doc }));
  printInline.mockClear();
  parseFragment.mockClear();
  const result = canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
  return {
    prints: printInline.mock.calls.length,
    parsed: parseFragment.mock.calls.reduce((n, [t]) => n + t.length, 0),
    strategy: result.blocks.map((b) => b.strategy).join('+'),
    kept: result.projection.doc === tr.doc,
  };
}

const SPLICED = { prints: 0, parsed: 0, strategy: 'preserving', kept: true };

/** Every textblock source of a block's source tree. */
function textSources(src: SrcNode): TextSrc[] {
  switch (src.kind) {
    case 'text':
      return [src];
    case 'container':
    case 'list':
      return src.children.flatMap(textSources);
    case 'table':
      return src.rows.flatMap(textSources);
    case 'row':
      return src.cells.flatMap(textSources);
    default:
      return [];
  }
}

/**
 * The source map of the textblocks (atoms one per character, frames as offsets), comparable across projections; without
 * literal autolinks, which typed text gets only when it is next projected (keys ignore them).
 */
function sourceMap(p: Projection): unknown {
  const atom = (a: Atom) => ({
    k: a.k,
    text: a.text,
    src: a.src,
    units: a.units,
    marks: a.marks.filter((f) => !f.transparent).map((f) => [f.type, f.open, f.close]),
  });
  return (p.blocks as Index).records.map((r) => textSources(r.src).map((t) => ({ cFrom: t.cFrom, cTo: t.cTo, atoms: expandRuns(t.atoms).map(atom) })));
}

/** The atoms of the long paragraph. */
const atomsOf = (canon: CanonicalDocument): readonly Atom[] => ((canon.projection.blocks as Index).records[1]!.src as TextSrc).atoms;

describe('typing in a long paragraph', () => {
  it('compares marks a number of times that does not grow with the number of different links', () => {
    const text = '# Links\n\n' + prose(40_000, true) + '\n';
    const canon = open(text);
    expect(text.match(/\]\(page-/g)!.length).toBeGreaterThan(700);
    // A Markdown-special character takes the general inline printer (and a parse of the paragraph): each of the
    // hundreds of links is its own mark, and the printer compared every character with each of them.
    const n = markComparisons(() => apply(canon, (s) => s.tr.insertText('*', posIn(s.doc, 0.5))));
    expect(n).toBeLessThan(text.length);
    assertProjectionInSync(canon.text, canon.projection);
  }, 60_000);

  it('splices plain text into a 200 KB paragraph without printing or parsing it', () => {
    const body = prose(200_000, false);
    const head = '# Long\n\n';
    let expected = head + body + '\n\nAfter.\n';
    const canon = open(expected);
    // The paragraph's plain characters are one run, not 200,000 atoms.
    expect(atomsOf(canon).length).toBe(1);
    const byte = (doc: PMNode, pos: number): number => head.length + pos - (doc.child(0).nodeSize + 1);
    const steps: [string, (s: EditorState) => EditorState['tr'], (doc: PMNode) => [number, number, string]][] = [];
    const insert = (fraction: number, t: string): void => {
      steps.push([
        `type ${JSON.stringify(t)} at ${fraction}`,
        (s) => s.tr.insertText(t, posIn(s.doc, fraction)),
        (doc) => [byte(doc, posIn(doc, fraction)), 0, t],
      ]);
    };
    const remove = (fraction: number, n: number): void => {
      steps.push([
        `delete ${n} at ${fraction}`,
        (s) => s.tr.delete(posIn(s.doc, fraction) - n, posIn(s.doc, fraction)),
        (doc) => [byte(doc, posIn(doc, fraction)) - n, n, ''],
      ]);
    };
    insert(0.5, 'x');
    insert(0.5, 'yz');
    insert(0.5, ' ');
    insert(0.5, 'word, more.');
    remove(0.5, 1);
    remove(0.5, 6);
    insert(0, 'A');
    insert(0.25, 'é');
    insert(1, ' And more');
    remove(1, 5);
    // A letter outside the Basic Multilingual Plane (a surrogate pair).
    insert(0.75, '\u{20000}');
    // Characters that mean something only at a line start, in a literal autolink, between other characters or nowhere.
    insert(0.6, '-');
    insert(0.61, '!');
    insert(0.62, ' 3.5 and 1) or 2.');
    insert(0.63, ' and/or a@b');
    insert(0.64, ' #12, 50% and 2^8, a+b=c');
    insert(0.65, ' snake_case');
    const removeText = (needle: string): void => {
      const find = (doc: PMNode): number => {
        const i = doc.child(1).textContent.indexOf(needle);
        if (i < 0) throw new Error(`not found: ${needle}`);
        return posIn(doc, 0) + i;
      };
      steps.push([
        `delete ${JSON.stringify(needle)}`,
        (s) => s.tr.delete(find(s.doc), find(s.doc) + needle.length),
        (doc) => [byte(doc, find(doc)), needle.length, ''],
      ]);
    };
    removeText('_case');
    removeText('#12, ');
    removeText('/or');
    // Delimiters alone of their kind in the paragraph: nothing to pair with.
    insert(0.66, ' 5*3');
    insert(0.67, ' _x');
    removeText('5*');
    removeText('_x');
    // A `~` only where there is no `*` or `_`: micromark pairs emphasis and strikethrough in the order they appear.
    insert(0.68, ' a ~ b');
    insert(0.69, ' $5');
    insert(0.7, ' `');
    insert(0.71, ' [');
    removeText('~ ');
    insert(0.72, '*');
    // A phrase with a space after it at the end, then the next word.
    insert(1, ' and then ');
    insert(1, 'x');
    for (const [name, edit, where] of steps) {
      const [at, n, t] = where(canon.projection.doc);
      expect(apply(canon, edit), `${name}`).toEqual(SPLICED);
      expected = expected.slice(0, at) + t + expected.slice(at + n);
      expect(canon.text === expected, `${name}`).toBe(true);
    }
    // Still a handful of atoms: a run split where an emoji or an accented letter went in at most.
    expect(atomsOf(canon).length).toBeLessThan(5);
    assertProjectionInSync(canon.text, canon.projection);
    expect(sourceMap(canon.projection)).toEqual(sourceMap(projectText(canon.text, canon.schema)));
  }, 120_000);

  it('splices plain text next to links, bold and emphasis of a long paragraph without printing it', () => {
    const canon = open('# Marks\n\n' + prose(100_000, true) + '\n');
    const atoms = atomsOf(canon).length;
    // One atom per frame context and character run, not one per character.
    expect(atoms).toBeLessThan(5000);
    // Between the letters of a word, a link's text, bold and emphasized words: in the frame of the characters around.
    for (const [fraction, mark] of [
      [0.1, null],
      [0.5, null],
      [0.9, null],
      [0.3, 'link'],
      [0.6, 'link'],
      [0.4, 'strong'],
      [0.7, 'em'],
    ] as const) {
      const r = apply(canon, (s) => s.tr.insertText('so', wordPos(s.doc, fraction, mark)));
      expect(r, `${mark} at ${fraction}`).toEqual(SPLICED);
      const d = apply(canon, (s) => s.tr.delete(wordPos(s.doc, fraction, mark) - 1, wordPos(s.doc, fraction, mark)));
      expect(d, `${mark} at ${fraction}`).toEqual(SPLICED);
    }
    expect(atomsOf(canon).length).toBe(atoms);
    assertProjectionInSync(canon.text, canon.projection);
    expect(sourceMap(canon.projection)).toEqual(sourceMap(projectText(canon.text, canon.schema)));
  }, 120_000);

  it('splices next to whitespace that only the bytes have after the content', () => {
    // The quote's first paragraph ends in a space that a parse leaves after its content: ProseMirror does not show it.
    const canon = open('# A\n\n> word \n>\n> alpha end\n');
    const end = (doc: PMNode): number => doc.child(0).nodeSize + 2 + 'word'.length;
    expect(apply(canon, (s) => s.tr.insertText(' ', end(s.doc)))).toEqual(SPLICED);
    // Before the space just typed: the bytes' space stays after it.
    expect(apply(canon, (s) => s.tr.insertText('x', end(s.doc)))).toEqual(SPLICED);
    expect(canon.text).toBe('# A\n\n> wordx  \n>\n> alpha end\n');
    assertProjectionInSync(canon.text, canon.projection);
  });

  it('keeps splicing at the end after a parse validated the space typed there', () => {
    const canon = open(`# A\n\n${prose(50_000, false)} 2**\n`);
    const end = (doc: PMNode): number => posIn(doc, 1);
    // After the `**`: only a parse can tell; it leaves the space after the content, ProseMirror shows it.
    expect(apply(canon, (s) => s.tr.insertText(' ', end(s.doc))).prints).toBe(1);
    expect(apply(canon, (s) => s.tr.insertText('x', end(s.doc)))).toEqual(SPLICED);
    expect(canon.text.endsWith(' 2** x\n')).toBe(true);
    assertProjectionInSync(canon.text, canon.projection);
    expect(sourceMap(canon.projection)).toEqual(sourceMap(projectText(canon.text, canon.schema)));
  });

  it('takes the inline printer for a delimiter that has another of its kind in the paragraph', () => {
    const body = prose(50_000, false);
    const text = `# A\n\n${body}\nnext line\n`;
    // A delimiter that could pair, a bracket that could close one, a removal that leaves one of its kind, a delimiter at a
    // line start and one after a backslash: each is printed and validated by a parse.
    const cases: [string, (s: EditorState) => EditorState['tr']][] = [
      ['*', (s) => s.tr.insertText('*', posIn(s.doc, 0.5))],
      ['[', (s) => s.tr.insertText('[', posIn(s.doc, 0.5))],
      ['* *', (s) => s.tr.insertText('*', posIn(s.doc, 0.5))],
      ['line start', (s) => s.tr.insertText('*', posIn(s.doc, 0) + body.length + 1)],
      ['backslash', (s) => s.tr.insertText('`', posIn(s.doc, 0) + s.doc.child(1).textContent.indexOf('\\') + 1)],
    ];
    const prepared: Record<string, string> = {
      '*': `# A\n\n${body.slice(0, 100)} *${body.slice(100)}\nnext line\n`,
      '[': `# A\n\n${body.slice(0, 100)} ]${body.slice(100)}\nnext line\n`,
      '* *': `# A\n\n${body.slice(0, 100)} a*b*c${body.slice(100)}\nnext line\n`,
    };
    for (const [name, edit] of cases) {
      let source = prepared[name] ?? text;
      if (name === 'backslash') {
        const at = Math.floor(body.length * 0.25);
        source = `# A\n\n${body.slice(0, at)}\\${body.slice(at)}\nnext line\n`;
      }
      const canon = open(source);
      const r = apply(canon, edit);
      // Printed (a second time with escapes when the raw print pairs a delimiter) and validated by a parse.
      expect(r.prints, `${name}`).toBeGreaterThan(0);
      assertProjectionInSync(canon.text, canon.projection);
    }
  }, 60_000);

  it('takes the inline printer for a splice that makes or breaks a literal autolink with an escape, entity or delimiter', () => {
    const body = prose(50_000, false);
    // The text of a literal autolink is its bytes; outside one `\#` is `#`, `&amp;` is `&` and `_a_` is emphasis.
    for (const [link, edit] of [
      ['https://example.com/\\#x', 'delete'],
      ['https://example.com/?a&amp;b', 'delete'],
      ['wwww.example.com/_a_', 'delete'],
      ['ttps://example.com/\\#x', 'h'],
      ['ww.example.com/_a_', 'w'],
    ] as const) {
      const canon = open(`# A\n\n${body} ${link} end\n`);
      const at = (doc: PMNode): number => posIn(doc, 0) + doc.child(1).textContent.indexOf(link.slice(0, 3));
      const r = apply(canon, (s) => (edit === 'delete' ? s.tr.delete(at(s.doc), at(s.doc) + 1) : s.tr.insertText(edit, at(s.doc))));
      expect(r.prints, `${edit} at ${link}`).toBeGreaterThan(0);
      assertProjectionInSync(canon.text, canon.projection);
    }
  }, 60_000);

  it('takes the inline printer for a `*`, `_` or `~` where emphasis and strikethrough both appear', () => {
    // micromark resolves the kind whose first delimiter comes first first: a `_` typed into the first word made
    // `~~**%**one~~` pair its `**` across the strikethrough.
    const body = prose(50_000, false);
    for (const [tail, c] of [
      ['~~**%**one~~**bold text**alpha', '_'],
      ['~~**%**one~~**bold text**alpha', '*'],
      ['**%**one **bold** text', '~'],
    ] as const) {
      const canon = open(`# A\n\nword ${body} ${tail} end\n`);
      const r = apply(canon, (s) => s.tr.insertText(c, posIn(s.doc, 0) + 1));
      expect(r.prints, `${c} before ${tail}`).toBeGreaterThan(0);
      assertProjectionInSync(canon.text, canon.projection);
    }
  }, 60_000);

  it('does not splice into a link whose text is its target or its label', () => {
    const url = 'https://example.com/' + 'segment/'.repeat(30) + 'end';
    const cases: [string, number][] = [
      // Between two letters in the middle of the address, far from the `<` and the `>`.
      [`# A\n\nSee <${url}> here.\n`, 'See '.length + url.indexOf('segment', url.length / 2) + 3],
      // A shortcut and a collapsed reference whose label holds an escaped bracket: before the `b`.
      ['# A\n\nSee [a \\] b] here.\n\n[a \\] b]: https://example.com\n', 'See a ] '.length],
      ['# A\n\nSee [a \\] b][] here.\n\n[a \\] b]: https://example.com\n', 'See a ] '.length],
    ];
    for (const [text, offset] of cases) {
      const at = (doc: PMNode): number => doc.child(0).nodeSize + 1 + offset;
      for (const edit of [(s: EditorState) => s.tr.insertText('x', at(s.doc)), (s: EditorState) => s.tr.delete(at(s.doc), at(s.doc) + 1)]) {
        const canon = open(text);
        const r = apply(canon, edit);
        // In sync: the inline printer wrote the link as its text, target and label are now.
        assertProjectionInSync(canon.text, canon.projection);
        expect(r.prints, `${text}`).toBe(1);
      }
    }
  });

  it('random edits of paragraphs mean what the bytes mean, with a fresh source map, and keep the bytes around them', () => {
    const piece = fc.constantFrom(
      'alpha',
      'beta gamma',
      ', ',
      '. ',
      '**bold text**',
      '_em_',
      '~~gone~~',
      '[link text](page.md)',
      '[ref][r]',
      '`a b`',
      'a\\*b',
      '&copy;',
      '😀',
      '\n',
      '\\\n',
      ' * ',
      'x - y',
      ' https://x.y/\\#a ',
      ' www.a.b/_c_ ',
      ' a@b.co ',
    );
    const container = fc.constantFrom('', '- ', '> ', '1. ');
    const insert = fc.constantFrom(
      'x',
      'ab',
      ' ',
      ' word ',
      '-',
      '!',
      '1.',
      '2)',
      '*',
      '_',
      'a_b',
      '~',
      '$',
      '`',
      '[',
      ']',
      '(',
      ')',
      'é',
      '😀',
      ',',
      '.',
      'b',
      '/',
      '#',
      '+',
      '=',
      '%',
      '@',
      '^',
      '<',
      '<!',
      '--',
      '>',
    );
    const edit = fc.record({ at: fc.nat(60), del: fc.nat(3), insert: fc.option(insert, { nil: '' }), bold: fc.boolean() });
    fc.assert(
      fc.property(container, fc.array(piece, { minLength: 1, maxLength: 8 }), fc.array(edit, { minLength: 1, maxLength: 6 }), (prefix, pieces, edits) => {
        const content = ('word ' + pieces.join('') + ' end').replace(/\n/g, prefix === '' ? '\n' : prefix === '> ' ? '\n> ' : '\n   ');
        const source = `# Title\n\n${prefix}${content}\n\nAfter.\n\n[r]: https://example.com\n`;
        const canon = open(source);
        // The same edits through the general path, for as long as the two documents mean the same.
        const twin = open(source);
        for (const e of edits) {
          const doc = canon.projection.doc;
          const block = doc.child(1);
          // The first textblock of the second block.
          let start = -1;
          let size = 0;
          block.descendants((n, pos) => {
            if (start < 0 && n.isTextblock) {
              start = doc.child(0).nodeSize + 1 + pos + 1;
              size = n.content.size;
            }
            return start < 0;
          });
          if (start < 0 || size === 0) return;
          const from = start + Math.min(e.at, size);
          const to = Math.min(start + size, from + e.del);
          const s = EditorState.create({ doc });
          let tr = e.insert === '' ? s.tr.delete(from, to) : s.tr.insertText(e.insert, from, to);
          if (e.bold && e.insert !== '') tr = tr.addMark(from, from + e.insert.length, canon.schema.marks['strong']!.create());
          if (tr.doc.eq(doc)) continue;
          const before = canon.text;
          const textBefore = doc.textBetween(0, doc.content.size, '\n', '\u0000');
          const r = apply(canon, () => tr);
          assertProjectionInSync(canon.text, canon.projection);
          // The source map a fresh projection builds, where the editor kept its document; not for a textblock that ends in
          // whitespace: the printer keeps it in the content (it means nothing there), a parse after the content.
          const fresh = r.kept && !/\s$/.test(tr.doc.resolve(from).parent.textContent);
          expect(fresh ? sourceMap(canon.projection) : null).toEqual(fresh ? sourceMap(projectText(canon.text, canon.schema)) : null);
          // Spliced without printing the paragraph: the bytes change exactly as the text does.
          const spliced = r.prints === 0;
          const textAfter = tr.doc.textBetween(0, tr.doc.content.size, '\n', '\u0000');
          expect(spliced ? sameSplice(trimmedDiff(before, canon.text), trimmedDiff(textBefore, textAfter)) : true).toBe(true);
          // The general path makes of the same steps what the splice made of them.
          const ttr = new Transform(twin.projection.doc);
          for (const step of tr.steps) ttr.step(step);
          slow.on = true;
          try {
            twin.applyTransaction(twin.projection.doc, ttr.doc, { userEvent: 'input.type' });
          } finally {
            slow.on = false;
          }
          assertProjectionInSync(twin.text, twin.projection);
          const same = meaning(twin.projection.doc) === meaning(canon.projection.doc);
          expect(spliced ? same : true).toBe(true);
          // Printed both ways from bytes written differently (an escape or not), the next edits may not compare.
          if (!same) return;
        }
      }),
      { numRuns: Number(process.env['MDB_LONG_PARAGRAPH_RUNS'] ?? 400), seed: Number(process.env['MDB_LONG_PARAGRAPH_SEED'] ?? 20261107) },
    );
  }, 300_000);
});

/**
 * The document as JSON without block ids, which every projection hands out anew, and literal autolinks, which typed text
 * gets only when it is next projected.
 */
function meaning(doc: PMNode): string {
  return JSON.stringify(doc.toJSON(), (k, v: unknown) => {
    if (k === 'blockId') return undefined;
    if (k === 'marks' && Array.isArray(v))
      return v.filter((m: { type: string; attrs?: { kind?: string } }) => !(m.type === 'link' && m.attrs?.kind === 'literal'));
    return v;
  });
}

/**
 * The same change: equal, or an insertion (deletion) of the same text shifted over equal characters, as next to
 * whitespace after the content that the bytes keep and the text does not (`a b ` + `c ` after the `b` is `c  ` there).
 */
function sameSplice([r1, i1]: [string, string], [r2, i2]: [string, string]): boolean {
  if (r1 === r2 && i1 === i2) return true;
  const rotation = (x: string, y: string): boolean => x.length === y.length && (x + x).includes(y);
  return (r1 === '' && r2 === '' && rotation(i1, i2)) || (i1 === '' && i2 === '' && rotation(r1, r2));
}

/** What changed between `a` and `b`, without the common prefix and suffix. */
function trimmedDiff(a: string, b: string): [string, string] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return [a.slice(p, a.length - s), b.slice(p, b.length - s)];
}
