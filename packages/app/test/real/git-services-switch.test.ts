// @vitest-environment node
/// <reference types="node" />
/**
 * The real git and compare services against the design fixture (`tools/fixture-repo --state changes`) through the
 * desktop host core and real git: status bar state, the Changes board groups and diffs, stage / unstage / discard,
 * commit with the fixture's pre-commit hook, push / fetch / pull against the bare remote, branches, page history
 * with the rename, the commit picker data and Compare (board scenario `2e9c0aa..docs/deploy-guide`).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import type { AppGitHostApi } from '../../src/services/real/gitHost';
import { describeError, keptStashOf } from '../../src/services/errors';
import { switchErrorToast } from '../../src/dialogs/branch/flow';
import { putBackErrorToast, putBackToast } from '../../src/dialogs/branch/putBack';
import { commitLabel, commitScope } from '../../src/screens/changes/model';
import type { PageDiffView } from '../../src/services/types';
import { createGitHarness, git, until, type GitHarness } from './gitHarness';
import { T, useSharedHarness } from './gitServices';

useSharedHarness();

describe('switching back and forth with "Stash them here" (FR-GIT-04, D-36)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, path, new TextEncoder().encode(text));

  it(
    "brings back the changes set aside on a branch when it is opened again with Stash, and keeps the other branch's",
    async () => {
      const A = 'docs/deploy-guide';
      const B = 'docs/adr-template';
      const pageA = 'docs/getting-started.md';
      const pageB = 'docs/glossary.md';
      await write(pageA, `${readFileSync(join(r.repo, pageA), 'utf8')}\nWork on A.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await r.services.git.checkout({ name: B, localChanges: 'stash' }).result).toMatchObject({ branch: B, stashed: true });
      await until(() => expect(r.services.git.state.get()?.branch).toBe(B));
      await write(pageB, `${readFileSync(join(r.repo, pageB), 'utf8')}\nWork on B.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      const notes: string[] = [];
      r.services.notifications.subscribe((n) => void notes.push(n.message));
      expect(await r.services.git.checkout({ name: A, localChanges: 'stash' }).result).toMatchObject({ branch: A, stashed: true });
      expect(readFileSync(join(r.repo, pageA), 'utf8')).toContain('Work on A.');
      expect(readFileSync(join(r.repo, pageB), 'utf8')).not.toContain('Work on B.');
      expect(notes).toContain(`Your changes on ${A} are back.`);
      const stashes = git(r.repo, ['stash', 'list', '--format=%gs']);
      expect(stashes).not.toMatch(/set aside on docs\/deploy-guide/);
      expect(stashes).toMatch(/set aside on docs\/adr-template before switching to docs\/deploy-guide/);
    },
    T,
  );
});

describe('a linked repository (git submodule) under the docs root (FR-GIT-01, NFR-05)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  /** The added and removed lines of a source diff, as `add <text>` / `del <text>`. */
  const lines = (d: PageDiffView) =>
    d.source.flatMap((row) => (row.kind === 'add' || row.kind === 'del' ? [`${row.kind} ${row.runs.map((x) => x.text).join('')}`] : []));

  it(
    'shows it as a linked repository, diffs its commit, and Discard says it leaves it alone instead of succeeding',
    async () => {
      const sub = join(r.dir, 'shared-snippets');
      mkdirSync(sub, { recursive: true });
      git(r.dir, ['init', '-q', '-b', 'main', sub]);
      writeFileSync(join(sub, 'intro.md'), '# Intro\n\nShared.\n');
      git(sub, ['add', '-A']);
      git(sub, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'init']);
      git(r.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'docs/shared']);
      git(r.repo, ['commit', '-q', '--no-verify', '-m', 'docs: add shared snippets']);
      const linked = join(r.repo, 'docs/shared');
      const before = git(linked, ['rev-parse', 'HEAD']).trim();
      // Work inside it: a new commit there (the link moves) and an edit not committed.
      writeFileSync(join(linked, 'intro.md'), '# Intro\n\nShared, edited.\n');
      git(linked, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-am', 'edit']);
      const after = git(linked, ['rev-parse', 'HEAD']).trim();
      writeFileSync(join(linked, 'intro.md'), '# Intro\n\nShared, edited twice.\n');
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await r.services.git.refresh();
      const c = await until(() => {
        const v = r.services.git.changes.get();
        if (!v || v.summary.changeCount < 2) throw new Error('no changes yet');
        return v;
      });
      const row = c.groups.unstaged.find((e) => e.path === 'docs/shared');
      expect(row).toMatchObject({ title: 'shared', linkedRepository: { newCommits: true, localEdits: true } });
      expect(row).not.toHaveProperty('added');

      // The diff is the link's commit, old to new, and says there are edits inside.
      const d = await r.services.git.fileDiff({ group: 'unstaged', path: 'docs/shared' });
      expect(lines(d)).toEqual(expect.arrayContaining([`del Commit ${before}`, `add Commit ${after}`, expect.stringMatching(/^add .*edits/)]));

      // Discard changes nothing inside it, and says so; the page beside it is discarded.
      const err = await r.services.git.discard(['docs/shared', page]).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'UNSUPPORTED', details: expect.objectContaining({ reason: 'linked-repository', paths: ['docs/shared'] }) });
      expect(describeError(err).title).toBe('Discard leaves linked repositories alone');
      expect(git(linked, ['rev-parse', 'HEAD']).trim()).toBe(after);
      expect(readFileSync(join(linked, 'intro.md'), 'utf8')).toContain('edited twice');
      expect(git(r.repo, ['status', '--porcelain']).trim()).toBe('M docs/shared');

      // Staged, it is the link's move only, and diffs as one.
      await r.services.git.stage(['docs/shared']);
      const staged = await until(() => {
        const e = r.services.git.changes.get()?.groups.staged.find((x) => x.path === 'docs/shared');
        if (!e) throw new Error('not staged yet');
        return e;
      });
      expect(staged.linkedRepository).toEqual({ newCommits: true, localEdits: false });
      expect(lines(await r.services.git.fileDiff({ group: 'staged', path: 'docs/shared' }))).toEqual([`del Commit ${before}`, `add Commit ${after}`]);
      await expect(r.services.git.discard(['docs/shared'], { includeStaged: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      expect(git(r.repo, ['diff', '--cached', '--name-only']).trim()).toBe('docs/shared');
    },
    T,
  );
});

describe('a linked repository (git submodule) with only edits inside it (FR-GIT-01, FR-GIT-02)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const scope = () => {
    const s = commitScope(r.services.git.changes.get(), r.services.git.state.get()?.operation ?? null);
    return { ...s, label: commitLabel(s.staged, s.unstaged) };
  };

  it(
    'keeps its row, but Commit all, Stage all and the suggested message leave it out: its edits are its own repository’s',
    async () => {
      const sub = join(r.dir, 'shared-snippets');
      mkdirSync(sub, { recursive: true });
      git(r.dir, ['init', '-q', '-b', 'main', sub]);
      writeFileSync(join(sub, 'intro.md'), '# Intro\n\nShared.\n');
      git(sub, ['add', '-A']);
      git(sub, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'init']);
      git(r.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'docs/shared']);
      git(r.repo, ['commit', '-q', '--no-verify', '-m', 'docs: add shared snippets']);
      writeFileSync(join(r.repo, 'docs/shared/intro.md'), '# Intro\n\nShared, edited.\n');
      await r.services.git.refresh();
      await until(() =>
        expect(r.services.git.changes.get()?.groups.unstaged.map((e) => [e.path, e.linkedRepository])).toEqual([
          ['docs/shared', { newCommits: false, localEdits: true }],
        ]),
      );
      // Nothing of this repository to commit: no "Commit all 1 file" that fails with nothing to commit.
      expect(scope()).toEqual({ staged: 0, unstaged: 0, all: false, label: 'Commit' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('');
      await r.services.git.stageAll();
      expect(git(r.repo, ['diff', '--cached', '--name-only']).trim()).toBe('');

      // With a page edited too, Commit all commits the page, and the linked repository's row stays.
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged).toHaveLength(2));
      expect(scope()).toEqual({ staged: 0, unstaged: 1, all: true, label: 'Commit all 1 file' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('docs: update Glossary');
      const out = await r.services.git.commit({ message: 'docs: glossary', signoff: false, all: scope().all }).result;
      expect(out.files).toBe(1);
      expect(git(r.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(page);
      expect(git(r.repo, ['status', '--porcelain']).trim()).toBe('M docs/shared');
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged.map((e) => e.path)).toEqual(['docs/shared']));
    },
    T,
  );

  it(
    'its folder deleted: Commit all and Stage all take the deletion',
    async () => {
      // Regression: a deleted submodule folder has no new commits (porcelain v2 `S...`), so Commit all and Stage all
      // left the deletion out, and with other pages edited committed them without it, saying nothing.
      rmSync(join(r.repo, 'docs/shared'), { recursive: true, force: true, maxRetries: 10 });
      await r.services.git.refresh();
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged.map((e) => [e.path, e.status])).toEqual([['docs/shared', 'D']]));
      expect(scope()).toEqual({ staged: 0, unstaged: 1, all: true, label: 'Commit all 1 file' });
      await r.services.git.stageAll();
      expect(git(r.repo, ['diff', '--cached', '--name-status']).trim()).toBe('D\tdocs/shared');
    },
    T,
  );
});

describe('a folder under the docs root that is a git repository of its own, not a submodule (FR-GIT-01, FR-GIT-02)', () => {
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const NESTED = 'docs/vendor-docs';
  const scope = () => {
    const s = commitScope(r.services.git.changes.get(), r.services.git.state.get()?.operation ?? null);
    return { ...s, label: commitLabel(s.staged, s.unstaged) };
  };

  it(
    'is a "separate repository" row that Commit all, Stage all, Discard and the suggested message leave alone',
    async () => {
      const nested = join(r.repo, NESTED);
      mkdirSync(nested, { recursive: true });
      git(r.repo, ['init', '-q', '-b', 'main', nested]);
      writeFileSync(join(nested, 'intro.md'), '# Vendor intro\n\nText.\n');
      git(nested, ['add', '-A']);
      git(nested, ['-c', 'user.name=Sub', '-c', 'user.email=s@example.com', 'commit', '-q', '-m', 'vendor']);
      await r.services.git.refresh();
      // git lists it as `? docs/vendor-docs/`: no path of the repository ends in a slash.
      await until(() =>
        expect(r.services.git.changes.get()?.groups.unstaged).toEqual([
          expect.objectContaining({ path: NESTED, title: 'vendor-docs', linkedRepository: { newCommits: false, localEdits: false, nested: true } }),
        ]),
      );
      expect(scope()).toEqual({ staged: 0, unstaged: 0, all: false, label: 'Commit' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('');
      const d = await r.services.git.fileDiff({ group: 'unstaged', path: NESTED });
      expect(d.source.flatMap((row) => (row.kind === 'add' ? [row.runs.map((x) => x.text).join('')] : []))).toEqual([
        'A separate git repository, not part of this one',
      ]);
      await r.services.git.stageAll();
      await r.services.git.stage([NESTED]);
      expect(git(r.repo, ['diff', '--cached', '--name-only']).trim()).toBe('');
      await expect(r.services.git.discard([NESTED])).rejects.toMatchObject({ code: 'UNSUPPORTED', details: expect.objectContaining({ paths: [NESTED] }) });
      expect(existsSync(join(nested, '.git'))).toBe(true);
      expect(r.trashed).toEqual([]);

      // With a page edited too, Commit all commits the page only.
      const page = 'docs/glossary.md';
      await r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, page, new TextEncoder().encode(`${readFileSync(join(r.repo, page), 'utf8')}\nMore.\n`));
      await until(() => expect(r.services.git.changes.get()?.groups.unstaged).toHaveLength(2));
      expect(scope()).toEqual({ staged: 0, unstaged: 1, all: true, label: 'Commit all 1 file' });
      expect((await r.services.git.commitContext()).suggestedMessage).toBe('docs: update Glossary');
      expect((await r.services.git.commit({ message: 'docs: glossary', signoff: false, all: scope().all }).result).files).toBe(1);
      expect(git(r.repo, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe(page);
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`?? ${NESTED}/\n`);
    },
    T,
  );
});

describe('Put my changes back: a switch set them aside, failed and could not put them back (FR-GIT-04)', () => {
  const PAGE = 'docs/getting-started.md';
  const GLOSSARY = 'docs/glossary.md';
  const NEW = 'docs/new-notes.md';
  const SENTENCE = 'This page gets you from a fresh laptop to your first merged change.';
  let r: GitHarness;
  /** While set, the next switch that sets the changes aside fails after that, as when git refuses it and they cannot go back. */
  let failNextSwitch = false;
  beforeAll(async () => {
    r = await createGitHarness('clean', {
      hostCalls: (host) => {
        const real = host as AppGitHostApi;
        const calls: Partial<AppGitHostApi> = {
          async gitCheckout(repoId, taskId, target, o) {
            if (!failNextSwitch || o.localChanges !== 'stash') return real.gitCheckout(repoId, taskId, target, o);
            failNextSwitch = false;
            const entry = await real.gitStashPush(repoId, `Changes set aside on docs/deploy-guide before switching to ${target}`, { includeUntracked: true });
            if (!entry) throw new Error('nothing was set aside');
            throw new GitEditError('LOCKED', `Another app holds a git lock. Your local changes were set aside as "${entry.message}" and are kept there.`, {
              retryable: true,
              details: { stash: { oid: entry.oid, message: entry.message } },
            });
          },
        };
        return calls;
      },
    });
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const write = (path: string, text: string) => r.ctx.host.remote.fsWriteFile(r.ctx.requireRepo().repoId, path, new TextEncoder().encode(text));
  const stashes = () => git(r.repo, ['stash', 'list', '--format=%H']).split('\n').filter(Boolean);
  /** A switch to main with "Stash them here" that fails with the changes kept in a stash entry; returns the error. */
  const failedSwitch = async () => {
    failNextSwitch = true;
    const err = await r.services.git.checkout({ name: 'main', localChanges: 'stash' }).result.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LOCKED', details: { stash: { oid: expect.stringMatching(/^[0-9a-f]{40}$/) } } });
    expect(git(r.repo, ['status', '--porcelain'])).toBe('');
    return err;
  };

  it(
    'is offered with the error, puts the changes back as they were, staged and not, and drops the entry',
    async () => {
      // Regression: the error named the stash entry, but nothing offered to put the changes back.
      await write(PAGE, readFileSync(join(r.repo, PAGE), 'utf8').replace(SENTENCE, 'This page takes you from a new laptop to your first merged change.'));
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      await r.services.git.stage([PAGE]);
      await write(GLOSSARY, `${readFileSync(join(r.repo, GLOSSARY), 'utf8')}\nMore.\n`);
      await write(NEW, '# Notes\n');
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(3));
      const err = await failedSwitch();
      const stash = keptStashOf(err)!;
      expect(stashes()).toContain(stash.oid);
      expect(describeError(err).actions[0]).toEqual({ id: 'restore-stash', label: 'Put my changes back' });
      const toast = switchErrorToast(r.services, err, 'main');
      expect([toast.action?.label, toast.secondaryAction?.label]).toEqual(['Put my changes back', 'Retry']);

      const outcome = await r.services.git.putBackSetAside(stash).result;
      expect(outcome).toEqual({ overlaps: [] });
      expect(putBackToast(outcome)).toEqual({ title: 'Your changes are back', tone: 'success' });
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`M  ${PAGE}\n M ${GLOSSARY}\n?? ${NEW}\n`);
      expect(stashes()).not.toContain(stash.oid);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(3));
      // Pressed again (a second toast): the entry is gone, and nothing is offered to try again.
      const again = await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e);
      expect(again).toMatchObject({ code: 'NOT_FOUND' });
      expect(putBackErrorToast(r.services, again, stash)).toMatchObject({
        title: 'Your changes could not be put back',
        description: 'These set-aside changes are no longer in the stash list: they were put back or removed in another tool.',
      });
      expect(putBackErrorToast(r.services, again, stash).action).toBeUndefined();
    },
    T,
  );

  it(
    'refuses, touching nothing, while a file it changes has edits again or a merge is in progress',
    async () => {
      const err = await failedSwitch();
      const stash = keptStashOf(err)!;
      // The user edits a page the entry changes again: putting them back would overwrite that edit.
      await write(GLOSSARY, `${readFileSync(join(r.repo, GLOSSARY), 'utf8')}\nAnother edit.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      const dirty = await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e);
      expect(dirty).toMatchObject({ code: 'DIRTY_WORKTREE', details: { paths: [GLOSSARY] } });
      expect(describeError(dirty).message).toBe(
        `${GLOSSARY} has changes that are not committed, which putting the set-aside changes back would overwrite. Commit or discard them first; the set-aside changes are kept.`,
      );
      const toast = putBackErrorToast(r.services, dirty, stash);
      expect([toast.action?.label, toast.secondaryAction?.label]).toEqual(['Review changes', 'Try again']);
      expect(git(r.repo, ['status', '--porcelain'])).toBe(` M ${GLOSSARY}\n`);
      expect(stashes()).toContain(stash.oid);
      await r.services.git.discard([GLOSSARY]);
      // A merge in progress (another tool's): not into the middle of it.
      writeFileSync(join(r.repo, '.git', 'MERGE_HEAD'), `${git(r.repo, ['rev-parse', 'HEAD']).trim()}\n`);
      try {
        const busy = await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e);
        expect(busy).toMatchObject({ code: 'OPERATION_IN_PROGRESS' });
        expect(putBackErrorToast(r.services, busy, stash)).toMatchObject({
          description: 'A merge is in progress. Finish or cancel it before you put your changes back.',
          action: { label: 'Open merge' },
          secondaryAction: { label: 'Try again' },
        });
      } finally {
        rmSync(join(r.repo, '.git', 'MERGE_HEAD'));
      }
      expect(stashes()).toContain(stash.oid);
      // Dealt with: Try again puts them back.
      expect(await r.services.git.putBackSetAside(stash).result).toEqual({ overlaps: [] });
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`M  ${PAGE}\n M ${GLOSSARY}\n?? ${NEW}\n`);
      expect(stashes()).not.toContain(stash.oid);
    },
    T,
  );

  it(
    'over what changed since: the page has both versions, and the entry stays until it is marked resolved',
    async () => {
      const err = await failedSwitch();
      const stash = keptStashOf(err)!;
      // Meanwhile another tool commits a change of the same sentence.
      writeFileSync(join(r.repo, PAGE), readFileSync(join(r.repo, PAGE), 'utf8').replace(SENTENCE, 'This page gets a new hire to their first change.'));
      git(r.repo, ['commit', '-q', '--no-verify', '-am', 'docs: elsewhere']);
      await r.services.git.refresh();
      const outcome = await r.services.git.putBackSetAside(stash).result;
      expect(outcome).toEqual({ overlaps: [{ path: PAGE, title: 'Getting started', kind: 'markers' }] });
      expect(putBackToast(outcome)).toMatchObject({
        title: 'Your edit of Getting started overlaps a change made since',
        description: 'Your changes are back. The page now has both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.',
        tone: 'error',
        action: { label: 'Open Getting started' },
      });
      const text = readFileSync(join(r.repo, PAGE), 'utf8');
      expect([text.includes('takes you from a new laptop'), text.includes('a new hire')]).toEqual([true, true]);
      // The other files are back too (git leaves the ones it combined cleanly staged, as after a pull's overlap); the
      // entry stays while the page has both versions.
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`UU ${PAGE}\nM  ${GLOSSARY}\n?? ${NEW}\n`);
      await until(() => expect(r.services.git.changes.get()?.groups.conflicted.map((e) => e.path)).toEqual([PAGE]));
      expect(stashes()).toContain(stash.oid);
      await expect(r.services.git.stage([PAGE])).rejects.toMatchObject({ code: 'MERGE_CONFLICT', details: { reason: 'overlap' } });
      // Not again into the middle of it.
      expect(await r.services.git.putBackSetAside(stash).result.catch((e: unknown) => e)).toMatchObject({
        code: 'MERGE_CONFLICT',
        details: { reason: 'overlap', paths: [PAGE] },
      });
      expect(stashes()).toContain(stash.oid);
      // Sorted out and marked resolved: the entry goes.
      await write(PAGE, text.replace(/^<{7}[^\n]*\n[\s\S]*?^={7}\n/m, '').replace(/^>{7}[^\n]*\n/m, ''));
      await r.services.git.stage([PAGE]);
      await until(() => expect(stashes()).not.toContain(stash.oid));
      expect(readFileSync(join(r.repo, PAGE), 'utf8')).toContain('takes you from a new laptop');
    },
    T,
  );

  it(
    'when opening a branch again puts its set-aside changes back over what changed there since, says so and keeps the entry until resolved',
    async () => {
      // The previous test's work, committed and published; then set aside on this branch for main.
      await r.services.git.commit({ message: 'docs: my wording', signoff: false, all: true }).result;
      await r.services.git.push().result;
      await write(GLOSSARY, `${readFileSync(join(r.repo, GLOSSARY), 'utf8')}\nMy line.\n`);
      await until(() => expect(r.services.git.changes.get()?.summary.changeCount).toBe(1));
      expect(await r.services.git.checkout({ name: 'main', localChanges: 'stash' }).result).toMatchObject({ branch: 'main', stashed: true });
      const [entry] = git(r.repo, ['stash', 'list', '--format=%H %gs']).split('\n');
      expect(entry).toMatch(/Changes set aside on docs\/deploy-guide before switching to main/);
      const oid = entry!.slice(0, 40);
      // Meanwhile the branch gets a colleague's change of the same line (pulled in another tool).
      const other = join(r.dir, 'other-put-back');
      git(r.dir, ['clone', '-q', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      writeFileSync(join(other, GLOSSARY), `${readFileSync(join(other, GLOSSARY), 'utf8')}\nTheir line.\n`);
      git(other, ['-c', 'user.name=Col', '-c', 'user.email=c@example.com', 'commit', '-q', '--no-verify', '-am', 'docs: colleague']);
      git(other, ['push', '-q', 'origin', 'docs/deploy-guide']);
      git(r.repo, ['fetch', '-q', 'origin']);
      git(r.repo, ['branch', '-f', 'docs/deploy-guide', 'origin/docs/deploy-guide']);
      const notes: { kind: string; message: string; action?: { kind: string } }[] = [];
      const off = r.services.notifications.subscribe((n) => void notes.push(n));
      try {
        await r.services.git.checkout({ name: 'docs/deploy-guide', localChanges: 'carry' }).result;
      } finally {
        off();
      }
      // Regression: it said they could not be put back and left them in the stash, half in the page; opening the
      // branch again would have applied them once more.
      expect(notes).toContainEqual(
        expect.objectContaining({
          message:
            'Your changes on docs/deploy-guide are back, but some overlap changes made since. The files have both versions: keep what you want, then mark them resolved in Changes.',
          action: expect.objectContaining({ kind: 'open-changes' }),
        }),
      );
      const text = readFileSync(join(r.repo, GLOSSARY), 'utf8');
      expect([text.includes('My line.'), text.includes('Their line.')]).toEqual([true, true]);
      expect(stashes()).toContain(oid);
      await write(GLOSSARY, text.replace(/^<{7}[^\n]*\n|^={7}\n|^>{7}[^\n]*\n/gm, ''));
      await r.services.git.refresh();
      await r.services.git.stage([GLOSSARY]);
      await until(() => expect(stashes()).not.toContain(oid));
    },
    T,
  );
});

describe('Sync that pulls a teammate’s move of a staged page (FR-GIT-01, FR-GIT-03, D-36)', () => {
  const PAGE = 'docs/getting-started.md';
  const MOVED = 'docs/guides/getting-started.md';
  let r: GitHarness;
  beforeAll(async () => {
    r = await createGitHarness('clean');
  }, 120_000);
  afterAll(async () => {
    await r?.dispose();
  }, 60_000);
  const scope = () => {
    const s = commitScope(r.services.git.changes.get(), r.services.git.state.get()?.operation ?? null);
    return { ...s, label: commitLabel(s.staged, s.unstaged) };
  };

  it(
    'the page stays staged at its new path, so the form still commits only it',
    async () => {
      // Regression: git carried the staged edit to where the teammate moved the page, but it came back unstaged there,
      // so "Commit 1 file" became "Commit all 1 file" and would have committed the text typed after staging too.
      await r.services.git.push().result;
      const other = join(r.dir, 'teammate');
      git(r.dir, ['clone', '--quiet', '--branch', 'docs/deploy-guide', r.manifest.layout.remote, other]);
      mkdirSync(join(other, 'docs/guides'), { recursive: true });
      git(other, ['mv', PAGE, MOVED]);
      git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-m', 'docs: move the guide']);
      git(other, ['push', '--quiet', 'origin', 'docs/deploy-guide']);
      const base = readFileSync(join(r.repo, PAGE), 'utf8');
      const staged = base.replace('fresh laptop', 'new machine');
      expect(staged).not.toBe(base);
      writeFileSync(join(r.repo, PAGE), staged);
      await r.services.git.stage([PAGE]);
      writeFileSync(join(r.repo, PAGE), `${staged}\nTyped after staging.\n`);
      await r.services.git.refresh();
      await until(() => expect(scope()).toMatchObject({ staged: 1, label: 'Commit 1 file' }));
      expect(await r.services.git.sync().result).toMatchObject({ pulled: 'fast-forward', pushed: 'up-to-date' });
      await r.services.git.refresh();
      expect(git(r.repo, ['status', '--porcelain'])).toBe(`MM ${MOVED}\n`);
      expect(git(r.repo, ['show', `:${MOVED}`])).toBe(staged);
      expect(readFileSync(join(r.repo, MOVED), 'utf8')).toBe(`${staged}\nTyped after staging.\n`);
      await until(() => expect(r.services.git.changes.get()!.groups.staged.map((e) => e.path)).toEqual([MOVED]));
      expect(scope()).toMatchObject({ staged: 1, unstaged: 1, all: false, label: 'Commit 1 file' });
      await r.services.git.commit({ message: 'docs: new machine', signoff: false, all: scope().all }).result;
      expect(git(r.repo, ['show', `HEAD:${MOVED}`])).toBe(staged);
      expect(git(r.repo, ['status', '--porcelain'])).toBe(` M ${MOVED}\n`);
    },
    T,
  );
});
