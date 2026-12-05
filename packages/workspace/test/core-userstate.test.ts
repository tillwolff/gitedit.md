import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abbreviateHome,
  buildTreeSnapshotFromSpec,
  createMemoryAppData,
  createRecentRepositories,
  createTreeStateStore,
  filterRecentRepositories,
  loadUserOverrides,
  recentDocsRootLabel,
  repositoryDisplayName,
  saveUserOverrides,
} from '../src/index';
import { PAGE_TREE_FIXTURE } from './fixture';

describe('tree UI state per repository (FR-TREE-13)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('persists collapsed flags, "Show assets" and the label override, debounced', async () => {
    const appData = createMemoryAppData();
    const s = createTreeStateStore(appData, 'r1', { initial: { collapsed: { 'docs/runbooks/': true, 'docs/adr/': true } } });
    await s.load();
    expect(s.get().collapsed).toEqual({ 'docs/runbooks/': true, 'docs/adr/': true });
    const seen: unknown[] = [];
    s.subscribe((v) => seen.push(v));
    s.setCollapsed('docs/adr/', false);
    s.setCollapsed('docs/guides/', true);
    s.setShowAssets(true);
    s.setLabels('filename');
    expect(appData.values.has('repo/r1/tree-state')).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(appData.values.get('repo/r1/tree-state')).toEqual({
      collapsed: { 'docs/runbooks/': true, 'docs/guides/': true },
      showAssets: true,
      labels: 'filename',
    });
    expect(seen).toHaveLength(4);
    s.setShowAssets(true); // no change, no notification
    expect(seen).toHaveLength(4);

    const again = createTreeStateStore(appData, 'r1');
    expect((await again.load()).labels).toBe('filename');
    again.setLabels(null);
    await again.flush();
    expect(appData.values.get('repo/r1/tree-state')).toEqual({ collapsed: { 'docs/runbooks/': true, 'docs/guides/': true }, showAssets: true });
  });

  it('expands for reveal and migrates flags after rebuilds', async () => {
    const s = createTreeStateStore(createMemoryAppData(), 'r1', {
      initial: { collapsed: { 'docs/runbooks/': true, 'docs/gone/': true, 'docs/guides/': true } },
    });
    s.expand(['docs/guides/']);
    expect(s.get().collapsed).toEqual({ 'docs/runbooks/': true, 'docs/gone/': true });
    s.migrate(buildTreeSnapshotFromSpec(PAGE_TREE_FIXTURE));
    expect(s.get().collapsed).toEqual({ 'docs/runbooks/': true });
    s.dispose();
  });
});

describe('user overrides (FR-REPO-06, REQUIREMENTS §12)', () => {
  it('stores docs root, space and tree labels outside the repo', async () => {
    const appData = createMemoryAppData();
    expect(await loadUserOverrides(appData, 'r1')).toEqual({});
    expect(await saveUserOverrides(appData, 'r1', { docsRoot: 'docs/', treeLabel: 'filename' })).toEqual({ docsRoot: 'docs', treeLabel: 'filename' });
    expect(await saveUserOverrides(appData, 'r1', { treeLabel: null, space: 'ADRs' })).toEqual({ docsRoot: 'docs', space: 'ADRs' });
    expect(await loadUserOverrides(appData, 'r1')).toEqual({ docsRoot: 'docs', space: 'ADRs' });
    await appData.set('repo/r2/overrides', { docsRoot: '../escape', treeLabel: 'bogus' });
    expect(await loadUserOverrides(appData, 'r2')).toEqual({});
  });
});

describe('recent repositories (FR-REPO-04, design-specs/Welcome.md §8)', () => {
  it('keeps them newest first with docs root and last branch, capped', async () => {
    const appData = createMemoryAppData();
    let t = Date.UTC(2026, 8, 14);
    const recent = createRecentRepositories(appData, { max: 3, now: () => new Date(t) });
    const add = async (id: string, displayName: string, docsRoot: string | null, lastBranch: string) => {
      t += 86_400_000;
      await recent.touch({ id, absPath: `/Users/maria/src/${id}`, displayName, docsRoot, lastBranch });
    };
    await add('mobile', 'acme/mobile', 'docs/adr', 'release/3.2');
    await add('handbook', 'acme/handbook', null, 'main');
    await add('design-system', 'acme/design-system', 'docs', 'main');
    await add('platform', 'acme/platform', 'docs', 'docs/deploy-guide');
    expect(recent.get().map((r) => r.displayName)).toEqual(['acme/platform', 'acme/design-system', 'acme/handbook']);
    expect(recent.get().map((r) => recentDocsRootLabel(r.docsRoot))).toEqual(['docs/', 'docs/', 'repo root']);
    await add('handbook', 'acme/handbook', null, 'main');
    expect(recent.get()[0]?.id).toBe('handbook');
    await recent.update('platform', { lastBranch: 'main' });
    expect(recent.get().find((r) => r.id === 'platform')?.lastBranch).toBe('main');
    await recent.remove('platform');
    const reloaded = createRecentRepositories(appData);
    expect((await reloaded.load()).map((r) => r.id)).toEqual(['handbook', 'design-system']);
    expect(filterRecentRepositories(reloaded.get(), 'DESIGN').map((r) => r.id)).toEqual(['design-system']);
    expect(filterRecentRepositories(reloaded.get(), 'src/hand').map((r) => r.id)).toEqual(['handbook']);
  });

  it('keeps what another window added: every change goes to the stored list, and reload follows it', async () => {
    const appData = createMemoryAppData();
    let t = Date.UTC(2026, 8, 14);
    const now = () => new Date((t += 60_000));
    const entry = (id: string) => ({ id, absPath: `/src/${id}`, displayName: `acme/${id}`, docsRoot: 'docs', lastBranch: 'main' });
    const w1 = createRecentRepositories(appData, { now });
    const w2 = createRecentRepositories(appData, { now });
    await w1.touch(entry('g2'));
    await w1.touch(entry('g3'));
    expect((await w2.load()).map((r) => r.id)).toEqual(['g3', 'g2']);
    // Window 2 opens g5; window 1 has not seen it and opens g4, then removes g3 and updates g2.
    await w2.touch(entry('g5'));
    await w1.touch(entry('g4'));
    await w1.remove('g3');
    await w1.update('g2', { lastBranch: 'docs/x' });
    const stored = (await appData.get<{ id: string; lastBranch: string }[]>('recent-repositories')) ?? [];
    expect(stored.map((r) => r.id)).toEqual(['g4', 'g5', 'g2']);
    expect(stored.find((r) => r.id === 'g2')?.lastBranch).toBe('docs/x');
    expect(w1.get().map((r) => r.id)).toEqual(['g4', 'g5', 'g2']);
    // Window 2 hears of it (app data change) and follows.
    expect(w2.get().map((r) => r.id)).toEqual(['g5', 'g3', 'g2']);
    expect((await w2.reload()).map((r) => r.id)).toEqual(['g4', 'g5', 'g2']);
  });

  it('derives display names and home-abbreviated paths', () => {
    expect(repositoryDisplayName('https://github.com/acme/platform.git', '/x')).toBe('acme/platform');
    expect(repositoryDisplayName('git@github.com:acme/platform.git', '/x')).toBe('acme/platform');
    expect(repositoryDisplayName('ssh://git@host:22/acme/handbook', '/x')).toBe('acme/handbook');
    expect(repositoryDisplayName(null, 'C:\\Users\\maria\\src\\mobile\\')).toBe('mobile');
    expect(abbreviateHome('/Users/maria/src/platform', '/Users/maria')).toBe('~/src/platform');
    expect(abbreviateHome('C:\\Users\\Maria\\notes\\handbook', 'c:\\users\\maria')).toBe('~/notes/handbook');
    expect(abbreviateHome('/opt/repo', '/Users/maria')).toBe('/opt/repo');
  });
});
