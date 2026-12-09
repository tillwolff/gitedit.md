/**
 * Adversarial integration tests (review pass): FR-GIT-11..15 safety and correctness against real git. Each test
 * names the scenario it guards; most were written to reproduce a bug before it was fixed.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitEditError, ProcessRunner, RelPath } from '@gitedit/platform';
import { createTestRunner, git, gitTry, initRepo, makeEngine, tempDir, writeFiles } from './helpers/node';
import { repos, open, read, useRepoCleanup } from './helpers/adversarial';

useRepoCleanup();

describe('a pull whose commits moved what the user had staged (FR-GIT-01, FR-GIT-03, FR-TREE-05)', () => {
  // git puts the set-aside changes back with rename detection, so the edit of a page the colleague moved lands at its
  // new path; the staging has to follow it there.
  /** A ten-line page whose lines name it (`a1` to `a10`), so that git pairs each page with its own move. */
  const pageOf = (name: string) => Array.from({ length: 10 }, (_, i) => `${name}${i + 1}`).join('\n') + '\n';
  const page = pageOf('l');
  /** `text` with line `n` (from 1) replaced, for each pair. */
  const edit = (text: string, ...lines: [number, string][]) => {
    const out = text.split('\n');
    for (const [n, to] of lines) out[n - 1] = to;
    return out.join('\n');
  };
  const porcelain = (dir: string) => git(dir, ['status', '--porcelain']).split('\n').filter(Boolean).sort();
  const indexed = (dir: string, ...paths: string[]) => git(dir, ['ls-files', '--', ...paths]);
  /** Similar enough for git's rename detection, and binary. */
  const image = (seed: number) =>
    Uint8Array.from({ length: 2000 }, (_, i) => (i < 4 ? [0x89, 0x50, 0x4e, 0x47][i]! : i % 7 === 0 ? 0 : i === 100 + seed ? 0x41 : (i * 13) & 0x7f));
  /** `git mv` into a folder that may not exist yet. */
  const move = (dir: string, from: string, to: string) => {
    mkdirSync(nodePath.dirname(nodePath.join(dir, to)), { recursive: true });
    git(dir, ['mv', from, to]);
  };
  /** A clone pushed to a bare remote, and the colleague's commit there (`colleague` changes their clone). */
  const setup = (files: Record<string, string | Uint8Array>, colleague: (other: string) => void, o: { local?: boolean } = {}) => {
    const origin = tempDir();
    git(origin, ['init', '-q', '--bare', '-b', 'main']);
    const dir = initRepo({ 'o.md': 'one\ntwo\nthree\n' });
    writeFiles(dir, files);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'pages']);
    git(dir, ['remote', 'add', 'origin', origin]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    const other = tempDir();
    git(other, ['clone', '-q', origin, '.']);
    colleague(other);
    git(other, ['add', '-A']);
    git(other, ['commit', '-qm', 'remote']);
    git(other, ['push', '-q']);
    // The user's own commit, so a merge or rebase pull has to merge or rebase.
    if (o.local) {
      writeFiles(dir, { 'mine.md': 'mine\n' });
      git(dir, ['add', 'mine.md']);
      git(dir, ['commit', '-qm', 'local']);
    }
    return dir;
  };

  for (const [strategy, outcome] of [
    ['rebase', 'rebased'],
    ['merge', 'merged'],
    ['ff-only', 'fast-forward'],
  ] as const)
    it(`keeps a staged edit of a page the colleague moved staged at its new path (${strategy})`, async () => {
      // Regression: the page came back unstaged at its new path, so "Commit 1 file" became "Commit all".
      const [a, b, c] = [pageOf('a'), pageOf('b'), pageOf('c')];
      const dir = setup(
        { 'docs/a.md': a, 'docs/b.md': b, 'docs/c.md': c },
        (other) => {
          move(other, 'docs/a.md', 'guide/a.md');
          // Moved and changed elsewhere in the page: the staged change is applied to the colleague's version.
          writeFiles(other, { 'guide/a.md': edit(a, [9, 'a9 colleague']) });
          git(other, ['mv', 'docs/b.md', 'guide/b.md']);
          git(other, ['mv', 'docs/c.md', 'guide/c.md']);
        },
        { local: strategy !== 'ff-only' },
      );
      const { repo } = await open(dir);
      // a.md staged and then typed on, b.md staged, c.md edited and not staged.
      writeFiles(dir, { 'docs/a.md': edit(a, [1, 'a1 staged']), 'docs/b.md': edit(b, [2, 'b2 staged']) });
      git(dir, ['add', 'docs/a.md', 'docs/b.md']);
      writeFiles(dir, { 'docs/a.md': edit(a, [1, 'a1 staged'], [5, 'a5 typed']), 'docs/c.md': edit(c, [3, 'c3 mine']) });
      expect(await repo.pull({ strategy })).toMatchObject({ strategy, outcome });
      expect(porcelain(dir)).toEqual([' M guide/c.md', 'M  guide/b.md', 'MM guide/a.md']);
      expect([git(dir, ['show', ':guide/a.md']), read(dir, 'guide/a.md')]).toEqual([
        edit(a, [1, 'a1 staged'], [9, 'a9 colleague']).trimEnd(),
        edit(a, [1, 'a1 staged'], [5, 'a5 typed'], [9, 'a9 colleague']),
      ]);
      expect([git(dir, ['show', ':guide/b.md']), git(dir, ['show', ':guide/c.md'])]).toEqual([edit(b, [2, 'b2 staged']).trimEnd(), c.trimEnd()]);
      expect(read(dir, 'guide/c.md')).toBe(edit(c, [3, 'c3 mine']));
      expect([indexed(dir, 'docs'), existsSync(nodePath.join(dir, 'docs')), git(dir, ['stash', 'list'])]).toEqual(['', false, '']);
    });

  it('follows a moved folder of pages, with Windows line endings and an image', async () => {
    const crlf = (t: string) => t.replace(/\n/g, '\r\n');
    for (const autocrlf of [false, true]) {
      // Pages committed with CRLF, or with LF and checked out with CRLF (core.autocrlf=true, the Windows default).
      const [a, b] = [pageOf('a'), pageOf('b')];
      const stored = (t: string) => (autocrlf ? t : crlf(t));
      const dir = setup({ 'docs/a.md': stored(a), 'docs/sub/b.md': stored(b), 'docs/img.png': image(1) }, (other) => git(other, ['mv', 'docs', 'guide']));
      if (autocrlf) {
        git(dir, ['config', 'core.autocrlf', 'true']);
        for (const p of ['docs/a.md', 'docs/sub/b.md']) rmSync(nodePath.join(dir, p));
        git(dir, ['checkout', '--', 'docs']);
      }
      expect(read(dir, 'docs/a.md')).toBe(crlf(a));
      const { repo } = await open(dir);
      writeFiles(dir, { 'docs/a.md': crlf(edit(a, [1, 'a1 staged'])), 'docs/sub/b.md': crlf(edit(b, [2, 'b2 staged'])), 'docs/img.png': image(2) });
      git(dir, ['add', 'docs']);
      writeFiles(dir, { 'docs/a.md': crlf(edit(a, [1, 'a1 staged'], [5, 'a5 typed'])) });
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('fast-forward');
      expect(porcelain(dir)).toEqual(['M  guide/img.png', 'M  guide/sub/b.md', 'MM guide/a.md']);
      // As `git show` prints the blob (the helper drops the last "\n").
      const blob = (t: string) => stored(t).replace(/\n$/, '');
      expect([git(dir, ['show', ':guide/a.md']), git(dir, ['show', ':guide/sub/b.md'])]).toEqual([
        blob(edit(a, [1, 'a1 staged'])),
        blob(edit(b, [2, 'b2 staged'])),
      ]);
      expect(read(dir, 'guide/a.md')).toBe(crlf(edit(a, [1, 'a1 staged'], [5, 'a5 typed'])));
      expect(git(dir, ['rev-parse', ':guide/img.png'])).toBe(git(dir, ['hash-object', '--stdin'], { input: image(2) }));
      expect(indexed(dir, 'docs')).toBe('');
    }
  });

  // git's own setting decides: by default ("conflict") the new pages go to the new folder as conflicts, which stay as
  // git left them; with "true" they go there staged.
  for (const [directoryRenames, want] of [
    ['conflict', { outcome: 'autostash-conflicts', status: ['M  guide/a.md', 'UA guide/d.md', 'UA guide/n.md'], staged: [null, null], deleted: false }],
    ['true', { outcome: 'fast-forward', status: ['AD guide/d.md', 'AM guide/n.md', 'M  guide/a.md'], staged: ['new', 'deleted'], deleted: true }],
  ] as const)
    it(`keeps a new page staged in a folder the colleague moved where git put it, never at the old path (merge.directoryRenames=${directoryRenames})`, async () => {
      // Regression: the new pages were staged again at the old path, where they were no longer on disk.
      const dir = setup({ 'docs/a.md': page, 'docs/b.md': pageOf('b') }, (other) => git(other, ['mv', 'docs', 'guide']));
      git(dir, ['config', 'merge.directoryRenames', directoryRenames]);
      const { repo } = await open(dir);
      // A staged edit, a new page staged and then typed on, and one staged and then deleted (GitEdit deletes to the
      // trash and leaves the index alone).
      writeFiles(dir, { 'docs/a.md': edit(page, [1, 'l1 staged']), 'docs/n.md': 'new\n', 'docs/d.md': 'deleted\n' });
      git(dir, ['add', 'docs']);
      writeFiles(dir, { 'docs/n.md': 'new\ntyped on\n' });
      rmSync(nodePath.join(dir, 'docs/d.md'));
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe(want.outcome);
      expect(porcelain(dir)).toEqual(want.status);
      expect([indexed(dir, 'docs'), git(dir, ['show', ':guide/a.md']), read(dir, 'guide/n.md')]).toEqual([
        '',
        edit(page, [1, 'l1 staged']).trimEnd(),
        'new\ntyped on\n',
      ]);
      const stage0 = (p: string) => (gitTry(dir, ['show', `:0:${p}`]).status === 0 ? git(dir, ['show', `:0:${p}`]) : null);
      expect([stage0('guide/n.md'), stage0('guide/d.md'), existsSync(nodePath.join(dir, 'guide/d.md'))]).toEqual([...want.staged, !want.deleted]);
    });

  it('a staged deletion or move of a page the colleague moved too', async () => {
    // A deletion of a page the colleague moved is a conflict at the new path (git's apply); it is left as git left it.
    {
      const dir = setup({ 'docs/a.md': page, 'c.md': 'c\n' }, (other) => move(other, 'docs/a.md', 'guide/a.md'));
      const { repo } = await open(dir);
      git(dir, ['rm', '-q', 'docs/a.md']);
      writeFiles(dir, { 'c.md': 'c staged\n' });
      git(dir, ['add', 'c.md']);
      const r = await repo.pull({ strategy: 'rebase' });
      expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'guide/a.md' })] });
      expect(porcelain(dir)).toEqual(['M  c.md', 'UD guide/a.md']);
      expect(indexed(dir, 'docs')).toBe('');
    }
    // Moved in GitEdit to where the colleague moved it too: the staged edit of the moved page stays staged there.
    {
      const dir = setup({ 'docs/a.md': page }, (other) => {
        git(other, ['mv', 'docs/a.md', 'docs/c.md']);
        writeFiles(other, { 'docs/c.md': edit(page, [9, 'l9 colleague']) });
      });
      const { repo } = await open(dir);
      git(dir, ['mv', 'docs/a.md', 'docs/c.md']);
      git(dir, ['reset', '-q', '--', 'docs/a.md', 'docs/c.md']);
      await repo.recordMoves([{ from: 'docs/a.md' as RelPath, to: 'docs/c.md' as RelPath }]);
      writeFiles(dir, { 'docs/c.md': edit(page, [1, 'l1 staged']) });
      git(dir, ['add', 'docs/c.md']);
      writeFiles(dir, { 'docs/c.md': edit(page, [1, 'l1 staged'], [5, 'l5 typed']) });
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('fast-forward');
      expect(porcelain(dir)).toEqual(['MM docs/c.md']);
      expect(git(dir, ['show', ':docs/c.md'])).toBe(edit(page, [1, 'l1 staged'], [9, 'l9 colleague']).trimEnd());
      expect(read(dir, 'docs/c.md')).toBe(edit(page, [1, 'l1 staged'], [5, 'l5 typed'], [9, 'l9 colleague']));
    }
    // Renamed differently on each side: git's conflicts, nothing else staged.
    {
      const dir = setup({ 'docs/a.md': page }, (other) => git(other, ['mv', 'docs/a.md', 'docs/theirs.md']));
      const { repo } = await open(dir);
      git(dir, ['mv', 'docs/a.md', 'docs/mine.md']);
      git(dir, ['reset', '-q', '--', 'docs/a.md', 'docs/mine.md']);
      await repo.recordMoves([{ from: 'docs/a.md' as RelPath, to: 'docs/mine.md' as RelPath }]);
      expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('autostash-conflicts');
      expect(porcelain(dir)).toEqual(['AU docs/theirs.md', 'DD docs/a.md', 'UA docs/mine.md']);
    }
  });

  it('a page the colleague moved and changed where the user changed it too (an overlap): the other staged pages stay staged', async () => {
    // Regression: the staged edit of b.md, which the colleague moved too, came back unstaged.
    const [a, b] = [pageOf('a'), pageOf('b')];
    const dir = setup({ 'docs/a.md': a, 'docs/b.md': b }, (other) => {
      git(other, ['mv', 'docs/a.md', 'moved.md']);
      git(other, ['mv', 'docs/b.md', 'bmoved.md']);
      writeFiles(other, { 'moved.md': edit(a, [1, 'a1 colleague']), 'bmoved.md': edit(b, [9, 'b9 colleague']) });
    });
    const { repo } = await open(dir);
    writeFiles(dir, { 'docs/a.md': edit(a, [1, 'a1 staged']), 'docs/b.md': edit(b, [1, 'b1 staged']), 'o.md': 'one\nstaged\nthree\n' });
    git(dir, ['add', '-A']);
    writeFiles(dir, { 'docs/b.md': edit(b, [1, 'b1 staged'], [5, 'b5 typed']) });
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'moved.md' })] });
    expect(porcelain(dir)).toEqual(['M  o.md', 'MM bmoved.md', 'UU moved.md']);
    expect([git(dir, ['show', ':bmoved.md']), read(dir, 'bmoved.md')]).toEqual([
      edit(b, [1, 'b1 staged'], [9, 'b9 colleague']).trimEnd(),
      edit(b, [1, 'b1 staged'], [5, 'b5 typed'], [9, 'b9 colleague']),
    ]);
    expect(indexed(dir, 'docs')).toBe('');
  });

  it('writes the user’s version of an image the colleague moved and changed next to it at its new path (an overlap, FR-GIT-03)', async () => {
    // Regression: Sync failed with "img2.png does not exist at …": the user's version was looked up at the new path in
    // the set-aside changes, where the image still has its old path.
    const dir = setup({ 'docs/img.png': image(1), 'docs/a.md': page }, (other) => {
      git(other, ['mv', 'docs/img.png', 'img2.png']);
      move(other, 'docs/a.md', 'guide/a.md');
      writeFiles(other, { 'img2.png': image(2) });
    });
    const { repo } = await open(dir);
    writeFiles(dir, { 'docs/img.png': image(3), 'docs/a.md': edit(page, [1, 'l1 staged']) });
    git(dir, ['add', 'docs']);
    const r = await repo.pull({ strategy: 'rebase' });
    expect(r).toMatchObject({ outcome: 'autostash-conflicts', conflicts: [expect.objectContaining({ path: 'img2.png' })] });
    expect(r.copies).toEqual([{ path: 'img2.png', copy: 'img2 (mine).png' }]);
    expect([readFileSync(nodePath.join(dir, 'img2.png')), readFileSync(nodePath.join(dir, 'img2 (mine).png'))].map((b) => new Uint8Array(b))).toEqual([
      image(2),
      image(3),
    ]);
    expect(porcelain(dir).filter((l) => !l.startsWith('??'))).toEqual(['M  guide/a.md', 'UU img2.png']);
  });

  for (const strategy of ['rebase', 'merge'] as const)
    for (const how of ['continue', 'abort'] as const)
      it(`keeps a staged edit of a page the colleague moved staged once the ${strategy} it stopped at is ${how === 'continue' ? 'finished' : 'cancelled'}`, async () => {
        const dir = setup({ 'a.md': 'one\ntwo\nthree\n', 'docs/p.md': page }, (other) => {
          writeFiles(other, { 'a.md': 'one\ntheirs\nthree\n' });
          move(other, 'docs/p.md', 'guide/p.md');
        });
        writeFiles(dir, { 'a.md': 'one\nmine committed\nthree\n' });
        git(dir, ['commit', '-qam', 'local']);
        const { repo } = await open(dir);
        writeFiles(dir, { 'docs/p.md': edit(page, [1, 'l1 staged']) });
        git(dir, ['add', 'docs/p.md']);
        writeFiles(dir, { 'docs/p.md': edit(page, [1, 'l1 staged'], [5, 'l5 typed']) });
        expect(await repo.pull({ strategy })).toMatchObject({ outcome: 'conflicts' });
        if (how === 'continue') {
          await repo.resolveConflict('a.md' as RelPath, { take: 'theirs' });
          await repo.continueOperation();
        } else await repo.abortOperation();
        expect(await repo.operation()).toBeNull();
        const at = how === 'continue' ? 'guide/p.md' : 'docs/p.md';
        expect(porcelain(dir)).toEqual([`MM ${at}`]);
        expect([git(dir, ['show', `:${at}`]), read(dir, at)]).toEqual([edit(page, [1, 'l1 staged']).trimEnd(), edit(page, [1, 'l1 staged'], [5, 'l5 typed'])]);
        expect(git(dir, ['stash', 'list'])).toBe('');
      });

  it('keeps a staged edit of a page the colleague moved staged after a one-off merge or rebase over pull.ff=only (Q-18)', async () => {
    for (const strategy of ['merge', 'rebase'] as const) {
      const dir = setup({ 'docs/p.md': page }, (other) => move(other, 'docs/p.md', 'guide/p.md'), { local: true });
      // The user's own git config (through git's environment, as git reads it).
      const { repo } = await open(dir, { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'pull.ff', GIT_CONFIG_VALUE_0: 'only' } });
      await expect(repo.pull({ strategy })).rejects.toMatchObject({ code: 'NON_FAST_FORWARD' });
      writeFiles(dir, { 'docs/p.md': edit(page, [1, 'l1 staged']) });
      git(dir, ['add', 'docs/p.md']);
      expect(await repo.pull({ strategy, override: true })).toMatchObject({ strategy, outcome: strategy === 'merge' ? 'merged' : 'rebased' });
      expect(porcelain(dir)).toEqual(['M  guide/p.md']);
      expect(git(dir, ['show', ':guide/p.md'])).toBe(edit(page, [1, 'l1 staged']).trimEnd());
    }
  });

  /** A page moved in GitEdit into `docs/sub` (the move recorded in the index), with a staged edit, then typed on. */
  const moveIntoSub = async (repo: Awaited<ReturnType<typeof open>>['repo'], dir: string) => {
    move(dir, 'docs/a.md', 'docs/sub/a.md');
    git(dir, ['reset', '-q', '--', 'docs/a.md', 'docs/sub/a.md']);
    await repo.recordMoves([{ from: 'docs/a.md' as RelPath, to: 'docs/sub/a.md' as RelPath }]);
    writeFiles(dir, { 'docs/sub/a.md': edit(page, [1, 'l1 staged']) });
    git(dir, ['add', 'docs/sub/a.md']);
    writeFiles(dir, { 'docs/sub/a.md': edit(page, [1, 'l1 staged'], [5, 'l5 typed']) });
    expect(porcelain(dir)).toEqual(['RM docs/a.md -> docs/sub/a.md']);
  };
  /** Where git's apply put the moved page, and that nothing is staged in the folder the colleague renamed. */
  const expectInTutorials = (dir: string, directoryRenames: 'conflict' | 'true') => {
    expect([existsSync(nodePath.join(dir, 'docs/sub/a.md')), read(dir, 'docs/tutorials/a.md')]).toEqual([false, edit(page, [1, 'l1 staged'], [5, 'l5 typed'])]);
    expect(indexed(dir, 'docs/sub')).toBe('');
    // By default the move into the renamed folder is git's conflict there, left as git left it.
    if (directoryRenames === 'conflict') expect(porcelain(dir)).toEqual(['D  docs/a.md', 'UA docs/tutorials/a.md']);
    else {
      expect(porcelain(dir)).toEqual(['RM docs/a.md -> docs/tutorials/a.md']);
      expect(git(dir, ['show', ':docs/tutorials/a.md'])).toBe(edit(page, [1, 'l1 staged']).trimEnd());
    }
  };

  for (const [directoryRenames, strategy] of [
    ['conflict', 'rebase'],
    ['true', 'rebase'],
    ['true', 'merge'],
  ] as const)
    it(`keeps a page moved in GitEdit into a folder the colleague renamed staged where git put it (merge.directoryRenames=${directoryRenames}, ${strategy})`, async () => {
      // Regression: the move was staged again into the old folder, where the page no longer was, so "Commit 1 file"
      // recreated the folder the colleague renamed with a copy of the page, and the page itself stayed untracked.
      const dir = setup(
        { 'docs/a.md': page, 'docs/sub/b.md': pageOf('b'), 'docs/sub/c.md': pageOf('c') },
        (other) => git(other, ['mv', 'docs/sub', 'docs/tutorials']),
        { local: strategy === 'merge' },
      );
      git(dir, ['config', 'merge.directoryRenames', directoryRenames]);
      const { repo } = await open(dir);
      await moveIntoSub(repo, dir);
      const outcome = directoryRenames === 'conflict' ? 'autostash-conflicts' : strategy === 'merge' ? 'merged' : 'fast-forward';
      expect((await repo.pull({ strategy })).outcome).toBe(outcome);
      expectInTutorials(dir, directoryRenames);
    });

  for (const strategy of ['rebase', 'merge'] as const)
    it(`keeps a page moved in GitEdit into a folder the colleague renamed staged where git put it once the ${strategy} it stopped at is finished`, async () => {
      const dir = setup({ 'o.md': 'one\ntheirs\nthree\n', 'docs/a.md': page, 'docs/sub/b.md': pageOf('b'), 'docs/sub/c.md': pageOf('c') }, (other) => {
        writeFiles(other, { 'o.md': 'one\ncolleague\nthree\n' });
        git(other, ['mv', 'docs/sub', 'docs/tutorials']);
      });
      git(dir, ['config', 'merge.directoryRenames', 'true']);
      writeFiles(dir, { 'o.md': 'one\nmine committed\nthree\n' });
      git(dir, ['commit', '-qam', 'local']);
      const { repo } = await open(dir);
      await moveIntoSub(repo, dir);
      expect(await repo.pull({ strategy })).toMatchObject({ outcome: 'conflicts' });
      await repo.resolveConflict('o.md' as RelPath, { take: 'theirs' });
      await repo.continueOperation();
      expect(await repo.operation()).toBeNull();
      expectInTutorials(dir, 'true');
    });

  it('stages the edit of a page the colleague moved and changed where git put it, when two moved pages look alike', async () => {
    // Regression: the moves over the whole pull pair y.md -> z.md (97 %) and x.md -> w.md (52 %), but git's apply looks
    // only at the pages the user changed and put the edit of x.md in z.md; the edit was staged into w.md, a page the user
    // never changed, so "Commit 1 file" committed it into the wrong page.
    const T = Array.from({ length: 20 }, (_, i) => `Template line ${i + 1} with the same words in every page`);
    const lines = (...l: string[]) => l.join('\n') + '\n';
    const X = lines(...T, 'x-specific line one of this page', 'x-specific line two of this page');
    const Y = lines(...T, 'y-specific line one of this page', 'y-specific line two of this page');
    const Z = lines(...T, 'y-specific line one of this page', 'y-specific line two of this page', 'one more line at the end of z');
    const W = lines(
      ...T.slice(0, 10),
      ...T.slice(10).map((_, i) => `Rewritten line ${i + 11} of the w page, all new`),
      'x-specific line one of this page',
      'x-specific line two of this page',
    );
    const dir = setup({ 'docs/x.md': X, 'docs/y.md': Y }, (other) => {
      git(other, ['rm', '-q', 'docs/x.md', 'docs/y.md']);
      writeFiles(other, { 'guide/z.md': Z, 'guide/w.md': W });
    });
    const { repo } = await open(dir);
    const staged = (t: string) => t.replace('Template line 2 with', 'Template line 2 STAGED with');
    writeFiles(dir, { 'docs/x.md': staged(X) });
    git(dir, ['add', 'docs/x.md']);
    expect((await repo.pull({ strategy: 'rebase' })).outcome).toBe('fast-forward');
    expect(git(dir, ['diff-tree', '-r', '-M', '--name-status', 'HEAD~1', 'HEAD']).split('\n')).toEqual([
      'R052\tdocs/x.md\tguide/w.md',
      'R097\tdocs/y.md\tguide/z.md',
    ]);
    expect([read(dir, 'guide/z.md'), read(dir, 'guide/w.md')]).toEqual([staged(Z), W]);
    expect(porcelain(dir)).toEqual(['M  guide/z.md']);
    expect([git(dir, ['show', ':guide/z.md']), git(dir, ['show', ':guide/w.md'])]).toEqual([staged(Z).trimEnd(), W.trimEnd()]);
  });
});

describe('staging ignored files', () => {
  it('stages the other paths and reports the ignored one with a typed error', async () => {
    const dir = initRepo({ '.gitignore': '*.local.md\n', 'a.md': 'a\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'b\n', 'x.local.md': 'ignored\n' });
    const e = await repo.stage(['a.md', 'x.local.md']).catch((err: unknown) => err);
    expect(e).toMatchObject({ code: 'INVALID_PATH', details: expect.objectContaining({ ignored: ['x.local.md'] }) });
  });
});

describe('environment of the host process', () => {
  it('ignores GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE inherited from the host (never writes another repository)', async () => {
    const a = initRepo({ 'a.md': 'a\n' });
    const b = initRepo({ 'b.md': 'b\n' });
    const bHead = git(b, ['rev-parse', 'HEAD']);
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    try {
      process.env.GIT_DIR = nodePath.join(b, '.git');
      process.env.GIT_WORK_TREE = b;
      process.env.GIT_INDEX_FILE = nodePath.join(b, '.git', 'index');
      const { engine } = makeEngine();
      const loc = await engine.discover(a);
      expect(loc && nodePath.resolve(loc.root)).toBe(nodePath.resolve(a));
      const repo = await engine.open(loc!);
      repos.push(repo);
      writeFiles(a, { 'a.md': 'changed\n' });
      await repo.stage(['a.md']);
      const c = await repo.commit({ message: 'in a' });
      expect((await repo.status()).length).toBe(0);
      expect((await repo.snapshot()).head.oid).toBe(c.oid);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(git(b, ['rev-parse', 'HEAD'])).toBe(bHead);
    expect(git(a, ['log', '-1', '--format=%s'])).toBe('in a');
    expect(git(b, ['status', '--porcelain'])).toBe('');
  });
});

describe('stash apply never half-applies', () => {
  it('refuses before touching anything when an untracked file of the stash already exists', async () => {
    const dir = initRepo({ 'a.md': 'a\nb\nc\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a\nB\nc\n', 'u.md': 'stashed untracked\n' });
    const s = await repo.stashPush('with untracked', { includeUntracked: true });
    expect(read(dir, 'a.md')).toBe('a\nb\nc\n');
    writeFiles(dir, { 'u.md': 'recreated by the user\n' });
    await expect(repo.stashPop(s!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: expect.objectContaining({ paths: ['u.md'] }) });
    expect(read(dir, 'a.md')).toBe('a\nb\nc\n');
    expect(read(dir, 'u.md')).toBe('recreated by the user\n');
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
    rmSync(nodePath.join(dir, 'u.md'));
    await repo.stashPop(s!.oid);
    expect(read(dir, 'a.md')).toBe('a\nB\nc\n');
    expect(read(dir, 'u.md')).toBe('stashed untracked\n');
  });

  it('refuses before touching anything when a file the stash changes has uncommitted edits again (FR-GIT-04)', async () => {
    // Regression: git merged nothing ("Your local changes … would be overwritten by merge"), but with the staging put
    // back (`--index`) it had already reset the index (a staged page came back unstaged) and restored the stash's new
    // files: half applied, and putting the changes back again then failed on those new files.
    const dir = initRepo({ 'a.md': 'a\nb\nc\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'a\nB\nc\n', 'u.md': 'stashed untracked\n' });
    git(dir, ['add', 'a.md']);
    const s = await repo.stashPush('staged edit and a new file', { includeUntracked: true });
    writeFiles(dir, { 'a.md': 'a\nb\nmine now\n', 'b.md': 'b staged\n' });
    git(dir, ['add', 'b.md']);
    const before = git(dir, ['status', '--porcelain=v1', '--untracked-files=all']);
    const e = (await repo.stashApply(s!.oid).catch((x: unknown) => x)) as GitEditError;
    expect([e.code, e.details?.['paths'], e.message]).toEqual([
      'DIRTY_WORKTREE',
      ['a.md'],
      'a.md has changes that are not committed, which putting the set-aside changes back would overwrite. Commit or discard them first; the set-aside changes are kept.',
    ]);
    expect([git(dir, ['status', '--porcelain=v1', '--untracked-files=all']), read(dir, 'a.md'), existsSync(nodePath.join(dir, 'u.md'))]).toEqual([
      before,
      'a\nb\nmine now\n',
      false,
    ]);
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
    // A new file in the way of one the stash adds (staged as new when it was set aside) counts too.
    git(dir, ['checkout', '-q', '--', 'a.md']);
    writeFiles(dir, { 'n.md': 'mine\n' });
    git(dir, ['add', 'n.md']);
    const s2 = await repo.stashPush('a new page');
    writeFiles(dir, { 'n.md': 'made again\n' });
    await expect(repo.stashApply(s2!.oid)).rejects.toMatchObject({ code: 'DIRTY_WORKTREE', details: expect.objectContaining({ paths: ['n.md'] }) });
    expect(read(dir, 'n.md')).toBe('made again\n');
    // Staged edits of a file the stash changes are no obstacle: they are merged (or conflict, an overlap).
    rmSync(nodePath.join(dir, 'n.md'));
    await repo.stashPop(s2!.oid);
    expect(git(dir, ['status', '--porcelain=v1'])).toBe('M  b.md\nA  n.md');
    git(dir, ['commit', '-qm', 'b and n']);
    await repo.stashPop(s!.oid);
    expect([read(dir, 'a.md'), read(dir, 'u.md'), git(dir, ['status', '--porcelain=v1'])]).toEqual(['a\nB\nc\n', 'stashed untracked\n', 'M  a.md\n?? u.md']);
  });

  it('puts the changes back without their staging when a file they change is staged again, never half (FR-GIT-04)', async () => {
    // Regression: with the staging put back (`--index`) git reset the index to HEAD before its merge, which then refused
    // the staged file ("would be overwritten"): the staged edit came back unstaged, the stash's new page was restored and
    // its other changes were not, and putting them back again failed on that page.
    const lines = (o: Record<number, string> = {}) => Array.from({ length: 12 }, (_, i) => o[i + 1] ?? String(i + 1)).join('\n') + '\n';
    const dir = initRepo({ 'a.md': lines(), 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': lines({ 2: 'set aside' }), 'u.md': 'new page\n' });
    git(dir, ['add', 'a.md']);
    const s = await repo.stashPush('staged edit and a new page', { includeUntracked: true });
    writeFiles(dir, { 'a.md': lines({ 11: 'staged since' }) });
    git(dir, ['add', 'a.md']);
    await repo.stashApply(s!.oid);
    expect([read(dir, 'a.md'), read(dir, 'u.md')]).toEqual([lines({ 2: 'set aside', 11: 'staged since' }), 'new page\n']);
    // The staging made since stays as it was; the set-aside edit is back unstaged.
    expect([git(dir, ['status', '--porcelain=v1', '--untracked-files=all']), git(dir, ['show', ':a.md'])]).toEqual([
      'MM a.md\n?? u.md',
      lines({ 11: 'staged since' }).trimEnd(),
    ]);
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
  });

  it('refuses while files still have conflicts, naming them (FR-GIT-03, FR-GIT-04)', async () => {
    // Regression: git said only "cannot apply a stash in the middle of a merge" (GIT_FAILED), with no merge in progress.
    const dir = initRepo({ 'a.md': 'base\n', 'b.md': 'b\n' });
    const { repo } = await open(dir);
    writeFiles(dir, { 'a.md': 'stashed\n' });
    const first = await repo.stashPush('overlaps');
    writeFiles(dir, { 'b.md': 'second\n' });
    const second = await repo.stashPush('another');
    writeFiles(dir, { 'a.md': 'committed\n' });
    git(dir, ['commit', '-qam', 'committed']);
    await expect(repo.stashApply(first!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    const e = (await repo.stashApply(second!.oid).catch((x: unknown) => x)) as GitEditError;
    expect([e.code, e.details?.['reason'], e.details?.['paths'], e.message]).toEqual([
      'MERGE_CONFLICT',
      'overlap',
      ['a.md'],
      'a.md still has conflicts. Sort them out and mark them resolved first; the set-aside changes are kept.',
    ]);
    expect([read(dir, 'b.md'), (await repo.stashes()).map((x) => x.oid)]).toEqual(['b\n', [second!.oid, first!.oid]]);
  });

  it('writes the set-aside version of a file both sides changed that git cannot combine next to it (FR-GIT-03, FR-GIT-04)', async () => {
    // As after a pull's overlap: an image keeps the version there now, and the user's is only in the stash entry, which
    // the app drops once the overlap is sorted out.
    const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, n, 0, 1, 2, 3]);
    const dir = initRepo({ 'a.md': 'base\n' });
    writeFiles(dir, { 'img/logo.png': png(1) });
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-qm', 'logo']);
    const { repo } = await open(dir);
    writeFiles(dir, { 'img/logo.png': png(2) });
    const s = await repo.stashPush('my logo');
    writeFiles(dir, { 'img/logo.png': png(3) });
    git(dir, ['commit', '-qam', 'their logo']);
    const e = (await repo.stashApply(s!.oid).catch((x: unknown) => x)) as GitEditError;
    expect([e.code, e.details?.['copies']]).toEqual(['MERGE_CONFLICT', [{ path: 'img/logo.png', copy: 'img/logo (mine).png' }]]);
    expect([...readFileSync(nodePath.join(dir, 'img/logo.png'))]).toEqual([...png(3)]);
    expect([...readFileSync(nodePath.join(dir, 'img/logo (mine).png'))]).toEqual([...png(2)]);
    expect((await repo.stashes()).map((x) => x.oid)).toEqual([s!.oid]);
  });
});

describe('checkout --stash when the switch fails', () => {
  it('puts the changes back, or says where they are when that fails too', async () => {
    const dir = initRepo({ 'a.md': 'a\n' });
    git(dir, ['branch', 'other']);
    const wt = nodePath.join(tempDir(), 'wt');
    git(dir, ['worktree', 'add', '-q', wt, 'other']); // "other" is in use there: git switch refuses
    let failApply = false;
    const inner = createTestRunner();
    const runner: ProcessRunner = {
      ...inner,
      run: (c, a, o) =>
        failApply && a.includes('stash') && a.includes('apply')
          ? Promise.resolve({ exitCode: 1, signal: null, stdout: new Uint8Array(), stderr: 'error: simulated failure\n', durationMs: 1 })
          : inner.run(c, a, o),
    };
    const { repo } = await open(dir, { runner });
    writeFiles(dir, { 'a.md': 'local\n' });
    await expect(repo.checkout('other', { localChanges: 'stash' })).rejects.toBeTruthy();
    expect(read(dir, 'a.md')).toBe('local\n');
    expect(await repo.stashes()).toEqual([]);
    failApply = true;
    const e = (await repo.checkout('other', { localChanges: 'stash' }).catch((x: unknown) => x)) as { message: string; details: { stash?: { oid: string } } };
    expect(e.details.stash?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(e.message).toContain('set aside');
    expect((await repo.stashes()).map((s) => s.oid)).toEqual([e.details.stash!.oid]);
  });
});

describe('pure parsing edge cases found in review', () => {
  it('classifies only held locks as LOCKED; unstorable ref names and ssh signing failures get their own codes', async () => {
    const { classifyGitFailure, isLockHeld } = await import('../src/index');
    const held = "fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running";
    const invalid = 'fatal: cannot lock ref \'refs/heads/docs/"q"\': Unable to create \'C:/r/.git/refs/heads/docs/"q".lock\': Invalid argument';
    const clash = "fatal: cannot lock ref 'refs/heads/a/b': 'refs/heads/a' exists; cannot create 'refs/heads/a/b'";
    expect([isLockHeld(held), isLockHeld(invalid), isLockHeld(clash)]).toEqual([true, false, false]);
    expect(classifyGitFailure(held, 128, ['add'])).toBe('LOCKED');
    expect(classifyGitFailure(invalid, 128, ['branch'])).toBe('INVALID_REF');
    expect(classifyGitFailure(clash, 128, ['branch'])).toBe('INVALID_REF');
    // Without the lock file there is no way to tell a held index.lock from a full disk (see the FR-GIT-12 stash test).
    expect([isLockHeld('error: could not write index'), classifyGitFailure('error: could not write index', 1, ['stash'])]).toEqual([false, 'GIT_FAILED']);
    expect([isLockHeld('fatal: Unable to write index.'), classifyGitFailure('fatal: Unable to write index.', 128, ['merge'])]).toEqual([false, 'GIT_FAILED']);
    expect(classifyGitFailure('fatal: either user.signingkey or gpg.ssh.defaultKeyCommand needs to be configured', 128, ['commit'])).toBe('SIGNING_FAILED');
  });

  it('splits log output into records at any chunk boundary, ignoring \x1e inside messages', async () => {
    const { LogRecordSplitter, parseLogRecord } = await import('../src/index');
    const oid = (c: string) => c.repeat(40);
    const rec = (o: string, body: string) => `\x1e${o}\0\0A\0a@x\0${'2026-01-01T00:00:00+00:00'}\0C\0c@x\0${'2026-01-01T00:00:00+00:00'}\0subj\0${body}\0`;
    const text = rec(oid('a'), `x\x1e${oid('f')}\nmore`) + '\nM\0a.md\0' + rec(oid('b'), `\x1e${oid('e')}`) + rec(oid('c'), '');
    for (const size of [1, 2, 7, 41, 1000]) {
      const s = new LogRecordSplitter();
      const out: string[] = [];
      for (let i = 0; i < text.length; i += size) out.push(...s.push(text.slice(i, i + size)));
      out.push(...s.end());
      const commits = out.map((r) => parseLogRecord(r)!);
      expect(commits.map((c) => c.oid)).toEqual([oid('a'), oid('b'), oid('c')]);
      expect(commits[0]!.body).toBe(`x\x1e${oid('f')}\nmore`);
      expect(commits[0]!.changes).toEqual([{ status: 'M', path: 'a.md' }]);
    }
  });

  it('merges the two diff-files records of an unmerged path', async () => {
    const { parseRawDiff } = await import('../src/index');
    const z = '0'.repeat(40);
    const s2 = '1'.repeat(40);
    const out = `:000000 100644 ${z} ${z} U\0a.md\0:100644 100644 ${s2} ${z} M\0a.md\0:100644 100644 ${s2} ${z} M\0b.md\0`;
    expect(parseRawDiff(out)).toEqual([
      { status: 'U', path: 'a.md', oldOid: s2, oldMode: '100644', newMode: '100644' },
      { status: 'M', path: 'b.md', oldOid: s2, oldMode: '100644', newMode: '100644' },
    ]);
  });
});
