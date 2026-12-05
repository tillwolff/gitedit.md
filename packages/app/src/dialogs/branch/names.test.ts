import { afterEach, describe, expect, it } from 'vitest';
import { ValueStore } from '@gitedit/platform';
import type { AppServices, GitStateView, OverlapView } from '../../services/types';
import { parseLocation } from '../../router';
import { branchToasts, gitOutcomeToast, showGitOutcome } from './flow';
import {
  branchSyncLabel,
  hasWork,
  localNameOf,
  localNameProblem,
  normalizePrefix,
  shownBranch,
  slugify,
  suggestBranchName,
  whenLabel,
  wipLegend,
} from './names';

const NOW = new Date('2026-09-28T10:00:00Z');

describe('branch names (FR-GIT-04, FR-GIT-05)', () => {
  it('strips the remote for remote rows only', () => {
    expect(localNameOf({ name: 'origin/feature/search-v2', kind: 'remote' })).toBe('feature/search-v2');
    expect(localNameOf({ name: 'docs/deploy-guide', kind: 'local' })).toBe('docs/deploy-guide');
  });

  it('slugifies page titles and suggests a prefixed, unused name', () => {
    expect(slugify('Deploy to production')).toBe('deploy-to-production');
    expect(slugify('  Ünïcode & Co. — Guide! ')).toBe('unicode-co-guide');
    expect(normalizePrefix('docs')).toBe('docs/');
    expect(normalizePrefix('')).toBe('');
    expect(suggestBranchName('docs/', 'Deploy to production')).toBe('docs/deploy-to-production');
    expect(suggestBranchName('docs/', null)).toBe('docs/my-change');
    expect(suggestBranchName('docs', 'Deploy', ['docs/deploy', 'docs/deploy-2'])).toBe('docs/deploy-3');
  });

  it('checks names locally before git does', () => {
    expect(localNameProblem('')).toBe('Enter a name for the branch.');
    expect(localNameProblem('docs/', { prefix: 'docs/' })).toBe('Add a name after docs/');
    expect(localNameProblem('main', { existing: ['main'] })).toBe('A branch named main already exists.');
    expect(localNameProblem('docs/new', { prefix: 'docs/', existing: ['main'] })).toBeNull();
  });

  it('formats the when column like the board (BranchPicker.md §8)', () => {
    expect(whenLabel({ kind: 'local', lastActivity: '2026-09-28T10:00:00Z' }, NOW)).toBe('now');
    expect(whenLabel({ kind: 'local', lastActivity: '2026-09-26T10:00:00Z' }, NOW)).toBe('2 days ago');
    expect(whenLabel({ kind: 'local', lastActivity: '2026-09-25T10:00:00Z' }, NOW)).toBe('3 days ago');
    expect(whenLabel({ kind: 'local', lastActivity: '2026-09-18T10:00:00Z' }, NOW)).toBe('Sep 18');
    expect(whenLabel({ kind: 'remote', lastActivity: '2026-09-26T12:00:00Z', lastAuthorShortName: 'Jonas' }, NOW)).toBe('Jonas · Sep 26');
    expect(branchSyncLabel({ ahead: 0, behind: 3 })).toBe('↑0 ↓3');
    expect(branchSyncLabel({})).toBe('');
  });

  it('writes the carry-over legend with plurals', () => {
    expect(wipLegend({ uncommittedChanges: 4 })).toBe('You have 4 uncommitted changes');
    expect(wipLegend({ uncommittedChanges: 1 })).toBe('You have 1 uncommitted change');
    expect(wipLegend({ uncommittedChanges: 0 })).toBeNull();
    expect(wipLegend(null)).toBeNull();
    expect(hasWork({ uncommittedChanges: 1 })).toBe(true);
    expect(hasWork({ uncommittedChanges: 0 })).toBe(false);
    expect(hasWork(undefined)).toBe(false);
  });
});

const state = (ahead: number, behind: number, extra: Partial<GitStateView> = {}): GitStateView => ({
  branch: 'docs/deploy-guide',
  headSha: 'x',
  headShortSha: 'x',
  upstream: { name: 'origin/docs/deploy-guide', ahead, behind, gone: false },
  lastFetchedAt: null,
  operation: null,
  locked: false,
  defaultBranch: 'main',
  protectedBranches: ['main'],
  currentIsProtected: false,
  identity: { name: null, email: null },
  caps: { hooks: true, signing: true, version: '2.45.0' } as unknown as GitStateView['caps'],
  syncing: false,
  ...extra,
});

describe('outcome toasts (FR-GIT-03)', () => {
  it('reports push, pull, fetch and sync outcomes', () => {
    expect(gitOutcomeToast('push', { pulled: 'skipped', pushed: 'pushed', ahead: 0, behind: 0 }, state(2, 0), state(0, 0)).title).toBe(
      'Pushed 2 commits to origin/docs/deploy-guide',
    );
    expect(gitOutcomeToast('push', { pulled: 'skipped', pushed: 'created', ahead: 0, behind: 0 }, state(1, 0), state(0, 0)).title).toBe(
      'Published docs/deploy-guide to the remote',
    );
    expect(gitOutcomeToast('pull', { pulled: 'fast-forward', pushed: 'skipped', ahead: 0, behind: 0 }, state(0, 3), state(0, 0)).title).toBe(
      'Pulled 3 commits',
    );
    expect(gitOutcomeToast('pull', { pulled: 'up-to-date', pushed: 'skipped', ahead: 0, behind: 0 }, state(0, 0), state(0, 0)).title).toBe(
      'Already up to date',
    );
    expect(gitOutcomeToast('fetch', null, state(0, 0), state(0, 3)).description).toBe('3 new commits to pull into docs/deploy-guide.');
    expect(gitOutcomeToast('fetch', null, state(0, 0), state(0, 0)).description).toBe('docs/deploy-guide is up to date with origin/docs/deploy-guide.');
    const sync = gitOutcomeToast('sync', { pulled: 'rebased', pushed: 'pushed', ahead: 0, behind: 0 }, state(2, 1), state(0, 0));
    expect(sync.title).toBe('Synced');
    expect(sync.description).toBe('Pulled 1 commit, your commits on top · Pushed 2 commits to origin/docs/deploy-guide');
  });

  it('turns a pull that stopped at conflicts into an error with a way to resolve', () => {
    const t = gitOutcomeToast('pull', { pulled: 'conflicts', pushed: 'skipped', ahead: 0, behind: 0 }, state(0, 2), state(0, 2));
    expect(t.tone).toBe('error');
    expect(t.action?.label).toBe('Resolve conflicts');
  });

  it('words an overlapping edit by how the pull left the file: markers, a copy of the user’s image, a deletion', () => {
    const overlaps = (...files: OverlapView[]) =>
      gitOutcomeToast('pull', { pulled: 'overlaps', pushed: 'skipped', ahead: 0, behind: 0, overlaps: files }, state(0, 1), state(0, 0));
    const img = { path: 'docs/images/diagram.png', title: 'diagram.png' };
    const page = { path: 'docs/intro.md', title: 'Intro', kind: 'markers' } as const;
    expect(overlaps(page).description).toBe(
      'Pulled the new commits. The page now has both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.',
    );
    expect(overlaps({ ...img, kind: 'copy', copy: { path: 'docs/images/diagram (mine).png', title: 'diagram (mine).png' } }).description).toBe(
      "Pulled the new commits. diagram.png now has the remote's version, and yours is next to it as diagram (mine).png: keep the one you want and delete the other.",
    );
    expect(overlaps({ ...img, kind: 'deleted-remote' }).description).toBe(
      'Pulled the new commits. diagram.png was deleted on the remote, and your version is still here: keep it or delete it.',
    );
    expect(overlaps({ ...img, kind: 'deleted-mine' }).description).toBe(
      'Pulled the new commits. You had deleted diagram.png, but it changed on the remote, so its new version is back: delete it again if you do not need it.',
    );
    expect(overlaps(page, { ...img, kind: 'copy', copy: { path: 'docs/images/diagram (mine).png', title: 'diagram (mine).png' } }).description).toBe(
      'Pulled the new commits. 2 files changed on both sides: pages have both versions, between lines of <<<<<<< and >>>>>>>, and your version of an image or other file is next to it, marked "(mine)". Keep what you want and delete the rest.',
    );
    expect(overlaps(page, { ...page, path: 'docs/b.md' }).description).toContain('2 pages now have both versions');
  });

  it('opens a page with the markers in Source, where they are plain lines, and a page without them as usual', () => {
    const open = (file: OverlapView) => {
      history.replaceState(null, '', '#/changes');
      const t = gitOutcomeToast('sync', { pulled: 'overlaps', pushed: 'skipped', ahead: 1, behind: 0, overlaps: [file] }, state(1, 1), state(1, 0));
      expect(t.action?.label).toBe('Open Intro');
      t.action!.onAction();
      return parseLocation(location.hash).route;
    };
    expect(open({ path: 'docs/intro.md', title: 'Intro', kind: 'markers' })).toEqual({ screen: 'page', path: 'docs/intro.md', mode: 'source' });
    expect(open({ path: 'docs/intro.md', title: 'Intro' })).toEqual({ screen: 'page', path: 'docs/intro.md', mode: 'source' });
    expect(open({ path: 'docs/intro.md', title: 'Intro', kind: 'deleted-remote' })).toEqual({ screen: 'page', path: 'docs/intro.md' });
  });
});

describe('the toast of a pull stopped at conflicts (FR-GIT-07, FR-GIT-14)', () => {
  const conflicts = { pulled: 'conflicts', pushed: 'skipped', ahead: 0, behind: 0 } as const;
  const rebase = {
    kind: 'rebase',
    id: 'rebase 5b20d4e 0ddcc48',
    oursLabel: 'origin/main',
    theirsLabel: 'main',
    startedByGitEdit: true,
    branch: 'main',
  } as const;
  /** A git state the test moves, and how many listeners it has. */
  const gitOf = (initial: GitStateView) => {
    const store = new ValueStore<GitStateView | null>(initial);
    let listeners = 0;
    const observable = {
      get: store.get,
      subscribe: (l: (v: GitStateView | null) => void) => {
        listeners++;
        const off = store.subscribe(l);
        return () => {
          listeners--;
          off();
        };
      },
    };
    return { store, services: { git: { state: observable } } as unknown as AppServices, listeners: () => listeners };
  };
  const titles = () => branchToasts.visibleToasts.map((t) => t.content.title);
  afterEach(() => {
    for (const t of branchToasts.visibleToasts) branchToasts.close(t.key);
  });

  it('closes once the pull it stopped in has ended, also when git showed it only after the task', () => {
    const before = state(1, 1);
    const g = gitOf(before);
    showGitOutcome(g.services, 'pull', conflicts, before);
    expect(titles()).toEqual(['The pull stopped at conflicts']);
    // No operation yet: the state has not caught up with the pull.
    g.store.set(state(1, 1, { syncing: true }));
    expect(titles()).toEqual(['The pull stopped at conflicts']);
    g.store.set(state(1, 1, { branch: null, operation: rebase }));
    expect(titles()).toEqual(['The pull stopped at conflicts']);
    // Finished, here or in a terminal: nothing is left to resolve.
    g.store.set(state(0, 0));
    expect(titles()).toEqual([]);
    expect(g.listeners()).toBe(0);
  });

  it('closes once another tool has replaced the pull’s rebase with another one, with no state in between', () => {
    const before = state(1, 1);
    const g = gitOf(before);
    showGitOutcome(g.services, 'pull', conflicts, before);
    g.store.set(state(1, 1, { branch: null, operation: rebase }));
    // The next stop of the same rebase (another commit replayed) is still the pull.
    g.store.set(state(1, 1, { branch: null, headSha: 'y', headShortSha: 'y', operation: rebase }));
    expect(titles()).toEqual(['The pull stopped at conflicts']);
    // `git rebase --abort && git rebase feature` in a terminal: one watcher batch, so no state without an operation.
    g.store.set(state(1, 1, { branch: null, operation: { ...rebase, id: 'rebase 5b20d4e 9f1c2ab', oursLabel: 'feature', startedByGitEdit: false } }));
    expect(titles()).toEqual([]);
    expect(g.listeners()).toBe(0);
  });

  it('stops watching when it is dismissed, and a success toast does not watch at all', () => {
    const before = state(0, 2, { branch: null, operation: rebase });
    const g = gitOf(before);
    showGitOutcome(g.services, 'sync', conflicts, before);
    expect(g.listeners()).toBe(1);
    branchToasts.close(branchToasts.visibleToasts[0]!.key);
    expect(g.listeners()).toBe(0);
    showGitOutcome(g.services, 'pull', { pulled: 'fast-forward', pushed: 'skipped', ahead: 0, behind: 0 }, state(0, 2));
    expect(titles()).toEqual(['Pulled 2 commits']);
    expect(g.listeners()).toBe(0);
  });
});

describe('the branch the status bar names (FR-GIT-14)', () => {
  it('names the branch being rebased while a pull is stopped, and the commit when HEAD is really detached', () => {
    expect(shownBranch(state(0, 0))).toEqual({ name: 'docs/deploy-guide', detached: false });
    const op = { kind: 'rebase', id: 'rebase 5b20d4e 0ddcc48', oursLabel: 'origin/main', theirsLabel: 'main', startedByGitEdit: true } as const;
    expect(shownBranch(state(0, 0, { branch: null, headShortSha: '5b20d4e', operation: { ...op, branch: 'main' } }))).toEqual({
      name: 'main',
      detached: false,
    });
    expect(shownBranch(state(0, 0, { branch: null, headShortSha: '5b20d4e', operation: op }))).toEqual({ name: '5b20d4e', detached: true });
    expect(shownBranch(state(0, 0, { branch: null, headShortSha: '5b20d4e' }))).toEqual({ name: '5b20d4e', detached: true });
  });
});
