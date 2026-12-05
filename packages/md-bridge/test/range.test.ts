import { assert, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';
import { canSplit } from 'prosemirror-transform';
import { offsetRangeToPm, offsetToPm, pmToOffset, type Projection } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { NASTY } from './fixtures/nasty';
import { SMALL, STRUCTURES } from './fixtures/structures';
import { gfmExamples } from './corpus';
import { print, project } from './helpers';

/**
 * `offsetRangeToPm` (FR-CHECK-07): the ProseMirror range that shows a canonical range, for problem underlines in
 * WYSIWYG. Text maps exactly, syntax-only ranges widen to what the reader sees, node views get whole-node ranges.
 */

const DOCS = [SAMPLE, STRUCTURES, ...SMALL, ...NASTY, ...gfmExamples()];
const RUNS = Number(process.env['MDB_RANGE_RUNS'] ?? 3000);
const SEED = Number(process.env['MDB_RANGE_SEED'] ?? 20261011);

/** `[from, to)` of `sub` inside the first occurrence of `needle` (default: `needle` itself). */
function rangeOf(text: string, needle: string, sub = needle, nth = 0): { from: number; to: number } {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`not found: ${needle}`);
  let k = -1;
  let from = at - 1;
  while (k < nth) {
    from = text.indexOf(sub, from + 1);
    if (from < 0 || from >= at + needle.length) throw new Error(`not found: ${sub} in ${needle}`);
    k++;
  }
  return { from, to: from + sub.length };
}

function shown(text: string, needle: string, sub?: string, nth?: number): { proj: Projection; r: { from: number; to: number; node: boolean }; seen: string } {
  const proj = project(text);
  const { from, to } = rangeOf(text, needle, sub, nth);
  const r = offsetRangeToPm(proj, from, to);
  return { proj, r, seen: proj.doc.textBetween(r.from, r.to, '|', '◆') };
}

function nodeAt(proj: Projection, pos: number): PMNode {
  const n = proj.doc.nodeAt(pos);
  if (!n) throw new Error(`no node at ${pos}`);
  return n;
}

/** Every position between two characters (or at the edges) of a textblock's content, with the textblock. */
function textPositions(doc: PMNode): { pos: number; block: PMNode; start: number }[] {
  const out: { pos: number; block: PMNode; start: number }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    for (let i = 0; i <= node.content.size; i++) out.push({ pos: pos + 1 + i, block: node, start: pos + 1 });
    return false;
  });
  return out;
}

function hasCode(block: PMNode): boolean {
  let code = false;
  block.descendants((n) => {
    if (n.marks.some((m) => m.type.name === 'code')) code = true;
    return !code;
  });
  return code || block.type.spec.code === true;
}

describe('offsetRangeToPm: examples', () => {
  it('maps plain text exactly', () => {
    const { r, seen } = shown('Some plain words here.\n', 'plain');
    expect(r.node).toBe(false);
    expect(seen).toBe('plain');
  });

  it('maps text inside marks, list items, quotes and table cells exactly', () => {
    expect(shown('Some **bold words** here.\n', 'bold words', 'words').seen).toBe('words');
    expect(shown('- first item\n- second *item* here\n', 'second *item*', 'second').seen).toBe('second');
    expect(shown('> quoted text\n> more text\n', 'more text', 'more').seen).toBe('more');
    expect(shown('| a | b |\n| - | - |\n| cell one | two |\n', 'cell one', 'one').seen).toBe('one');
    expect(shown('1. one\n2. two\n\n   loose paragraph\n', 'loose paragraph', 'paragraph').seen).toBe('paragraph');
  });

  it('widens a link destination to the link text (inline, reference and nested links)', () => {
    expect(shown('See [the hotfix process](../guides/hotfix.md) now.\n', '../guides/hotfix.md').seen).toBe('the hotfix process');
    expect(shown('See [the hotfix process](../guides/hotfix.md "Title") now.\n', '"Title"').seen).toBe('the hotfix process');
    // The whole link source shows on its text.
    expect(shown('See [the hotfix process](x.md) now.\n', '[the hotfix process](x.md)').seen).toBe('the hotfix process');
    expect(shown('See [the runbook][rb] now.\n\n[rb]: ./runbook.md\n', '[the runbook][rb]', 'rb').seen).toBe('the runbook');
    expect(shown('- item with [a link](missing.md) inside\n', 'missing.md').seen).toBe('a link');
    expect(shown('> quote with [a link](missing.md) inside\n', 'missing.md').seen).toBe('a link');
    expect(shown('| a | b |\n| - | - |\n| [cell link](gone.md) | 2 |\n', 'gone.md').seen).toBe('cell link');
    expect(shown('See [**bold** link](x.md) now.\n', '(x.md)').seen).toBe('bold link');
  });

  it('widens a closing delimiter to the marked text', () => {
    const text = 'Some **bold** text.\n';
    const proj = project(text);
    const close = text.indexOf('**', text.indexOf('bold'));
    const r = offsetRangeToPm(proj, close, close + 2);
    expect(proj.doc.textBetween(r.from, r.to)).toBe('bold');
  });

  it('covers inline atoms whole (images, math, entities, escapes) and maps inside inline code', () => {
    const img = shown('An image ![logo alt](logo.png) here.\n', 'logo.png');
    expect(img.r.node).toBe(false);
    expect(img.r.to - img.r.from).toBe(1);
    expect(nodeAt(img.proj, img.r.from).type.name).toBe('image');
    const alt = shown('An image ![logo alt](logo.png) here.\n', 'logo alt');
    expect(alt.r).toEqual(img.r);
    const math = shown('Inline $x^2$ math.\n', 'x^2');
    expect(nodeAt(math.proj, math.r.from).type.name).toBe('math_inline');
    expect(shown('Tom &amp; Jerry\n', '&amp;', 'amp').seen).toBe('&');
    expect(shown('An escaped \\*star\\* here\n', '\\*star', '*').seen).toBe('*');
    expect(shown('Run `npm install` now.\n', 'npm install', 'install').seen).toBe('install');
    expect(shown('Run ``a`b`` now.\n', 'a`b', 'b').seen).toBe('b');
    expect(shown('Run `` `tick` `` now.\n', '`tick`', 'tick').seen).toBe('tick');
    // Only the backticks: the whole span.
    expect(shown('Run `npm` now.\n', '`npm`', '`').seen).toBe('npm');
  });

  it('gives node ranges for code, Mermaid and math blocks, raw blocks, front matter and rules', () => {
    const cases: [string, string, string][] = [
      ['Intro\n\n```js\nconst secret = 1;\n```\n', 'secret', 'code_block'],
      ['Intro\n\n```\nno language\n```\n', '```\nno', 'code_block'],
      ['- item\n\n  ```js\n  const secret = 1;\n  ```\n', 'secret', 'code_block'],
      ['```mermaid\nflowchart LR\n  a --> b\n```\n', 'a --> b', 'mermaid'],
      ['$$\nx^2\n$$\n', 'x^2', 'math_block'],
      ['---\ntitle: X\n---\n\n# Hi\n', 'title', 'front_matter'],
      ['<div>\nraw html\n</div>\n\nText\n', 'raw html', 'raw_block'],
      ['Text\n\n[rb]: ./runbook.md\n', './runbook.md', 'raw_block'],
      ['Above\n\n***\n\nBelow\n', '***', 'horizontal_rule'],
    ];
    for (const [text, needle, type] of cases) {
      const { proj, r } = shown(text, needle);
      expect(r.node, `${type}: ${JSON.stringify(text)}`).toBe(true);
      const n = nodeAt(proj, r.from);
      expect(n.type.name).toBe(type);
      expect(r.to).toBe(r.from + n.nodeSize);
    }
  });

  it('shows block syntax on the nearest character, or on the block or container that has no text', () => {
    expect(shown('## Title here\n', '## ').seen).toBe('T');
    const empty = shown('Para\n\n##\n\nMore\n', '##');
    expect(empty.r.node).toBe(true);
    expect(nodeAt(empty.proj, empty.r.from).type.name).toBe('heading');
    const marker = shown('- first\n- second\n', '- second', '-');
    expect(marker.r.node).toBe(true);
    expect(nodeAt(marker.proj, marker.r.from).type.name).toBe('list_item');
    expect(nodeAt(marker.proj, marker.r.from).textContent).toBe('second');
    const delim = shown('| a | b |\n| --- | --- |\n| 1 | 2 |\n', '| --- | --- |');
    expect(delim.r.node).toBe(true);
    expect(nodeAt(delim.proj, delim.r.from).type.name).toBe('table');
    const alert = shown('> [!WARNING]\n> Careful here.\n', '[!WARNING]');
    expect(alert.r.node).toBe(true);
    expect(nodeAt(alert.proj, alert.r.from).type.name).toBe('alert');
    const task = shown('- [ ] open task\n', '[ ]');
    expect(task.r.node).toBe(true);
    expect(nodeAt(task.proj, task.r.from).type.name).toBe('task_item');
  });

  it('keeps trailing spaces on their line', () => {
    const soft = shown('Line one   \nline two\n', 'one   ', '   ');
    expect(soft.r.node).toBe(false);
    expect(soft.r.to).toBeGreaterThan(soft.r.from);
    expect(soft.seen.length).toBe(1);
    const last = shown('Text here   \n\nNext\n', 'here   ', '   ');
    expect(last.r.node).toBe(false);
    expect(last.seen).toBe('e');
  });

  it('maps ranges over several blocks by their ends; blank lines collapse', () => {
    const across = shown('One two.\n\nThree four.\n', 'two.\n\nThree');
    expect(across.r.node).toBe(false);
    expect(across.seen).toBe('two.|Three');
    const inQuote = shown('> first para\n>\n> second para\n', 'para\n>\n> second');
    expect(inQuote.seen).toBe('para|second');
    const rows = shown('| a | b |\n| - | - |\n| c1 | c2 |\n', 'c1 | c2');
    expect(rows.seen).toBe('c1|c2');
    const raws = shown('<div>\na\n</div>\n\n<div>\nb\n</div>\n', '<div>\na\n</div>\n\n<div>\nb');
    expect(raws.r.node).toBe(true);
    expect(nodeAt(raws.proj, raws.r.from).type.name).toBe('raw_block');
    const text = 'First.\n\n\n\nSecond.\n';
    const proj = project(text);
    const gap = offsetRangeToPm(proj, text.indexOf('\n\n') + 1, text.indexOf('Second'));
    expect(gap.from).toBe(gap.to);
  });

  it('normalizes its input: swapped ends, out-of-range offsets, empty ranges', () => {
    const text = 'Some plain words here.\n';
    const proj = project(text);
    const { from, to } = rangeOf(text, 'plain');
    expect(offsetRangeToPm(proj, to, from)).toEqual(offsetRangeToPm(proj, from, to));
    const all = offsetRangeToPm(proj, -10, 10_000);
    expect(all.from).toBeGreaterThanOrEqual(0);
    expect(all.to).toBeLessThanOrEqual(proj.doc.content.size);
    expect(proj.doc.textBetween(all.from, all.to)).toBe('Some plain words here.');
    const empty = offsetRangeToPm(proj, from, from);
    expect(empty).toEqual({ from: offsetToPm(proj, from, 1), to: offsetToPm(proj, from, 1), node: false });
    // An empty page shows a phantom paragraph: the caret position inside it.
    const blank = offsetRangeToPm(project(''), 0, 0);
    expect(blank.from).toBe(blank.to);
    expect(blank.node).toBe(false);
  });
});

describe('offsetRangeToPm: properties', () => {
  it(`any range of any corpus document gives a valid range (${RUNS} runs)`, () => {
    const projs = DOCS.map((t) => ({ text: t, proj: project(t) }));
    fc.assert(
      fc.property(fc.nat(projs.length - 1), fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }), (di, x, y) => {
        const { text, proj } = projs[di]!;
        const a = Math.round(x * text.length);
        const b = Math.round(y * text.length);
        const r = offsetRangeToPm(proj, a, b);
        const size = proj.doc.content.size;
        assert.isAtLeast(r.from, 0);
        assert.isAtMost(r.to, size);
        assert.isAtMost(r.from, r.to);
        if (r.node) {
          const n = proj.doc.nodeAt(r.from);
          assert.isNotNull(n);
          assert.equal(r.to, r.from + n!.nodeSize);
        }
        const f = Math.min(a, b);
        const t = Math.max(a, b);
        // A non-empty range over some block's bytes is always shown.
        if (f < t && proj.blocks.records.some((rec) => rec.range.from < rec.range.to && rec.range.from < t && f < rec.range.to)) {
          assert.isBelow(r.from, r.to, `${JSON.stringify(text.slice(0, 60))} [${f}, ${t}) ${JSON.stringify(text.slice(f, t))}`);
        }
        // The shown range lies within the blocks the canonical range touches (or the block it starts right after).
        if (f < t && r.from < r.to) {
          const touched = proj.blocks.records.filter((rec) => rec.range.from < rec.range.to && rec.range.from <= t && f <= rec.range.to);
          assert.isAbove(touched.length, 0);
          const lo = Math.min(...touched.map((rec) => rec.range.from));
          const hi = Math.max(...touched.map((rec) => rec.range.to));
          assert.isAtLeast(pmToOffset(proj, r.from), lo, `${JSON.stringify(text.slice(f, t))}`);
          assert.isAtMost(pmToOffset(proj, r.to - 1), hi, `${JSON.stringify(text.slice(f, t))}`);
        }
      }),
      { numRuns: RUNS, seed: SEED },
    );
  });

  it('maps every text range between exactly mapped positions back to those positions', () => {
    let checked = 0;
    for (const text of DOCS) {
      const proj = project(text);
      const positions = textPositions(proj.doc);
      for (let i = 0; i < positions.length; i++) {
        const p = positions[i]!;
        if (hasCode(p.block)) continue;
        // A few partners per position keep the test fast (the corpus has ~20,000 positions).
        for (let j = i + 1; j < positions.length && j < i + 12; j++) {
          const q = positions[j]!;
          if (q.block !== p.block) break;
          const a = pmToOffset(proj, p.pos);
          const b = pmToOffset(proj, q.pos);
          if (a >= b || offsetToPm(proj, a, 1) !== p.pos || offsetToPm(proj, b, -1) !== q.pos) continue;
          const r = offsetRangeToPm(proj, a, b);
          assert.deepEqual(r, { from: p.pos, to: q.pos, node: false }, `${JSON.stringify(text.slice(0, 60))} pos ${p.pos}..${q.pos} = [${a}, ${b})`);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(20_000);
  });

  it('maps plain character runs of top-level textblocks to the same text', () => {
    let checked = 0;
    for (const text of DOCS) {
      const proj = project(text);
      for (const rec of proj.blocks.records) {
        const atoms = rec.atoms;
        if (!atoms) continue;
        // Maximal runs of exact characters (one source char per shown char, contiguous in the source).
        let run: { from: number; to: number; text: string } | null = null;
        const flush = () => {
          if (run && run.text.length >= 2) {
            const from = rec.range.from + run.from;
            const to = rec.range.from + run.to;
            const mid = from + Math.floor((to - from) / 2);
            for (const [f, t] of [
              [from, to],
              [from, mid],
              [mid, to],
            ] as const) {
              if (f >= t) continue;
              const r = offsetRangeToPm(proj, f, t);
              assert.equal(proj.doc.textBetween(r.from, r.to), text.slice(f, t), `${JSON.stringify(text.slice(f, t))}`);
              checked++;
            }
          }
          run = null;
        };
        for (const a of atoms) {
          const exact = a.kind === 'char' && a.text.length === a.src.to - a.src.from && !a.marks.some((m) => m.type === 'code');
          if (!exact) {
            flush();
            continue;
          }
          if (run && run.to === a.src.from) {
            run.to = a.src.to;
            run.text += a.text;
          } else {
            flush();
            run = { from: a.src.from, to: a.src.to, text: a.text };
          }
        }
        flush();
      }
    }
    expect(checked).toBeGreaterThan(300);
  });

  it('widens every link destination of a top-level textblock to the link text', () => {
    let checked = 0;
    for (const text of DOCS) {
      const proj = project(text);
      for (const rec of proj.blocks.records) {
        const atoms = rec.atoms;
        if (!atoms) continue;
        const seen = new Set<string>();
        for (const a of atoms)
          for (const m of a.marks) {
            const key = `${m.open.from}:${m.close.from}`;
            if (m.type !== 'link' || m.close.to <= m.close.from || seen.has(key)) continue;
            seen.add(key);
            const carriers = atoms.filter((x) => x.marks.some((n) => n.type === 'link' && n.open.from === m.open.from && n.close.from === m.close.from));
            const r = offsetRangeToPm(proj, rec.range.from + m.close.from, rec.range.from + m.close.to);
            expect(r.node).toBe(false);
            expect(r.to).toBeGreaterThan(r.from);
            // Link text made of characters only: exactly that text.
            const plain = carriers.every((x) => x.kind === 'char');
            expect(plain ? proj.doc.textBetween(r.from, r.to) : '').toBe(plain ? carriers.map((x) => x.text).join('') : '');
            checked++;
          }
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it('resolves 500 ranges on a 1,000-line page in a few milliseconds', () => {
    const parts: string[] = [];
    for (let i = 0; parts.join('\n').split('\n').length < 1000; i++) {
      parts.push(
        `## Section ${i + 1}`,
        '',
        `This is paragraph ${i + 1} with *emphasis*, **strong text**, \`code\` and a [link](./page-${i}.md). It wraps`,
        'over two lines like real documentation does, with enough words to be realistic.',
        '',
        `- item one of ${i}`,
        '- item two with **bold**',
        '  - nested item',
        '',
        i % 3 === 0 ? '```ts\nconst x = ' + i + ';\n```\n' : `> A quote in section ${i}.\n`,
      );
    }
    const text = parts.join('\n');
    const proj = project(text);
    const ranges: [number, number][] = [];
    for (const m of text.matchAll(/\b(realistic|paragraph|nested|wraps|item|page-\d+\.md|const)\b/g)) {
      if (ranges.length >= 500) break;
      ranges.push([m.index, m.index + m[0].length]);
    }
    expect(ranges.length).toBe(500);
    // Warm up, then measure.
    for (const [f, t] of ranges.slice(0, 50)) offsetRangeToPm(proj, f, t);
    const start = performance.now();
    let shownCount = 0;
    for (const [f, t] of ranges) if (offsetRangeToPm(proj, f, t).to > offsetRangeToPm(proj, f, t).from) shownCount++;
    const ms = (performance.now() - start) / 2;
    console.log(`offsetRangeToPm: 500 ranges on ${text.split('\n').length} lines in ${ms.toFixed(2)} ms`);
    expect(shownCount).toBe(500);
    expect(ms).toBeLessThan(50);
  });
});

/**
 * A textblock can show whitespace the Markdown does not keep: splitting a paragraph right before a space leaves the
 * space at the start of the new ProseMirror paragraph, and the printer writes the paragraph without it. Regression:
 * the source map then counted that space as the first character of the bytes, so every range and caret after it
 * was one character early (problem underlines, reveal, the caret after a mode switch).
 */
describe('source map: whitespace the ProseMirror text has and the bytes do not', () => {
  /** Prints the document with `edit` applied to its projection (like a WYSIWYG transaction). */
  function edited(text: string, edit: (tr: Transaction, posAfter: (needle: string) => number) => void): { text: string; proj: Projection } {
    const proj = project(text);
    const tr = EditorState.create({ doc: proj.doc }).tr;
    const posAfter = (needle: string): number => {
      let at = -1;
      proj.doc.descendants((n, p) => {
        if (at < 0 && n.isText && n.text!.includes(needle)) at = p + n.text!.indexOf(needle) + needle.length;
        return at < 0;
      });
      if (at < 0) throw new Error(`not found: ${needle}`);
      return at;
    };
    edit(tr, posAfter);
    const out = print(text, proj, tr.doc);
    expect(out.result.corrective).toBe(false);
    return { text: out.text, proj: out.result.projection };
  }

  /** Every offset of the characters in `[from, to)` maps to the position before the same character, and back. */
  function expectExact(proj: Projection, text: string, from: number, to: number): void {
    for (let o = from; o < to; o++) {
      const pos = offsetToPm(proj, o);
      expect(proj.doc.textBetween(pos, pos + 1), `offset ${o}`).toBe(text[o]);
      expect(pmToOffset(proj, pos), `offset ${o}`).toBe(o);
      const r = offsetRangeToPm(proj, o, o + 1);
      expect(proj.doc.textBetween(r.from, r.to), `range at ${o}`).toBe(text[o]);
    }
  }

  it('a paragraph split right before a space (Enter after a word)', () => {
    const { text, proj } = edited('Para quite long continued here\n', (tr, after) => tr.split(after('quite')));
    expect(text).toBe('Para quite\n\nlong continued here\n');
    expect(proj.doc.child(1).textContent).toBe(' long continued here');
    const f = text.indexOf('continued');
    const r = offsetRangeToPm(proj, f, f + 'continued'.length);
    expect(proj.doc.textBetween(r.from, r.to)).toBe('continued');
    expectExact(proj, text, text.indexOf('long'), text.length - 1);
    // The ProseMirror positions before and after the dropped space both belong to the start of the bytes.
    const start = text.indexOf('long');
    expect(pmToOffset(proj, offsetToPm(proj, start) - 1)).toBe(start);
    expect(offsetToPm(proj, start)).toBe(proj.doc.child(0).nodeSize + 2);
  });

  it('several dropped spaces at the start of a new list item', () => {
    const a = edited('- one two three four\n', (tr, after) => tr.insertText('  ', after('one')).split(after('one'), 2));
    expect(a.text).toBe('- one\n- two three four\n');
    expect(a.proj.doc.textContent.includes('   two three four')).toBe(true);
    expectExact(a.proj, a.text, a.text.indexOf('two'), a.text.indexOf('four') + 4);
  });

  it('a space right after a hard break', () => {
    const b = edited('Para quite long continued here\n', (tr, after) =>
      tr.replaceWith(after('quite'), after('quite'), tr.doc.type.schema.nodes['hard_break']!.create()),
    );
    // The space stays in the bytes, but the line's leading whitespace is not part of the paragraph's text.
    expect(b.text).toBe('Para quite\\\n long continued here\n');
    expect(b.proj.doc.textContent).toBe('Para quite long continued here');
    expectExact(b.proj, b.text, b.text.indexOf('long'), b.text.indexOf('here') + 4);
  });

  it('a hard break at the start of a paragraph (which has no Markdown) does not shift the text after it', () => {
    const { text, proj } = edited('Para quite long continued here\n', (tr, after) =>
      tr.replaceWith(after('Para quite '), after('Para quite '), tr.doc.type.schema.nodes['hard_break']!.create()).split(after('Para quite ')),
    );
    expect(text).toBe('Para quite \n\nlong continued here\n');
    expect(proj.doc.child(1).firstChild!.type.name).toBe('hard_break');
    expectExact(proj, text, text.indexOf('long'), text.indexOf('here') + 4);
  });

  it('property: after random splits, spaces and hard breaks every letter maps onto itself and back', () => {
    const WORDS = ['alpha', 'beta', 'gamma', 'd', 'e'];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...WORDS), { minLength: 3, maxLength: 10 }),
        fc.constantFrom('', '- ', '> ', '1. '),
        fc.array(fc.record({ at: fc.nat(), kind: fc.constantFrom('split', 'item', 'space', 'br') }), { minLength: 1, maxLength: 4 }),
        (words, prefix, ops) => {
          let text = `${prefix}${words.join(' ')}\n`;
          let proj = project(text);
          for (const op of ops) {
            const all = textPositions(proj.doc);
            const p = all[op.at % all.length]!.pos;
            const tr = EditorState.create({ doc: proj.doc }).tr;
            if (op.kind === 'space') tr.insertText(' ', p);
            else if (op.kind === 'br') tr.replaceWith(p, p, proj.doc.type.schema.nodes['hard_break']!.create());
            else if (op.kind === 'item' && canSplit(tr.doc, p, 2)) tr.split(p, 2);
            else tr.split(p);
            const out = print(text, proj, tr.doc);
            text = out.text;
            proj = out.result.projection;
          }
          // Ranges (problem underlines, reveal) and positions back to offsets. Carets are not checked here: an offset
          // at an empty paragraph's position may stay in that paragraph, which has no bytes (by design).
          const wrong: string[] = [];
          for (let o = 0; o < text.length; o++) {
            if (!/[a-z]/.test(text[o]!)) continue;
            const r = offsetRangeToPm(proj, o, o + 1);
            if (proj.doc.textBetween(r.from, r.to) !== text[o] || pmToOffset(proj, r.from) !== o)
              wrong.push(`offset ${o} of ${JSON.stringify(text)} shows ${JSON.stringify(proj.doc.textBetween(r.from, r.to))} at ${r.from}`);
          }
          expect(wrong).toEqual([]);
        },
      ),
      { numRuns: Math.min(RUNS, 1000), seed: SEED },
    );
  });

  it('a trailing space the bytes keep still maps as before (end of the text, not past the space)', () => {
    const { text, proj } = edited('Para quite long\n', (tr, after) => tr.split(after('quite ')));
    expect(proj.doc.child(0).textContent).toBe('Para quite ');
    expectExact(proj, text, 0, text.indexOf('quite') + 5);
    const end = text.indexOf('quite') + 5;
    expect(offsetToPm(proj, end)).toBe(1 + 'Para quite'.length);
  });
});
