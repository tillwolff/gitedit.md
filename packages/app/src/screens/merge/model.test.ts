import { describe, expect, it } from 'vitest';
import { createMockServices } from '../../services/mock/index';
import type { ConflictedPageView } from '../../services/types';
import {
  cancelBullets,
  conflictContext,
  continuationMask,
  deriveRanges,
  editDraft,
  finishHint,
  foldConflictPhrase,
  initialPage,
  openRegionShift,
  operationNoun,
  pageChip,
  pickRegion,
  rebaseNote,
  removedCopy,
  sessionWords,
  renderedFoldLabel,
  resultPieces,
  resultStatus,
  mergeWords,
  diskWords,
  shiftNumbering,
  sourceFoldLabel,
  stepConflict,
  summaryOf,
  toggleSide,
  workPhrase,
} from './model';
import { inlineTokens, parseLite } from './lite';

const DEPLOY = 'docs/guides/deploy.md';
const MINE2 = '2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.';
const THEIRS2 = '2. Watch the **deploy-staging** job in the release dashboard. It takes about 12 minutes.';

async function deployPage(setup?: (s: ReturnType<typeof createMockServices>) => Promise<void>): Promise<ConflictedPageView> {
  const s = createMockServices({ startWithRepository: true });
  s.mock.startMergeSession();
  await setup?.(s);
  return s.merge.conflictedPage(DEPLOY);
}

const lineTexts = (rows: readonly { kind: string; text?: string; count?: number }[]) => rows.map((r) => (r.kind === 'fold' ? `[fold ${r.count}]` : r.text));

describe('merge model (Merge.md §4 derived values)', () => {
  it('splits the result into clean text and regions with origins', async () => {
    const page = await deployPage();
    const pieces = resultPieces(page);
    expect(pieces.map((p) => p.kind)).toEqual(['clean', 'region', 'clean', 'region', 'clean']);
    const [r1, r2] = pieces.filter((p) => p.kind === 'region');
    expect(r1).toMatchObject({ id: 'deploy-1', state: 'mine' });
    expect(r1!.kind === 'region' && r1!.parts[0]!.origin).toBe('mine');
    expect(r2).toMatchObject({ id: 'deploy-2', state: 'unresolved', parts: [] });
    // Without resultRanges the screen finds the same regions from origins and markers.
    const { resultRanges, ...rest } = page;
    expect(deriveRanges(rest as ConflictedPageView)).toEqual(resultRanges);
  });

  it('builds the board context around conflict 2: fold, heading, step 1, folded code, steps after (renumbered when open)', async () => {
    const page = await deployPage();
    const ctx = conflictContext(page, 'deploy-2')!;
    expect(ctx.top).not.toBeNull();
    expect(renderedFoldLabel(ctx.top!)).toBe('Intro and warning · conflict 1 already resolved');
    expect(sourceFoldLabel(ctx.top!)).toMatch(/^Lines 1–\d+ · conflict 1 already resolved$/);
    expect(lineTexts(ctx.before)).toEqual(['## Deploy steps', '', '1. Tag the release from `main` and push the tag:', '[fold 5]']);
    // Unresolved: the following list continues from step 1 (board: 2. / 3.).
    expect(lineTexts(ctx.afterResult)).toEqual(['2. Run the smoke tests against staging.', '3. Promote the build to production once the smoke tests pass.']);
    expect(ctx.afterPane).toEqual(['3. Run the smoke tests against staging.', '4. Promote the build to production once the smoke tests pass.']);
    expect(ctx.bottom).toBeNull();
    // Line numbers: the open region counts as one line (t0 = start + 1).
    const after = ctx.afterResult[0]!;
    expect(after.kind === 'line' && after.no).toBe(ctx.regionStart + 1);
  });

  it('renumbers the following steps from the result: mine/theirs → 3./4., both → 4./5.', async () => {
    const mine = conflictContext(await deployPage((s) => s.merge.resolve(DEPLOY, 'deploy-2', { kind: 'mine' })), 'deploy-2')!;
    expect(lineTexts(mine.afterResult).map((t) => t!.slice(0, 2))).toEqual(['3.', '4.']);
    const both = await deployPage((s) => s.merge.resolve(DEPLOY, 'deploy-2', { kind: 'both', order: 'mine-first' }));
    const ctx = conflictContext(both, 'deploy-2')!;
    expect(lineTexts(ctx.afterResult).map((t) => t!.slice(0, 2))).toEqual(['4.', '5.']);
    const piece = resultPieces(both).find((p) => p.kind === 'region' && p.id === 'deploy-2');
    expect(piece?.kind === 'region' && piece.parts.map((p) => [p.origin, p.text])).toEqual([
      ['mine', MINE2],
      ['theirs', THEIRS2.replace(/^2\./, '3.')],
    ]);
    // Source tail starts after the two region lines.
    const first = ctx.afterResult[0]!;
    expect(first.kind === 'line' && first.no).toBe(ctx.regionStart + 2);
  });

  it('edited to nothing: no region lines, the steps keep the numbering before the region', async () => {
    const page = await deployPage((s) => s.merge.resolve(DEPLOY, 'deploy-2', { kind: 'edited', text: '' }));
    const piece = resultPieces(page).find((p) => p.kind === 'region' && p.id === 'deploy-2');
    expect(piece).toMatchObject({ state: 'edited', parts: [] });
    expect(removedCopy({ mine: MINE2, theirs: THEIRS2 })).toBe('This step is removed.');
    expect(removedCopy({ mine: '**Deploy freeze**: a window.', theirs: 'x' })).toBe('This part is removed.');
  });

  it('first conflict on a page has no top fold; the bottom fold names the conflict below', async () => {
    const page = await deployPage();
    const ctx = conflictContext(page, 'deploy-1')!;
    expect(ctx.top).toBeNull();
    expect(lineTexts(ctx.before)).toEqual(['# Deploy to production', '']);
    expect(ctx.bottom).not.toBeNull();
    expect(foldConflictPhrase(ctx.bottom!.regions)).toBe('conflict 2 needs a decision');
  });

  it('folds continuation lines (indented, fenced) and blank lines leading into them', () => {
    expect(continuationMask(['1. Step:', '', '   ```bash', '   git tag', '   ```', '2. Next'])).toEqual([false, true, true, true, true, false]);
    expect(continuationMask(['```', 'code', '```', 'after'])).toEqual([true, true, true, false]);
  });

  it('shifts list numbering for an open region only when the list continues the region', () => {
    expect(openRegionShift(MINE2, ['3. Run', '4. Promote'])).toBe(-1);
    expect(openRegionShift(MINE2, ['7. Run'])).toBe(0);
    expect(openRegionShift('Plain text', ['3. Run'])).toBe(0);
    expect(shiftNumbering(['3. Run', '   code', '4. Promote', 'Paragraph', '5. Not this'], -1)).toEqual([
      '2. Run',
      '   code',
      '3. Promote',
      'Paragraph',
      '5. Not this',
    ]);
  });

  it('ticks: mine, theirs, both (yours first), untick, an own edit unticks both', () => {
    expect(toggleSide(null, 'mine')).toEqual({ kind: 'mine' });
    expect(toggleSide({ kind: 'mine' }, 'theirs')).toEqual({ kind: 'both', order: 'mine-first' });
    expect(toggleSide({ kind: 'both', order: 'mine-first' }, 'mine')).toEqual({ kind: 'theirs' });
    expect(toggleSide({ kind: 'theirs' }, 'theirs')).toBeNull();
    expect(toggleSide({ kind: 'edited', text: 'x' }, 'theirs')).toEqual({ kind: 'theirs' });
  });

  it('edit draft: both versions with continued numbering when open, else the current result', async () => {
    const page = await deployPage();
    const region = page.regions.find((r) => r.id === 'deploy-2')!;
    expect(editDraft(region, resultPieces(page))).toBe(`${MINE2}\n${THEIRS2.replace(/^2\./, '3.')}`);
    const r1 = page.regions.find((r) => r.id === 'deploy-1')!;
    expect(editDraft(r1, resultPieces(page))).toBe(r1.mine);
    expect(editDraft({ ...region, resolution: { kind: 'edited', text: 'Mine.' } }, [])).toBe('Mine.');
  });

  it('copy: summaries, status, chip, finish hint, cancel bullets (Merge.md §6)', () => {
    expect(summaryOf({ kind: 'mine' }, 'main')).toBe('kept yours');
    expect(summaryOf({ kind: 'theirs' }, 'main')).toBe('kept the version from main');
    expect(summaryOf({ kind: 'both', order: 'mine-first' }, 'main')).toBe('kept both, yours first');
    expect(summaryOf({ kind: 'edited', text: '' }, 'main')).toBe('your own text');
    const git = mergeWords({ mineLabel: 'docs/deploy-guide', theirsLabel: 'main' });
    expect(resultStatus(2, null, false, git)).toEqual({ text: 'Conflict 2 needs a decision', tone: 'danger' });
    expect(resultStatus(2, { kind: 'mine' }, false, git)).toEqual({ text: 'Conflict 2 resolved · kept yours', tone: 'success' });
    expect(resultStatus(2, { kind: 'theirs' }, false, git).text).toBe('Conflict 2 resolved · kept the version from main');
    expect(resultStatus(2, { kind: 'mine' }, true, git).text).toBe('Editing conflict 2');
    expect(pageChip(2, 1)).toEqual({ text: '1 of 2 conflicts left', tone: 'danger' });
    expect(pageChip(2, 2)).toEqual({ text: 'All conflicts resolved', tone: 'success' });
    // D-37: the Two versions window never talks about branches or conflicts.
    const disk = diskWords(1);
    expect(resultStatus(1, null, false, disk).text).toBe('Overlap 1 needs a decision');
    expect(resultStatus(1, { kind: 'theirs' }, false, disk).text).toBe('Overlap 1 decided · kept the version on disk');
    expect(pageChip(1, 0, disk).text).toBe('1 of 1 overlap left');
    expect(pageChip(2, 2, disk).text).toBe('All overlaps decided');
    expect([disk.mine.use, disk.theirs.use, diskWords(2).theirs.detail]).toEqual(['Use yours', 'Use disk version', 'Changed again meanwhile']);
    expect(finishHint(2).text).toBe('Resolve 2 more conflicts to finish.');
    expect(finishHint(1).text).toBe('Resolve 1 more conflict to finish.');
    expect(finishHint(0)).toEqual({ text: 'Ready. Finishing creates the merge commit.', ready: true });
    // A pull that stopped at one of the user's commits (a rebase, FR-GIT-14).
    expect(finishHint(0, { kind: 'rebase', from: 'origin/main' })).toEqual({ text: 'Ready. Finishing puts your commit on top of origin/main.', ready: true });
    expect(sessionWords({ startedElsewhere: false })).toEqual({ noun: 'merge', ing: 'Merging' });
    expect(sessionWords({ kind: 'rebase', startedElsewhere: false })).toEqual({ noun: 'pull', ing: 'Pulling' });
    expect(sessionWords({ kind: 'rebase', startedElsewhere: true })).toEqual({ noun: 'rebase', ing: 'Rebasing' });
    expect(operationNoun({ kind: 'rebase', startedByGitEdit: true })).toBe('pull');
    expect(operationNoun({ kind: 'rebase', startedByGitEdit: false })).toBe('rebase');
    expect(operationNoun({ kind: 'merge', startedByGitEdit: false })).toBe('merge');
    expect(rebaseNote({ from: 'origin/main', step: { current: 1, total: 2 }, message: 'docs: fix the steps\n\nBody' })).toBe(
      'Your commits go on top of origin/main one at a time (1 of 2). This one is “docs: fix the steps”; it keeps its message.',
    );
    expect(rebaseNote({ from: 'origin/main', message: '' })).toBe('Your commits go on top of origin/main. Each keeps its message.');
    expect(cancelBullets({ into: 'docs/deploy-guide', setAside: { uncommittedChanges: 4 }, startedElsewhere: false })).toEqual([
      'docs/deploy-guide goes back to how it was before you started.',
      'Your conflict decisions so far are discarded.',
      'Your 4 uncommitted changes are put back.',
      'Nothing is committed or pushed.',
    ]);
    expect(cancelBullets({ into: 'x', setAside: { uncommittedChanges: 1 }, startedElsewhere: false })[2]).toBe('Your 1 uncommitted change is put back.');
    expect(cancelBullets({ into: 'x', setAside: { uncommittedChanges: 0 }, startedElsewhere: false })).toEqual([
      'x goes back to how it was before you started.',
      'Your conflict decisions so far are discarded.',
      'Nothing is committed or pushed.',
    ]);
    expect(cancelBullets({ into: 'x', setAside: { uncommittedChanges: 4 }, startedElsewhere: true })).toHaveLength(3);
    expect(workPhrase({ uncommittedChanges: 0 })).toBeNull();
    expect(workPhrase({ uncommittedChanges: 2 })).toEqual({ text: 'Your 2 uncommitted changes', plural: true });
  });

  it('navigation: first open conflict, pinned region, previous/next across pages', async () => {
    const s = createMockServices({ startWithRepository: true });
    s.mock.startMergeSession();
    const session = s.merge.session.get()!;
    expect(initialPage(session)).toBe(DEPLOY);
    const page = await s.merge.conflictedPage(DEPLOY);
    expect(pickRegion(page, { regionId: null, land: 'auto' })?.id).toBe('deploy-2');
    expect(pickRegion(page, { regionId: 'deploy-1', land: 'auto' })?.id).toBe('deploy-1');
    expect(pickRegion(page, { regionId: null, land: 'last' })?.id).toBe('deploy-2');
    expect(stepConflict(session.conflictedPages, page, 'deploy-2', -1)).toEqual({ path: DEPLOY, regionId: 'deploy-1', land: 'auto' });
    expect(stepConflict(session.conflictedPages, page, 'deploy-2', 1)).toEqual({ path: 'docs/glossary.md', regionId: null, land: 'first' });
    expect(stepConflict(session.conflictedPages, page, 'deploy-1', -1)).toBeNull();
  });

  it('opens a whole-file conflict (asset) once every page conflict is resolved, or when the route names it', () => {
    const file = (resolution: 'mine' | 'theirs' | null) => ({
      path: 'docs/a.assets/x.png',
      displayPath: 'a.assets/x.png',
      title: 'x.png',
      kind: 'asset' as const,
      resolution,
      mine: null,
      theirs: null,
    });
    const page = (resolved: number) => ({ path: 'docs/a.md', displayPath: 'a.md', title: 'A', total: 1, resolved });
    expect(initialPage({ conflictedPages: [page(0)], binaryConflicts: [file(null)] })).toBe('docs/a.md');
    expect(initialPage({ conflictedPages: [page(1)], binaryConflicts: [file(null)] })).toBe('docs/a.assets/x.png');
    expect(initialPage({ conflictedPages: [page(1)], binaryConflicts: [file('mine')] })).toBe('docs/a.md');
    expect(initialPage({ conflictedPages: [], binaryConflicts: [file('theirs')] })).toBe('docs/a.assets/x.png');
    expect(initialPage({ conflictedPages: [page(0)], binaryConflicts: [file(null)] }, 'docs/a.assets/x.png')).toBe('docs/a.assets/x.png');
  });
});

describe('lite Markdown (panes and result)', () => {
  it('parses headings, list items, paragraphs, quotes and fences', () => {
    const text = '## Deploy steps\n\n1. Tag the release\n   continued\n- bullet\n\n> quote\n\n```bash\ngit tag\n```\nPlain';
    expect(parseLite(text).map((b) => b.kind)).toEqual(['heading', 'item', 'item', 'quote', 'code', 'para']);
    const item = parseLite(text)[1]!;
    expect(item.kind === 'item' && item.marker).toBe('1.');
    expect(item.kind === 'item' && item.spans.map((s) => text.slice(s.from, s.to))).toEqual(['Tag the release', 'continued']);
  });

  it('shows a GitHub alert quote with its label instead of the [!WARNING] marker', () => {
    const text = '> [!WARNING]\n> Deploys are frozen on Fridays.\n\n> [!NOTE] inline is a plain quote';
    const [alert, plain] = parseLite(text);
    expect(alert).toMatchObject({ kind: 'quote', alert: 'Warning' });
    expect(alert!.kind === 'quote' && alert!.spans.map((s) => text.slice(s.from, s.to))).toEqual(['Deploys are frozen on Fridays.']);
    expect(plain).toMatchObject({ kind: 'quote' });
    expect(plain!.kind === 'quote' && plain!.alert).toBeUndefined();
  });

  it('tokenizes bold, code and links and splits at highlights (word marks)', () => {
    const text = MINE2;
    const span = { from: 3, to: text.length };
    const tokens = inlineTokens(text, span, [{ from: text.indexOf('in CI'), to: text.indexOf('in CI') + 5 }]);
    const strong = tokens.find((t) => t.strong)!;
    expect(text.slice(strong.from, strong.to)).toBe('deploy-staging');
    const mark = tokens.find((t) => t.mark)!;
    expect(text.slice(mark.from, mark.to)).toBe('in CI');
    const code = inlineTokens('Tag `main` now', { from: 0, to: 14 }).find((t) => t.code)!;
    expect('Tag `main` now'.slice(code.from, code.to)).toBe('main');
    const link = inlineTokens('See [hotfix](../x.md).', { from: 0, to: 22 }).find((t) => t.link)!;
    expect('See [hotfix](../x.md).'.slice(link.from, link.to)).toBe('hotfix');
    expect(inlineTokens('snake_case_word', { from: 0, to: 15 }).every((t) => !t.em)).toBe(true);
  });
});
