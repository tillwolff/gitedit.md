import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { edgePath, firstParentChain, graphColumnWidth, layoutGraph, type LayoutCommit } from './layout';

/** The Git graph board's sample history (newest first), with the pending row on top of HEAD. */
const BOARD: LayoutCommit[] = [
  { sha: 'wip', parents: ['5b20d4e'] },
  { sha: '5b20d4e', parents: ['a41f9e0'] },
  { sha: 'a41f9e0', parents: ['7d3a1f2'] },
  { sha: 'c9e04b7', parents: ['6a2e118'] },
  { sha: 'e8b1c22', parents: ['91d4c3b'] },
  { sha: '7d3a1f2', parents: ['2e9c0aa'] },
  { sha: '4fa0c19', parents: ['2e9c0aa', 'b72e5d3'] },
  { sha: 'b72e5d3', parents: ['2e9c0aa'] },
  { sha: '2e9c0aa', parents: ['91d4c3b'] },
  { sha: '91d4c3b', parents: ['6a2e118'] },
  { sha: '6a2e118', parents: ['0c11b7f'] },
  { sha: '0c11b7f', parents: [] },
];

describe('git graph lanes (FR-GIT-16)', () => {
  it('lays out the board: main in lane 0, branches beside it, the merged branch on the right', () => {
    const main = firstParentChain(BOARD, '4fa0c19');
    expect([...main]).toEqual(['4fa0c19', '2e9c0aa', '91d4c3b', '6a2e118', '0c11b7f']);
    const g = layoutGraph(BOARD, { mainline: main });
    expect(Object.fromEntries(BOARD.map((c, i) => [c.sha, g.lanes[i]]))).toEqual({
      wip: 1,
      '5b20d4e': 1,
      a41f9e0: 1,
      c9e04b7: 2,
      e8b1c22: 3,
      '7d3a1f2': 1,
      '4fa0c19': 0,
      b72e5d3: 4,
      '2e9c0aa': 0,
      '91d4c3b': 0,
      '6a2e118': 0,
      '0c11b7f': 0,
    });
    expect(g.width).toBe(5);
    // The merge leaves 4fa0c19 sideways into lane 4; the glossary branch starts from 2e9c0aa.
    expect(g.edges.find((e) => e.merge)).toEqual({ from: 6, to: 7, fromLane: 0, lane: 4, toLane: 4, merge: true });
    expect(g.edges.find((e) => e.from === 7)).toEqual({ from: 7, to: 8, fromLane: 4, lane: 4, toLane: 0, merge: false });
  });

  it('draws straight lines, branch starts and merges with rounded corners', () => {
    expect(edgePath({ from: 0, to: 2, fromLane: 1, lane: 1, toLane: 1, merge: false }, 5)).toBe('M40 20 V100');
    // Down lane 1, then a corner into lane 0 at the parent's row.
    expect(edgePath({ from: 0, to: 2, fromLane: 1, lane: 1, toLane: 0, merge: false }, 5)).toBe('M40 20 V90 A10 10 0 0 1 30 100 H18');
    // Sideways out of the merge commit into lane 2, then down.
    expect(edgePath({ from: 1, to: 3, fromLane: 0, lane: 2, toLane: 2, merge: true }, 5)).toBe('M18 60 H52 A10 10 0 0 1 62 70 V140');
    // A parent that is not loaded: to the bottom edge.
    expect(edgePath({ from: 3, to: 5, fromLane: 0, lane: 0, toLane: 0, merge: false }, 5)).toBe('M18 140 V200');
  });

  it('keeps the board width for up to five lanes and grows after that', () => {
    expect(graphColumnWidth(1)).toBe(130);
    expect(graphColumnWidth(5)).toBe(130);
    expect(graphColumnWidth(8)).toBe(190);
  });

  it('never puts a commit on a line that passes its row, and keeps the default branch in lane 0', () => {
    const history = fc
      .array(fc.tuple(fc.nat(), fc.nat(), fc.boolean(), fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 40 })
      .map((spec): LayoutCommit[] =>
        spec.map(([a, b, hasParent, isMerge, missing], i) => {
          const older = spec.length - i - 1;
          if (!hasParent || older === 0) return { sha: `c${i}`, parents: missing ? [`gone${i}`] : [] };
          const p1 = `c${i + 1 + (a % older)}`;
          const p2 = `c${i + 1 + (b % older)}`;
          return { sha: `c${i}`, parents: isMerge && p2 !== p1 ? [p1, p2] : [p1] };
        }),
      );
    fc.assert(
      fc.property(history, fc.nat(), (commits, tipIndex) => {
        const main = firstParentChain(commits, commits[tipIndex % commits.length]!.sha);
        const g = layoutGraph(commits, { mainline: main });
        expect(g.lanes).toHaveLength(commits.length);
        expect(g.edges).toHaveLength(commits.reduce((n, c) => n + c.parents.length, 0));
        expect(commits.filter((c, i) => main.has(c.sha) && g.lanes[i] !== 0)).toEqual([]);
        for (const e of g.edges) {
          expect(e.to).toBeGreaterThan(e.from);
          expect(g.lanes[e.from]).toBe(e.fromLane);
          // A loaded parent sits where the line ends; a missing one keeps the line's lane to the bottom.
          expect(e.to < commits.length ? g.lanes[e.to] : e.lane).toBe(e.toLane);
          expect(g.lanes.slice(e.from + 1, e.to)).not.toContain(e.lane);
          expect(g.width).toBeGreaterThan(e.lane);
        }
      }),
    );
  });
});
