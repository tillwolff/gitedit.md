import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { decode, encode } from '@gitedit/text';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MAX_MARKER_SIZE,
  MergeResolver,
  applyResolutions,
  buildMergeDocument,
  buildMergeDocumentFromMarkers,
  diffConflictRegion,
  hasConflictMarkers,
  initialEditText,
  isTicked,
  mergeCounts,
  mergeTexts,
  resolutionSummary,
  toggleResolution,
  type ConflictRegion,
  type MergeDocument,
  type Resolution,
} from '../src/index';
import { git, gitMergeFile, hasGit } from './git-helpers';

interface Stages {
  base: string;
  mine: string;
  theirs: string;
  /** git's merge output in the working tree (`--state merging`, conflict style `merge`). */
  worktree: string;
}

const PAGES = ['docs/guides/deploy.md', 'docs/glossary.md'] as const;
let dir = '';
const stages = new Map<string, Stages>();

beforeAll(async () => {
  if (!hasGit) return;
  dir = mkdtempSync(join(tmpdir(), 'gedm-'));
  // @ts-expect-error -- plain .mjs tool without types
  const { createFixture } = (await import('../../../tools/fixture-repo/create.mjs')) as {
    createFixture: (d: string, o: object) => Promise<{ layout: { repo: string } }>;
  };
  const manifest = await createFixture(dir, { state: 'merging', force: true, quiet: true });
  const repo = manifest.layout.repo;
  for (const p of PAGES) {
    const show = (spec: string) => decode(new Uint8Array(Buffer.from(git(['show', spec], repo).stdout, 'utf8'))).text;
    stages.set(p, {
      base: show(`:1:${p}`),
      mine: show(`:2:${p}`),
      theirs: show(`:3:${p}`),
      worktree: decode(new Uint8Array(readFileSync(join(repo, p)))).text,
    });
  }
}, 120_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const docOf = (p: string, o: Partial<Parameters<typeof buildMergeDocument>[0]> = {}): MergeDocument => {
  const s = stages.get(p)!;
  return buildMergeDocument({ path: p, base: s.base, mine: s.mine, theirs: s.theirs, mineLabel: 'HEAD', theirsLabel: 'main', ...o });
};

describe.runIf(hasGit)('merge model on the fixture (Merge board: deploy.md has 2 conflicts, glossary.md 1)', () => {
  it('finds exactly the conflicts git wrote into the working tree, byte for byte', () => {
    for (const p of PAGES) {
      const doc = docOf(p);
      expect(doc.regions).toHaveLength(p.endsWith('deploy.md') ? 2 : 1);
      // Unresolved regions keep git-style markers: the result is git's merge output.
      expect(applyResolutions(doc, {}).text).toBe(stages.get(p)!.worktree);
      expect(mergeCounts(doc, {})).toEqual({ total: doc.regions.length, resolved: 0, left: doc.regions.length });
    }
  });

  it('matches git merge-file (zealous-alnum) in merge and diff3 styles', () => {
    for (const p of PAGES) {
      const s = stages.get(p)!;
      const merge = docOf(p, { level: 'zealous-alnum', mineLabel: 'mine', theirsLabel: 'theirs' });
      const want = gitMergeFile(s.base, s.mine, s.theirs);
      expect(applyResolutions(merge, {}).text).toBe(want.text);
      expect(merge.regions).toHaveLength(want.conflicts);
      const diff3 = docOf(p, { level: 'zealous-alnum', style: 'diff3', mineLabel: 'mine', theirsLabel: 'theirs', baseLabel: 'base' });
      const want3 = gitMergeFile(s.base, s.mine, s.theirs, { diff3: true });
      expect(applyResolutions(diff3, {}).text).toBe(want3.text);
      expect(diff3.regions).toHaveLength(want3.conflicts);
    }
    // diff3 style does not join the intro and the warning: 3 regions in deploy.md, like git.
    expect(docOf('docs/guides/deploy.md', { style: 'diff3' }).regions).toHaveLength(3);
  });

  // Regression: a merge document built from the stages always wrote seven-character markers for the regions left open,
  // whatever length the file's conflict-marker-size gave git's markers (FR-GIT-07).
  it.each([3, 32])('writes the open regions in git merge-file --marker-size=%i, and reads them back', (markerSize) => {
    for (const p of PAGES) {
      const s = stages.get(p)!;
      for (const diff3 of [false, true]) {
        const doc = docOf(p, {
          level: 'zealous-alnum',
          mineLabel: 'mine',
          theirsLabel: 'theirs',
          baseLabel: 'base',
          markerSize,
          ...(diff3 ? { style: 'diff3' } : {}),
        });
        const want = gitMergeFile(s.base, s.mine, s.theirs, { diff3, markerSize });
        expect(applyResolutions(doc, {}).text).toBe(want.text);
        const back = buildMergeDocumentFromMarkers({ path: p, text: want.text, markerSize });
        expect([back.markerSize, back.regions.map((r) => [r.mine, r.theirs])]).toEqual([markerSize, doc.regions.map((r) => [r.mine, r.theirs])]);
        expect([hasConflictMarkers(want.text, markerSize), hasConflictMarkers(want.text)]).toEqual([true, false]);
      }
    }
  });

  it('matches git merge-file --ours / --theirs for all-mine / all-theirs resolutions', () => {
    for (const p of PAGES) {
      const s = stages.get(p)!;
      const doc = docOf(p, { level: 'zealous-alnum' });
      const all = (kind: 'mine' | 'theirs') => Object.fromEntries(doc.regions.map((r) => [r.id, { kind } as Resolution]));
      for (const [kind, flag] of [
        ['mine', '--ours'],
        ['theirs', '--theirs'],
      ] as const) {
        const res = applyResolutions(doc, all(kind));
        expect(res.unresolved).toEqual([]);
        expect(res.text).toBe(gitMergeFileFavor(s, flag));
      }
    }
  });

  it('describes the regions like the Merge board (§8)', () => {
    const doc = docOf('docs/guides/deploy.md');
    const [c1, c2] = doc.regions as [ConflictRegion, ConflictRegion];
    expect(c1).toMatchObject({
      id: 'c1',
      index: 1,
      contextHeading: 'Deploy to production',
      startLine: 12,
      summaryLabel: 'Intro, warning and Pipeline section',
    });
    expect(c1.mine.startsWith('This guide walks through shipping a release of the platform, from a')).toBe(true);
    expect(c1.theirs.startsWith('This guide walks through shipping a release. It takes about 30')).toBe(true);
    expect(c2).toMatchObject({
      id: 'c2',
      index: 2,
      contextHeading: 'Deploy steps',
      startLine: 43,
      summaryLabel: 'Step 2',
      base: '2. Watch the deploy job in CI.',
      mine: '2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.',
      theirs: '2. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.',
    });
    const words = (text: string, ranges: ConflictRegion['mineHighlights']) => ranges.map((r) => text.slice(r.from, r.to));
    expect(words(c2.mine, c2.mineHighlights)).toEqual(['CI', '8']);
    expect(words(c2.theirs, c2.theirsHighlights)).toEqual(['the release dashboard', '12']);
    const g = docOf('docs/glossary.md').regions[0]!;
    expect(g).toMatchObject({ contextHeading: 'Glossary', summaryLabel: 'List items', base: '' });
    expect(g.mine.split('\n')).toEqual([
      '- **Local development**: Running the platform on your machine with Docker. See [Local development](guides/local-development.md).',
      '- **Local stack**: The containers that `make dev` starts: api, worker, web and Postgres.',
    ]);
  });

  it('applies mine / theirs / both / edited and renumbers the following steps (Merge.md "Renumbering")', () => {
    const doc = docOf('docs/guides/deploy.md');
    const tail = (text: string) => text.slice(text.indexOf('## Deploy steps'), text.indexOf('!!! tip'));
    const c1: Resolution = { kind: 'mine' };
    const step = (n: string, where: string, time: string) => `${n} Watch the **deploy-staging** job ${where}. It takes about ${time}.`;
    const lines = (r: Resolution | null) =>
      tail(applyResolutions(doc, { c1, c2: r }).text)
        .split('\n')
        .filter((l) => /^\d+\./.test(l));
    expect(lines({ kind: 'mine' })).toEqual([
      '1. Tag the release from `main` and push the tag:',
      step('2.', 'in CI', '8 minutes'),
      '3. Run the smoke tests against staging.',
    ]);
    expect(lines({ kind: 'theirs' })).toEqual([
      '1. Tag the release from `main` and push the tag:',
      step('2.', 'in the release dashboard', '12 minutes'),
      '3. Run the smoke tests against staging.',
    ]);
    expect(lines({ kind: 'both', order: 'mine-first' })).toEqual([
      '1. Tag the release from `main` and push the tag:',
      step('2.', 'in CI', '8 minutes'),
      step('3.', 'in the release dashboard', '12 minutes'),
      '4. Run the smoke tests against staging.',
    ]);
    expect(lines({ kind: 'edited', text: '' })).toEqual(['1. Tag the release from `main` and push the tag:', '2. Run the smoke tests against staging.']);
    expect(lines({ kind: 'edited', text: '2. Watch it.\n3. Then wait.' })).toEqual([
      '1. Tag the release from `main` and push the tag:',
      '2. Watch it.',
      '3. Then wait.',
      '4. Run the smoke tests against staging.',
    ]);
  });

  it('keeps everything outside the regions byte-exact and reports origins and ranges', () => {
    const s = stages.get('docs/guides/deploy.md')!;
    const doc = docOf('docs/guides/deploy.md');
    const res = applyResolutions(doc, { c1: { kind: 'mine' }, c2: { kind: 'both', order: 'mine-first' } });
    // With c1 = mine and c2 = mine, the result equals the mine stage except for theirs' auto-merged changes.
    const mineOnly = applyResolutions(doc, { c1: { kind: 'mine' }, c2: { kind: 'mine' } }).text;
    expect(mineOnly.startsWith(s.mine.slice(0, s.mine.indexOf('This guide')))).toBe(true);
    const o2 = res.origins.filter((o) => o.regionId === 'c2');
    expect(o2.map((o) => o.origin)).toEqual(['mine', 'theirs']);
    expect(res.text.slice(o2[0]!.from, o2[0]!.to)).toBe('2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.');
    expect(res.text.slice(o2[1]!.from, o2[1]!.to)).toBe('3. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.');
    expect(res.ranges.map((r) => `${r.regionId}:${r.state}`)).toEqual(['c1:mine', 'c2:both']);
    const removed = applyResolutions(doc, { c1: { kind: 'mine' }, c2: { kind: 'edited', text: '' } });
    const e = removed.origins.find((o) => o.regionId === 'c2')!;
    expect(e).toMatchObject({ origin: 'edited' });
    expect(e.from).toBe(e.to);
    // Unresolved regions are reported and keep markers.
    const partial = applyResolutions(doc, { c1: { kind: 'theirs' } });
    expect(partial.unresolved).toEqual(['c2']);
    expect(hasConflictMarkers(partial.text)).toBe(true);
    expect(hasConflictMarkers(res.text)).toBe(false);
  });

  it('parses git conflict markers in the working tree into the same regions', () => {
    for (const p of PAGES) {
      const s = stages.get(p)!;
      const fromMarkers = buildMergeDocumentFromMarkers({ path: p, text: s.worktree, theirsLabel: 'main' });
      const fromStages = docOf(p);
      expect(fromMarkers.mineLabel).toBe('HEAD');
      expect(fromMarkers.regions.map((r) => [r.mine, r.theirs, r.startLine, r.contextHeading])).toEqual(
        fromStages.regions.map((r) => [r.mine, r.theirs, r.startLine, r.contextHeading]),
      );
      expect(applyResolutions(fromMarkers, {}).text).toBe(s.worktree);
      const all = Object.fromEntries(fromStages.regions.map((r) => [r.id, { kind: 'theirs' } as Resolution]));
      expect(applyResolutions(fromMarkers, all).text).toBe(applyResolutions(fromStages, all).text);
    }
  });

  it('gives block-level and word-level detail for the Mine/Theirs panes', () => {
    const c2 = docOf('docs/guides/deploy.md').regions[1]!;
    const d = diffConflictRegion(c2);
    expect(d.mine).toHaveLength(1);
    const mine = d.mine[0]!;
    const theirs = d.theirs[0]!;
    expect(mine).toMatchObject({ type: 'listItem', marker: '2.', change: 'mod' });
    const text = (b: typeof mine, op: string) => ('runs' in b ? b.runs.filter((r) => r.op === op).map((r) => r.text) : []);
    expect(text(mine, 'del')).toEqual(['CI', '8']);
    expect(text(mine, 'add')).toEqual([]);
    expect(text(theirs, 'add')).toEqual(['the release dashboard', '12']);
  });
});

/** `git merge-file -p --ours|--theirs` (labels do not matter: there are no markers). */
function gitMergeFileFavor(s: Stages, flag: '--ours' | '--theirs'): string {
  const d = mkdtempSync(join(tmpdir(), 'gedf-'));
  try {
    gitMergeFile(s.base, s.mine, s.theirs, { dir: d });
    const r = git(['merge-file', '-p', flag, 'mine.txt', 'base.txt', 'theirs.txt'], d);
    return r.stdout;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

describe('merge model (synthetic)', () => {
  const base = 'Intro.\n\n1. one\n2. two\n3. three\n';
  const mine = 'Intro.\n\n1. one\n2. two (mine)\n3. three\n';
  const theirs = 'Intro.\n\n1. one\n2. two (theirs)\n3. three\n';
  const doc = buildMergeDocument({ path: 'a.md', base, mine, theirs, mineLabel: 'docs/x', theirsLabel: 'main' });

  it('builds regions and clean segments', () => {
    expect(doc.segments.map((s) => s.kind)).toEqual(['clean', 'conflict', 'clean']);
    expect(doc.regions[0]).toMatchObject({ mine: '2. two (mine)', theirs: '2. two (theirs)', base: '2. two', startLine: 4 });
  });

  it('keeps a marker length up to MAX_MARKER_SIZE; a longer one (git accepts up to 2^31 - 1) is written as seven', () => {
    const open = (markerSize?: number) =>
      applyResolutions(buildMergeDocument({ path: 'a.md', base, mine, theirs, mineLabel: 'docs/x', theirsLabel: 'main', markerSize }), {}).text;
    expect(
      open(MAX_MARKER_SIZE)
        .split('\n')
        .find((l) => l.startsWith('<')),
    ).toBe(`${'<'.repeat(MAX_MARKER_SIZE)} docs/x`);
    for (const huge of [MAX_MARKER_SIZE + 1, 2 ** 31 - 1]) expect(open(huge)).toBe(open());
    expect(open()).toContain('\n<<<<<<< docs/x\n');
    const text = `${'<'.repeat(40)} a\nx\n${'='.repeat(40)}\ny\n${'>'.repeat(40)} b\n`;
    expect(buildMergeDocumentFromMarkers({ path: 'a.md', text, markerSize: 2 ** 31 - 1 }).regions).toEqual([]);
  });

  it('keeps CRLF and BOM through the canonical text convention (decode → merge → encode)', () => {
    const crlf = (s: string) => new Uint8Array(Buffer.from(`﻿${s.replace(/\n/g, '\r\n')}`, 'utf8'));
    const [b, m, t] = [decode(crlf(base)), decode(crlf(mine)), decode(crlf(theirs))];
    const d = buildMergeDocument({ path: 'a.md', base: b.text, mine: m.text, theirs: t.text, mineLabel: 'x', theirsLabel: 'y' });
    const out = encode(applyResolutions(d, { c1: { kind: 'theirs' } }).text, m.encoding);
    expect(Buffer.from(out).toString('utf8')).toBe(`﻿${theirs.replace(/\n/g, '\r\n')}`);
  });

  it('handles add/add conflicts without a base and files without a final newline', () => {
    const d = buildMergeDocument({ path: 'n.md', base: null, mine: '# A\n\nmine', theirs: '# A\n\ntheirs', mineLabel: 'x', theirsLabel: 'y' });
    expect(d.regions[0]).toMatchObject({ base: null, mine: 'mine', theirs: 'theirs' });
    expect(applyResolutions(d, { c1: { kind: 'mine' } }).text).toBe('# A\n\nmine');
    expect(applyResolutions(d, { c1: { kind: 'edited', text: 'own' } }).text).toBe('# A\n\nown');
    expect(applyResolutions(d, {}).text).toBe('# A\n\n<<<<<<< x\nmine\n=======\ntheirs\n>>>>>>> y\n');
  });

  it('widens regions to whole blocks with granularity "blocks" (never splits a list item)', () => {
    const b2 = '- first item\n  continued here\n  and here\n- second\n';
    const m2 = '- first item\n  continued HERE mine\n  and here\n- second\n';
    const t2 = '- first item\n  continued here theirs\n  and here\n- second\n';
    const lines = buildMergeDocument({ path: 'l.md', base: b2, mine: m2, theirs: t2, mineLabel: 'x', theirsLabel: 'y' });
    expect(lines.regions[0]!.mine).toBe('  continued HERE mine');
    const blocks = buildMergeDocument({ path: 'l.md', base: b2, mine: m2, theirs: t2, mineLabel: 'x', theirsLabel: 'y', granularity: 'blocks' });
    expect(blocks.regions).toHaveLength(1);
    expect(blocks.regions[0]!.mine).toBe('- first item\n  continued HERE mine\n  and here');
    expect(blocks.regions[0]!.theirs).toBe('- first item\n  continued here theirs\n  and here');
    expect(applyResolutions(blocks, { c1: { kind: 'theirs' } }).text).toBe(applyResolutions(lines, { c1: { kind: 'theirs' } }).text);
    // Two conflicts inside one paragraph join into one region.
    const pb = 'One two three\nfour five six\nseven eight nine\n';
    const pm = 'One TWO three\nfour five six\nseven EIGHT nine\n';
    const pt = 'One 2 three\nfour five six\nseven 8 nine\n';
    expect(buildMergeDocument({ path: 'p.md', base: pb, mine: pm, theirs: pt, mineLabel: 'x', theirsLabel: 'y', level: 'eager' }).regions).toHaveLength(2);
    expect(
      buildMergeDocument({ path: 'p.md', base: pb, mine: pm, theirs: pt, mineLabel: 'x', theirsLabel: 'y', level: 'eager', granularity: 'blocks' }).regions,
    ).toHaveLength(1);
  });

  it('ignores incomplete marker blocks', () => {
    const text = 'a\n<<<<<<< x\nb\n=======\nc\n';
    expect(hasConflictMarkers(text)).toBe(false);
    expect(buildMergeDocumentFromMarkers({ path: 'a.md', text }).segments).toEqual([{ kind: 'clean', text }]);
  });

  it('implements the Merge board ticks, summaries and edit text', () => {
    expect(toggleResolution(null, 'mine')).toEqual({ kind: 'mine' });
    expect(toggleResolution({ kind: 'mine' }, 'theirs')).toEqual({ kind: 'both', order: 'mine-first' });
    expect(toggleResolution({ kind: 'both', order: 'mine-first' }, 'mine')).toEqual({ kind: 'theirs' });
    expect(toggleResolution({ kind: 'theirs' }, 'theirs')).toBeNull();
    expect(toggleResolution({ kind: 'edited', text: 'x' }, 'theirs')).toEqual({ kind: 'theirs' });
    expect(isTicked({ kind: 'both', order: 'mine-first' }, 'theirs')).toBe(true);
    expect(isTicked({ kind: 'edited', text: '' }, 'mine')).toBe(false);
    expect(resolutionSummary({ kind: 'mine' }, 'main')).toBe('kept yours');
    expect(resolutionSummary({ kind: 'theirs' }, 'main')).toBe('kept the version from main');
    expect(resolutionSummary({ kind: 'both', order: 'mine-first' }, 'main')).toBe('kept both, yours first');
    expect(resolutionSummary({ kind: 'edited', text: '' }, 'main')).toBe('your own text');
    // Unresolved: both versions, theirs renumbered to follow mine (Merge board startEdit).
    expect(initialEditText(doc.regions[0]!, null)).toBe('2. two (mine)\n3. two (theirs)');
    expect(initialEditText(doc.regions[0]!, { kind: 'theirs' })).toBe('2. two (theirs)');
  });

  it('undo/redo snapshots every tick, Done and Reset like the Merge board', () => {
    const r = new MergeResolver(doc);
    expect(r.counts()).toEqual({ total: 1, resolved: 0, left: 1 });
    r.toggle('c1', 'mine');
    r.toggle('c1', 'theirs');
    expect(r.resolution('c1')).toEqual({ kind: 'both', order: 'mine-first' });
    expect(r.result().text).toBe('Intro.\n\n1. one\n2. two (mine)\n3. two (theirs)\n4. three\n');
    r.edit('c1', '2. own');
    expect(r.counts().resolved).toBe(1);
    r.reset('c1');
    expect(r.resolution('c1')).toBeNull();
    expect(r.canRedo).toBe(false);
    r.undo();
    expect(r.resolution('c1')).toEqual({ kind: 'edited', text: '2. own' });
    r.undo();
    r.undo();
    expect(r.resolution('c1')).toEqual({ kind: 'mine' });
    expect(r.canRedo).toBe(true);
    r.redo();
    expect(r.resolution('c1')?.kind).toBe('both');
    // A new step clears the redo stack.
    r.toggle('c1', 'mine');
    expect(r.resolution('c1')).toEqual({ kind: 'theirs' });
    expect(r.canRedo).toBe(false);
    r.undo();
    r.undo();
    r.undo();
    expect(r.resolution('c1')).toBeNull();
    expect(r.canUndo).toBe(false);
  });
});

describe('an open page and a change on disk (mergeTexts, refine: words; FR-REPO-09)', () => {
  const base = '# Deploy\n\n1. Tag the release.\n2. Watch the deploy job in CI.\n3. Run the smoke tests against staging.\n';

  it('combines edits of neighbouring lines, which git counts as one conflict', () => {
    const mine = base.replace('against staging.', 'against staging. Twice.');
    const theirs = base.replace('in CI', 'in the dashboard');
    expect(buildMergeDocument({ path: 'd.md', base, mine, theirs, mineLabel: 'y', theirsLabel: 'd' }).regions).toHaveLength(1);
    expect(mergeTexts(base, mine, theirs)).toBe(base.replace('against staging.', 'against staging. Twice.').replace('in CI', 'in the dashboard'));
  });

  it('combines edits of different words in one paragraph', () => {
    const para = 'Deploys are frozen on Fridays after 14:00 UTC. Use the hotfix process instead.\n';
    expect(mergeTexts(para, para.replace('Fridays', 'Fridays and Saturdays'), para.replace('instead.', 'instead, and tell the team.'))).toBe(
      'Deploys are frozen on Fridays and Saturdays after 14:00 UTC. Use the hotfix process instead, and tell the team.\n',
    );
  });

  it('leaves the words both changed differently to the user, as regions of whole blocks', () => {
    const mine = base.replace('the smoke tests', 'the unit tests');
    const theirs = base.replace('the smoke tests', 'the load tests').replace('in CI', 'in the dashboard');
    expect(mergeTexts(base, mine, theirs)).toBeNull();
    // Both typed at the same place: which goes first is the user's call too.
    expect(mergeTexts(base, base.replace('staging.', 'staging. A'), base.replace('staging.', 'staging. B'))).toBeNull();
    const doc = buildMergeDocument({ path: 'd.md', base, mine, theirs, mineLabel: 'Yours', theirsLabel: 'On disk', refine: 'words', granularity: 'blocks' });
    expect(doc.regions).toHaveLength(1);
    expect(doc.regions[0]).toMatchObject({ mine: '3. Run the unit tests against staging.', theirs: '3. Run the load tests against staging.' });
    // The change elsewhere is combined already: either choice keeps it.
    expect(applyResolutions(doc, { c1: { kind: 'mine' } }).text).toBe(mine.replace('in CI', 'in the dashboard'));
  });

  it('agrees with the merge document: no regions exactly when the texts combine, to the same text', () => {
    const word = fc.constantFrom('alpha', 'beta', 'gamma', 'delta', '\n', ' ', '\n\n', '- ', '1. ');
    const text = fc.array(word, { maxLength: 30 }).map((w) => w.join(''));
    const edit = (t: string) =>
      fc.tuple(fc.nat(t.length), fc.nat(6), fc.array(word, { maxLength: 4 })).map(([at, del, ins]) => t.slice(0, at) + ins.join('') + t.slice(at + del));
    fc.assert(
      fc.property(
        text.chain((b) => fc.tuple(fc.constant(b), edit(b), edit(b))),
        ([b, m, t]) => {
          const merged = mergeTexts(b, m, t);
          const doc = buildMergeDocument({ path: 'p.md', base: b, mine: m, theirs: t, mineLabel: 'y', theirsLabel: 'd', refine: 'words' });
          expect(merged === null).toBe(doc.regions.length > 0);
          expect(merged === null ? null : applyResolutions(doc, {}).text).toBe(merged);
          // Nothing of either side is lost when the other side changed nothing.
          expect(mergeTexts(b, m, b)).toBe(m);
          expect(mergeTexts(b, b, t)).toBe(t);
        },
      ),
      { numRuns: 300 },
    );
  });
});
