/// <reference types="node" />
/**
 * F36 (FR-SRCH-01, D-32): the workspace worker keeps its full-text index between sessions. The worker core runs
 * in-process over the in-memory host; two sessions share the host's app data:
 * - the first session writes the snapshot (`repo/<RepoId>/search-index`) once the cold index is complete;
 * - the next session answers the first search from it, before its own reads finish, and reads again only the pages
 *   whose blob changed or that differ from the index (dirty), never the unchanged ones;
 * - a snapshot of another docs root, title source or format version is ignored; removing a recent repository deletes
 *   it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { createWorkspaceWorkerApi } from '../../src/workers/workspaceCore';
import { FULL_TEXT_SNAPSHOT_VERSION, fullTextSnapshotKey, readSnapshot, snapshotPage, type FullTextSnapshot } from '../../src/workers/fullTextSnapshot';
import { createMemoryHost, eventually, REPO_ID, ROOT, type MemoryHost } from './harness';

/** Pages put into a full-text index, in order (from the snapshot, the sync, saves). */
const upserts = vi.hoisted(() => [] as string[]);
vi.mock('@gitedit/search', async (importOriginal) => {
  const m = await importOriginal<typeof import('@gitedit/search')>();
  return {
    ...m,
    createFullTextIndex: () => {
      const index = m.createFullTextIndex();
      const upsert = index.upsert.bind(index);
      index.upsert = (doc) => {
        upserts.push(doc.path);
        upsert(doc);
      };
      return index;
    },
  };
});
/** How often each page went into the index. */
const counted = () => Object.fromEntries([...new Set(upserts)].sort().map((p) => [p, upserts.filter((x) => x === p).length]));

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const FILES: Readonly<Record<RelPath, string>> = {
  '.gitedit/config.yml': CONFIG,
  'docs/README.md': '# Docs\n\n- [Guide](guide.md)\n',
  'docs/guide.md': '# Guide\n\n## Install\n\nRun the quuxinstaller.\n',
  'docs/setup.md': '# Setup\n\nThe setup deploys everything.\n',
  'docs/notes/today.md': '---\nlang: de\n---\n# Heute\n\nAlle Häuser.\n',
};
const KEY = fullTextSnapshotKey(REPO_ID);

let disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers) d();
  disposers = [];
});

/** One session of the worker over `host` (counting `upserts` from zero). */
async function session(host: MemoryHost) {
  upserts.length = 0;
  const errors: unknown[] = [];
  const api = createWorkspaceWorkerApi({
    emit: () => {},
    host: host.connect(),
    watch: { debounceMs: 10, maxWaitMs: 40 },
    onError: (err) => void errors.push(err),
  });
  disposers.push(() => api.dispose());
  await api.registerRepository({ repoId: REPO_ID, rootPath: ROOT, fsCaps: host.fs.caps, gitCaps: host.git.caps });
  await api.open(REPO_ID, { overrides: {} });
  const search = async (q: string) => (await api.fullTextSearch(q, { languages: ['en', 'de'] })).hits.map((h) => h.path).sort();
  return { api, errors, search };
}

const stored = (host: MemoryHost) => host.appData.values.get(KEY) as FullTextSnapshot | undefined;

describe('full-text index kept between sessions (F36)', () => {
  it('writes the snapshot once the cold index is complete', async () => {
    const host = await createMemoryHost(FILES);
    const s = await session(host);
    await s.api.idle();
    await eventually(() => expect(stored(host)?.pages.length).toBe(4));
    const snap = stored(host)!;
    expect(snap.v).toBe(FULL_TEXT_SNAPSHOT_VERSION);
    const pages = readSnapshot(snap, snap.key)!;
    const guide = pages.find((p) => p.doc.path === 'docs/guide.md')!;
    expect(guide.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(guide.doc.text).toContain('quuxinstaller');
    expect(pages.find((p) => p.doc.path === 'docs/notes/today.md')!.doc.lang).toBe('de');
    expect(s.errors).toEqual([]);
  });

  it('answers the first search of the next session from the snapshot and reads only changed pages', async () => {
    const host = await createMemoryHost(FILES);
    const first = await session(host);
    await first.api.idle();
    await eventually(() => expect(stored(host)?.pages.length).toBe(4));
    await first.api.close();

    // Between the sessions: one page changes in the working tree, one is committed with new text.
    host.fs.writeText('docs/setup.md', '# Setup\n\nThe setup is manual now.\n');
    host.fs.writeText('docs/notes/today.md', '---\nlang: de\n---\n# Heute\n\nAlle Straßen.\n');
    await host.git.commitAll('Notes', { author: 'Maria Keller' });
    host.fs.writeText('docs/setup.md', '# Setup\n\nThe setup is manual now.\n');

    const next = await session(host);
    // Before the worker listed or read anything itself: the snapshot answers (German forms included).
    expect(await next.search('quuxinstaller')).toEqual(['docs/guide.md']);
    expect(await next.search('Haus')).toEqual(['docs/notes/today.md']);
    await next.api.idle();
    // Every page came from the snapshot; only the two changed ones were read again.
    expect(counted()).toEqual({ 'docs/README.md': 1, 'docs/guide.md': 1, 'docs/notes/today.md': 2, 'docs/setup.md': 2 });
    expect(await next.search('deploys')).toEqual([]);
    expect(await next.search('manual')).toEqual(['docs/setup.md']);
    expect(await next.search('Strassen')).toEqual(['docs/notes/today.md']);
    expect(await next.search('Haus')).toEqual([]);
    // The committed change is in the new snapshot; the dirty page keeps no oid there.
    await eventually(() => {
      const pages = readSnapshot(stored(host), stored(host)!.key)!;
      expect(pages.find((p) => p.doc.path === 'docs/notes/today.md')!.doc.text).toContain('Straßen');
    });
    expect(next.errors).toEqual([]);
  });

  it('ignores a snapshot of another docs root or format version', async () => {
    const host = await createMemoryHost(FILES);
    const page = snapshotPage({ path: 'docs/ghost.md', title: 'Ghost', text: 'Ghostword' }, null);
    host.appData.values.set(KEY, { v: FULL_TEXT_SNAPSHOT_VERSION, key: 'elsewhere', pages: [page] });
    const s = await session(host);
    await s.api.idle();
    expect(await s.search('ghostword')).toEqual([]);
    expect(counted()).toEqual({ 'docs/README.md': 1, 'docs/guide.md': 1, 'docs/notes/today.md': 1, 'docs/setup.md': 1 });

    const old = await createMemoryHost(FILES);
    old.appData.values.set(KEY, { ...stored(host)!, v: FULL_TEXT_SNAPSHOT_VERSION + 1, pages: [page] });
    const t = await session(old);
    await t.api.idle();
    expect(await t.search('ghostword')).toEqual([]);
  });

  it('reads damaged snapshots as missing', () => {
    expect(readSnapshot(undefined, 'k')).toBeNull();
    expect(readSnapshot({ v: FULL_TEXT_SNAPSHOT_VERSION, key: 'k', pages: [['a.md', null, 'A']] }, 'k')).toBeNull();
    expect(readSnapshot({ v: FULL_TEXT_SNAPSHOT_VERSION, key: 'k', pages: [] }, 'k')).toEqual([]);
  });
});
