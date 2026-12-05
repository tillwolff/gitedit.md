import { describe, expect, it } from 'vitest';
import { merge3, renderWithMarkers } from '../src/internal/diff3';
import { classify, splitRecords } from '../src/internal/lines';
import { xdiff } from '../src/internal/xdiff';
import { gitDiffChanges, gitMergeFile, hasGit, rng, withTempDir } from './git-helpers';

const LINES = ['', '', 'a', 'b', 'c', 'd', '# Title', '- item', '1. step', '```', 'x = 1', '> quote'];

function randomDoc(r: () => number, n: number): string[] {
  return Array.from({ length: n }, () => LINES[Math.floor(r() * LINES.length)]!);
}

function mutate(r: () => number, doc: readonly string[]): string[] {
  const out = [...doc];
  const edits = 1 + Math.floor(r() * 4);
  for (let e = 0; e < edits; e++) {
    const at = Math.floor(r() * (out.length + 1));
    const kind = r();
    if (kind < 0.33 && out.length > 0) out.splice(at, 1 + Math.floor(r() * 3));
    else if (kind < 0.66) out.splice(at, 0, ...randomDoc(r, 1 + Math.floor(r() * 3)));
    else if (out.length > 0) out.splice(at, 1, `changed ${Math.floor(r() * 100)}`);
  }
  return out;
}

const text = (lines: readonly string[], finalNewline = true) => (lines.length === 0 ? '' : lines.join('\n') + (finalNewline ? '\n' : ''));

function ours(a: string, b: string) {
  const [ra, rb] = [splitRecords(a), splitRecords(b)];
  const [ha, hb] = classify([ra, rb]) as [Int32Array, Int32Array];
  return xdiff(ha, hb).map((c) => ({ ...c }));
}

describe.runIf(hasGit)('xdiff port matches git', () => {
  it('produces the same changes as git diff (Myers, no indent heuristic) on generated files', () => {
    const r = rng(7);
    withTempDir((dir) => {
      for (let k = 0; k < Number(process.env.XDIFF_CASES ?? 60); k++) {
        const a = randomDoc(r, 5 + Math.floor(r() * 40 * Number(process.env.XDIFF_SIZE ?? 1)));
        const b = mutate(r, a);
        const ta = text(a, r() > 0.15);
        const tb = text(b, r() > 0.15);
        expect(ours(ta, tb), `case ${k}\n--- a\n${ta}\n--- b\n${tb}`).toEqual(gitDiffChanges(ta, tb, dir));
      }
    });
  }, 600_000);

  it('matches git on large, unrelated files (cost heuristics and multimatch cleanup)', () => {
    const r = rng(3);
    withTempDir((dir) => {
      for (let k = 0; k < 6; k++) {
        const ta = text(randomDoc(r, 400 + Math.floor(r() * 600)));
        const tb = text(
          k % 2
            ? randomDoc(r, 300 + Math.floor(r() * 600))
            : mutate(
                r,
                mutate(
                  r,
                  splitRecords(ta).map((l) => l.slice(0, -1)),
                ),
              ),
        );
        expect(ours(ta, tb), `case ${k}`).toEqual(gitDiffChanges(ta, tb, dir));
      }
    });
  }, 600_000);

  it('produces the same output as git merge-file (merge and diff3 styles) on generated merges', () => {
    const r = rng(11);
    withTempDir((dir) => {
      for (let k = 0; k < Number(process.env.XDIFF_CASES ?? 50); k++) {
        const base = randomDoc(r, 5 + Math.floor(r() * 30 * Number(process.env.XDIFF_SIZE ?? 1)));
        const mine = mutate(r, base);
        const theirs = mutate(r, base);
        const [tb, tm, tt] = [text(base), text(mine, r() > 0.1), text(theirs, r() > 0.1)];
        const [rb, rm, rt] = [splitRecords(tb), splitRecords(tm), splitRecords(tt)];
        for (const diff3 of [false, true]) {
          const parts = merge3(rb, rm, rt, { style: diff3 ? 'diff3' : 'merge', level: 'zealous-alnum' });
          const got = renderWithMarkers(parts, rb, rm, rt, { mine: 'mine', base: 'base', theirs: 'theirs', style: diff3 ? 'diff3' : 'merge' });
          const want = gitMergeFile(tb, tm, tt, { diff3, dir });
          expect(got, `case ${k} diff3=${diff3}\n--- base\n${tb}\n--- mine\n${tm}\n--- theirs\n${tt}`).toBe(want.text);
          expect(parts.filter((p) => p.kind === 'conflict').length).toBe(want.conflicts);
        }
      }
    });
  }, 600_000);
});
