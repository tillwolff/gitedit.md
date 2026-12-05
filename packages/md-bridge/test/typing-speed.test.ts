import { describe, expect, it, vi } from 'vitest';
import { EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { assertProjectionInSync, createCanonicalDocument, type CanonicalDocument } from '../src/index';
import * as inlinePrint from '../src/internal/inline-print';
import * as parser from '../src/internal/parser';

/**
 * Cost of a keystroke in a long paragraph (NFR-03: under 16 ms per keystroke), in a page of a few hundred other blocks.
 * Two guards: counted, the keystroke is spliced without printing or parsing the paragraph (holds on any machine); timed,
 * the median of the printer's work per keystroke. Prints the medians (`--silent=false`); the bound is loose so a loaded
 * machine does not fail the suite, `GITEDIT_BENCH_STRICT=1` tightens it. A delimiter that pairs with another one (the
 * `*` that closes emphasis) still takes a parse of the paragraph: see the package README.
 */

vi.mock('../src/internal/parser', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/internal/parser')>();
  return { ...m, parseFragment: vi.fn(m.parseFragment) };
});
vi.mock('../src/internal/inline-print', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/internal/inline-print')>();
  return { ...m, printInline: vi.fn(m.printInline) };
});
const parseFragment = vi.mocked(parser.parseFragment);
const printInline = vi.mocked(inlinePrint.printInline);

const STRICT = process.env['GITEDIT_BENCH_STRICT'] === '1';

const WORDS = 'the quick brown fox jumps over a lazy dog while every tag runs through one build pipeline and release notes link to them'.split(' ');

/** About `bytes` of prose on one line; with `marks`, links and bold now and then. */
function prose(bytes: number, marks: boolean): string {
  let out = '';
  for (let i = 0; out.length < bytes; i++) {
    const w = WORDS[i % WORDS.length]!;
    if (marks && i % 7 === 3) out += `[${w}](page-${i}.md) `;
    else if (marks && i % 31 === 5) out += `**${w} ${w}** `;
    else out += i % 17 === 16 ? `${w}. ` : `${w} `;
  }
  return out.trimEnd() + '.';
}

/** `n` blocks of every common kind. */
function blocks(n: number, from: number): string {
  const out: string[] = [];
  for (let i = from; i < from + n; i++) {
    if (i % 5 === 0) out.push(`## Section ${i}`);
    else if (i % 5 === 1) out.push(`Paragraph ${i} with **bold**, a [link](page-${i}.md) and \`code\`.`);
    else if (i % 5 === 2) out.push(`- item ${i}\n- item ${i} b`);
    else if (i % 5 === 3) out.push(`> quote ${i}`);
    else out.push(`Plain paragraph ${i} of some words.`);
  }
  return out.join('\n\n');
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** The biggest textblock: its content start and size. */
function longest(doc: PMNode): { start: number; size: number } {
  let best = { start: -1, size: -1 };
  doc.descendants((n, pos) => {
    if (n.isTextblock && n.content.size > best.size) best = { start: pos + 1, size: n.content.size };
    return !n.isTextblock;
  });
  return best;
}

/** A position between two letters about `fraction` into the long paragraph, in text without marks. */
function between(doc: PMNode, fraction: number): number {
  const { start, size } = longest(doc);
  for (let at = start + Math.floor(size * fraction); at < start + size - 1; at++) {
    const $a = doc.resolve(at);
    const l = $a.nodeBefore;
    const r = $a.nodeAfter;
    if (!l?.isText || !r?.isText || l.marks.length || r.marks.length) continue;
    if (/\p{L}/u.test(doc.textBetween(at - 1, at)) && /\p{L}/u.test(doc.textBetween(at, at + 1))) return at;
  }
  throw new Error(`no letters at ${fraction}`);
}

/** Applies `edit` and returns the printer's time and whether it printed or parsed. */
function keystroke(canon: CanonicalDocument, edit: (s: EditorState) => EditorState['tr']): { ms: number; printed: boolean } {
  const doc = canon.projection.doc;
  const tr = edit(EditorState.create({ doc }));
  printInline.mockClear();
  parseFragment.mockClear();
  const t0 = performance.now();
  canon.applyTransaction(doc, tr.doc, { userEvent: 'input.type' });
  const ms = performance.now() - t0;
  return { ms, printed: printInline.mock.calls.length + parseFragment.mock.calls.length > 0 };
}

describe('typing speed in a long paragraph', () => {
  it.each([
    ['a plain 200 KB paragraph', false, ['x', ' ', 'Backspace', '*', '`', '[']],
    ['a 200 KB paragraph with links and bold', true, ['x', ' ', 'Backspace']],
  ] as const)(
    'splices a keystroke into %s among 300 blocks',
    (_label, marks, keys) => {
      const text = `# Long\n\n${blocks(150, 0)}\n\n${prose(200_000, marks)}\n\n${blocks(150, 150)}\n`;
      const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: 'base' });
      const report: string[] = [];
      for (const key of keys) {
        const times: number[] = [];
        for (let i = 0; i < 9; i++) {
          // Every round at a fresh place, and the lone delimiters taken back, so they stay alone of their kind.
          const at = between(canon.projection.doc, 0.2 + i * 0.07);
          const r = key === 'Backspace' ? keystroke(canon, (s) => s.tr.delete(at - 1, at)) : keystroke(canon, (s) => s.tr.insertText(key, at));
          expect(r.printed, `${key} printed the paragraph`).toBe(false);
          times.push(r.ms);
          if (key !== 'Backspace' && key !== 'x') keystroke(canon, (s) => s.tr.delete(at, at + key.length));
        }
        const m = median(times.slice(2));
        report.push(`${key === ' ' ? 'space' : key} ${m.toFixed(2)} ms`);
        // About 2 ms (3 with marks) on a developer machine; a print and parse of the paragraph costs 100 times that.
        expect(m, `${key}`).toBeLessThan(STRICT ? 8 : 40);
      }
      console.log(`typing in ${_label}: ${report.join(', ')}`);
      assertProjectionInSync(canon.text, canon.projection);
    },
    120_000,
  );
});
