import { assert, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { applyEdits, normalizeEdits, type TextEdit } from '@gitedit/text';
import { assertProjectionInSync, reprojectChange, semanticKey, type Projection } from '../src/index';
import { SAMPLE } from './fixtures/sample';
import { SMALL, STRUCTURES } from './fixtures/structures';
import { project, schema } from './helpers';

/**
 * Text → ProseMirror for changes in several places at once (D-36: an outside change in two sections of an open page,
 * a formatter's many hunks, undo of such a change): each group of nearby edits gets its own block window, so the
 * parse costs what changed, not the distance between the first and the last edit, and the blocks between the windows
 * keep their nodes.
 */

const parsed = vi.hoisted(() => ({ bytes: 0 }));
vi.mock('@gitedit/markdown', async (importOriginal) => {
  const m = await importOriginal<typeof import('@gitedit/markdown')>();
  return {
    ...m,
    parse: (text: string, o?: Parameters<typeof m.parse>[1]) => {
      parsed.bytes += text.length;
      return m.parse(text, o);
    },
  };
});

function keys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

/** Re-projects `edits` and counts the bytes parsed; `check` (default): compares the result with a fresh parse. */
function reproject(
  proj: Projection,
  text: string,
  edits: readonly TextEdit[],
  check = true,
): { after: string; next: ReturnType<typeof reprojectChange>; parsed: number } {
  const after = applyEdits(text, edits);
  parsed.bytes = 0;
  const next = reprojectChange(proj, text, edits, after, schema);
  const bytes = parsed.bytes;
  if (check) {
    assertProjectionInSync(after, { doc: next.doc, blocks: next.blocks });
    assert.deepEqual(keys(next.doc), keys(project(after).doc));
  }
  return { after, next, parsed: bytes };
}

describe('re-projection of edits in several places (D-36)', () => {
  const page = Array.from({ length: 1500 }, (_, i) => `Paragraph ${i} with *emphasis*, \`code\` and a [link](page-${i}.md).`).join('\n\n') + '\n';

  it('parses a window per place, not the text between them, and keeps the blocks between', () => {
    const proj = project(page);
    const at = (needle: string): number => page.indexOf(needle) + needle.length;
    const edits = [
      { from: at('Paragraph 3 with'), to: at('Paragraph 3 with'), insert: ' fresh' },
      { from: at('Paragraph 1496 with'), to: at('Paragraph 1496 with'), insert: ' new' },
    ];
    const one = reproject(proj, page, edits.slice(0, 1), false);
    const two = reproject(proj, page, edits);
    // Before: one window from the first edit to the last (the whole page).
    expect(two.parsed).toBeLessThan(one.parsed * 3);
    expect(two.parsed).toBeLessThan(page.length / 20);
    expect(two.next.changed.map((r) => r.pm.textContent)).toEqual([
      'Paragraph 3 with fresh emphasis, code and a link.',
      'Paragraph 1496 with new emphasis, code and a link.',
    ]);
    for (const i of [0, 2, 4, 750, 1495, 1497, 1499]) expect(two.next.doc.child(i)).toBe(proj.doc.child(i));
    // Two projections and a check of a 1,500-paragraph page: seconds on a loaded machine.
  }, 60_000);

  it('joins windows that touch, and windows that grow into each other (a setext underline, a lazy line)', () => {
    const tail = Array.from({ length: 60 }, (_, i) => `Tail paragraph ${i}.`);
    const doc = (...blocks: string[]): string => [...blocks, ...tail].join('\n\n') + '\n';
    const at = (text: string, needle: string): number => text.indexOf(needle);
    const end = (text: string, needle: string): number => text.indexOf(needle) + needle.length;
    // Touching: the second edit is in the first window's context block.
    let text = doc('Intro.', 'Alpha line', 'Beta line', 'Omega.');
    let r = reproject(project(text), text, [
      { from: at(text, 'Alpha'), to: at(text, 'Alpha'), insert: 'x' },
      { from: at(text, 'Beta'), to: at(text, 'Beta'), insert: 'y' },
    ]);
    expect(r.parsed).toBeLessThan(text.length / 2);
    // The second window grows at its start: "===" under "Gamma line" makes it a heading, and reaches the first window.
    text = doc('Intro.', 'Alpha line', 'Beta line', 'Filler line', 'Gamma line', 'Delta line', 'Epsilon line', 'Omega.');
    let proj = project(text);
    r = reproject(proj, text, [
      { from: at(text, 'Alpha'), to: at(text, 'Alpha'), insert: 'x' },
      { from: end(text, 'Gamma line') + 1, to: end(text, 'Delta line'), insert: '===' },
    ]);
    expect(r.next.doc.child(4).type.name).toBe('heading');
    expect(r.parsed).toBeLessThan(text.length / 2);
    expect(r.next.doc.child(10)).toBe(proj.doc.child(11));
    // The first window grows at its end: without the blank line, "Beta line" continues the paragraph before it.
    text = doc('Intro.', 'Alpha line', 'Beta line', 'Filler line', 'Second filler', 'Gamma line', 'Delta line', 'Omega.');
    proj = project(text);
    r = reproject(proj, text, [
      { from: end(text, 'Alpha line'), to: end(text, 'Alpha line') + 1, insert: '' },
      { from: at(text, 'Gamma'), to: at(text, 'Gamma'), insert: 'x' },
    ]);
    expect(r.next.doc.child(1).textContent).toBe('Alpha line Beta line');
    expect(r.parsed).toBeLessThan(text.length / 2);
    expect(r.next.doc.child(10)).toBe(proj.doc.child(11));
  });

  it('matches a fresh parse for random edits in several places at once', () => {
    const corpus = [`${SAMPLE}\n${STRUCTURES}`, `${STRUCTURES}\n${SAMPLE}`, page.slice(0, 6000), ...SMALL.filter((s) => s.length > 200)];
    // Block syntax that changes how neighbours parse (setext underlines, lazy continuation, list markers, indented
    // code), so windows grow and meet.
    const snippets = ['x', ' ', '\n', '\n\n', '\n===', '\n---', '- ', '> ', '    ', '# ', '*', '_', '`', '1. ', '|', ''];
    const editArb = fc.record({ at: fc.double({ min: 0, max: 1, noNaN: true }), del: fc.integer({ min: 0, max: 12 }), ins: fc.constantFrom(...snippets) });
    // A few hundred cases in the regular run; `MDB_PROPERTY_RUNS` for deep runs.
    const runs = Number(process.env['MDB_PROPERTY_RUNS'] ?? 200);
    // Projections are immutable: one per text of the corpus.
    const projections = new Map<number, Projection>();
    let checked = 0;
    fc.assert(
      fc.property(fc.nat(corpus.length - 1), fc.array(editArb, { minLength: 2, maxLength: 6 }), (di, raw) => {
        const text = corpus[di]!;
        let proj = projections.get(di);
        if (!proj) projections.set(di, (proj = project(text)));
        // Non-overlapping edits at their places (later ones that would overlap are dropped).
        const picked: TextEdit[] = [];
        for (const e of [...raw].sort((a, b) => a.at - b.at)) {
          const from = Math.floor(e.at * text.length);
          const to = Math.min(text.length, from + e.del);
          const last = picked[picked.length - 1];
          if (last && from <= last.to) continue;
          if (from === to && !e.ins) continue;
          picked.push({ from, to, insert: e.ins });
        }
        const edits = normalizeEdits(picked, text.length);
        if (!edits.length) return true;
        reproject(proj, text, edits);
        checked++;
        return true;
      }),
      { numRuns: runs, seed: 5150 },
    );
    expect(checked).toBeGreaterThan(runs / 2);
  }, 300_000);
});
