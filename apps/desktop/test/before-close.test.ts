import { describe, expect, it } from 'vitest';
import { writeBeforeClose, type WritesBeforeClose } from '../src/renderer/before-close';

/**
 * The renderer's answer to main's `before-close` (NFR-05, D-36): `true` (main asks "Some changes could not be saved")
 * when edits are left that could not be written. Regression of the D-36 review: the renderer answered `false` even when
 * a page's write failed, and the window closed and dropped the editor's text. The fakes follow the real composition:
 * `ctx.flushWrites()` writes the pages (their `pending` turns false once the file has the text) and resolves `false`
 * when the diagram editor could not write; `packages/app/test/real/write-before-close.test.ts` checks that contract.
 */

interface FakePage {
  pending: boolean;
  /** Whether the flush writes the page (`false`: a locked file, no permission, a full disk). */
  writable: boolean;
}

function composition(pages: FakePage[], flush: { diagramWritten?: boolean; fails?: boolean } = {}): WritesBeforeClose & { flushes: number } {
  const real = {
    flushes: 0,
    ctx: {
      async flushWrites() {
        real.flushes++;
        if (flush.fails) throw new Error('The host stopped.');
        for (const p of pages) if (p.writable) p.pending = false;
        return flush.diagramWritten ?? true;
      },
    },
    pages: { sessions: new Map(pages.map((p, i) => [`docs/page-${i}.md`, p])) },
  };
  return real;
}

describe('the answer to before-close', () => {
  it('is false once every page and the diagram editor wrote their edits (the window goes)', async () => {
    const real = composition([
      { pending: true, writable: true },
      { pending: false, writable: true },
    ]);
    expect(await writeBeforeClose(real)).toBe(false);
    expect(real.flushes).toBe(1);
  });

  it('is true when a page could not be written, so the editor text is not dropped without asking', async () => {
    expect(
      await writeBeforeClose(
        composition([
          { pending: true, writable: true },
          { pending: true, writable: false },
        ]),
      ),
    ).toBe(true);
  });

  it('is true when the diagram editor could not write', async () => {
    expect(await writeBeforeClose(composition([{ pending: false, writable: true }], { diagramWritten: false }))).toBe(true);
  });

  it('is true when the flush itself fails', async () => {
    expect(await writeBeforeClose(composition([], { fails: true }))).toBe(true);
  });
});
