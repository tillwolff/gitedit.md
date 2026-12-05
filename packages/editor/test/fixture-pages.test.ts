import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { TextSelection } from 'prosemirror-state';
// @ts-expect-error plain Node script without types
import { createFixture } from '../../../tools/fixture-repo/create.mjs';
import { open, press, type } from './helpers';

/**
 * The fixture repository's pages (the design's acme/platform docs, CRLF and BOM edge cases included) through the
 * whole editor: open + mode switches are byte-identical; typing, Enter, marks and undo restore the exact bytes
 * (FR-EDIT-02, FR-EDIT-15, FR-EDIT-16, NFR-01).
 */

let dir = '';
let pages: { path: string; bytes: Uint8Array }[] = [];

function walk(root: string, at: string, out: string[]): void {
  for (const name of readdirSync(at)) {
    if (name === '.git' || name === 'node_modules') continue;
    const p = join(at, name);
    if (statSync(p).isDirectory()) walk(root, p, out);
    else if (/\.(md|markdown)$/i.test(name)) out.push(relative(root, p));
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ged-'));
  const manifest = (await createFixture(dir, { quiet: true, force: true })) as { layout: { repo: string } };
  const repo = manifest.layout.repo;
  const files: string[] = [];
  walk(repo, repo, files);
  pages = files.sort().map((f) => ({ path: f, bytes: new Uint8Array(readFileSync(join(repo, f))) }));
}, 120_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

describe('fixture repository pages through the editor', () => {
  it('finds the pages', () => {
    expect(pages.length).toBeGreaterThan(20);
  });

  it('open, mode switches and save are byte-identical; edits plus undo restore the bytes', () => {
    const random = rng(20261001);
    let edited = 0;
    const failures: string[] = [];
    for (const page of pages) {
      const e = open('', { bytes: page.bytes });
      try {
        if (!same(e.doc.encodeBytes(), page.bytes)) failures.push(`${page.path}: open`);
        e.editor.setMode('source');
        e.editor.setMode('wysiwyg');
        if (!same(e.doc.encodeBytes(), page.bytes)) failures.push(`${page.path}: mode switch`);
        // Up to three edits at random text positions: typing, Enter + typing, bold on a word.
        const texts: number[] = [];
        e.view.state.doc.descendants((n, pos) => {
          if (n.isText && n.text!.length > 3 && !e.view.state.doc.resolve(pos).parent.type.spec.code)
            texts.push(pos + 1 + Math.floor(random() * (n.text!.length - 2)));
          return true;
        });
        if (texts.length === 0) continue;
        for (let k = 0; k < 3; k++) {
          const at = texts[Math.floor(random() * texts.length)]!;
          const pos = Math.min(at, e.view.state.doc.content.size);
          const $p = e.view.state.doc.resolve(pos);
          if (!$p.parent.inlineContent) continue;
          e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, pos)));
          const op = k % 3;
          if (op === 0) type(e.view, ' edit');
          else if (op === 1) {
            press(e.view, 'Enter');
            type(e.view, 'New line');
          } else {
            const end = Math.min($p.end(), pos + 4);
            e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, pos, end)));
            press(e.view, 'b', { mod: true });
          }
          edited++;
        }
        assertProjectionInSync(e.doc.text, e.doc.projection);
        for (let i = 0; i < 40 && e.doc.canUndo; i++) e.editor.exec({ type: 'undo' });
        if (!same(e.doc.encodeBytes(), page.bytes)) failures.push(`${page.path}: undo`);
        assertProjectionInSync(e.doc.text, e.doc.projection);
        expect(e.view.state.doc).toBe(e.doc.projection.doc);
      } finally {
        e.destroy();
      }
    }
    expect(failures).toEqual([]);
    expect(edited).toBeGreaterThan(50);
  }, 120_000);
});
