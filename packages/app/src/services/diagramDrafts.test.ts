import { describe, expect, it } from 'vitest';
import type { AppDataStore } from '@gitedit/platform';
import { appDataDiagramDraftBackend, createDiagramDrafts, diagramDraftId, hashId, isDiagramDraft, memoryDiagramDraftBackend } from './diagramDrafts';
import type { DiagramDraft } from './types';

/** Recovery drafts of diagrams kept by earlier versions (NFR-05, D-28, D-36): ids, storage keys, listing, discarding. */
const FILE = 'docs/architecture/diagrams/overview.drawio.svg';
const PAGE = 'docs/guides/deploy.md';

function kv(): Pick<AppDataStore, 'get' | 'set' | 'delete' | 'keys'> & { readonly data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
    set: async (k, v) => void data.set(k, structuredClone(v)),
    delete: async (k) => void data.delete(k),
    keys: async (prefix = '') => [...data.keys()].filter((k) => k.startsWith(prefix)).sort(),
  };
}

function draft(o: Partial<DiagramDraft> = {}): DiagramDraft {
  return {
    id: FILE,
    target: { kind: 'file', path: FILE },
    format: 'drawio.svg',
    baseOid: 'oid-a',
    savedAt: '2026-10-08T10:00:01.500Z',
    xml: '<mxfile>2</mxfile>',
    ...o,
  };
}

/** A draft as an earlier version wrote it into the app data store (`{ v: 1, draft }` under the hashed id). */
function stored(store: ReturnType<typeof kv>, repoId: string, d: DiagramDraft): void {
  store.data.set(`diagram-drafts/${repoId}/${hashId(d.id)}`, { v: 1, draft: d });
}

describe('diagram draft ids (D-28)', () => {
  it('are the file path, or the page plus a token for slash-menu diagrams', () => {
    expect(diagramDraftId({ kind: 'file', path: FILE })).toBe(FILE);
    expect(diagramDraftId({ kind: 'new-file', path: 'docs/a.drawio.png' })).toBe('docs/a.drawio.png');
    expect(diagramDraftId({ kind: 'new', page: PAGE, token: 'k1' })).toBe(`${PAGE}#new-diagram-k1`);
  });

  it('hash to 16 stable hex digits (short app data keys for long paths)', () => {
    expect(hashId(FILE)).toMatch(/^[0-9a-f]{16}$/);
    expect(hashId(FILE)).toBe(hashId(FILE));
    expect(hashId(FILE)).not.toBe(hashId(`${FILE}x`));
    expect(hashId('x'.repeat(5000))).toMatch(/^[0-9a-f]{16}$/);
  });

  it('only well-formed drafts are read back', () => {
    const ok = draft({ baseOid: null });
    expect(isDiagramDraft(ok)).toBe(true);
    expect(isDiagramDraft({ ...ok, format: 'png' })).toBe(false);
    expect(isDiagramDraft({ ...ok, xml: 1 })).toBe(false);
    expect(isDiagramDraft({ ...ok, target: { kind: 'new', page: PAGE } })).toBe(false);
    expect(isDiagramDraft(null)).toBe(false);
  });
});

describe('createDiagramDrafts: drafts left by earlier versions (D-36)', () => {
  it('lists the drafts an earlier version kept in the app data store, reads one, and discard deletes it', async () => {
    const store = kv();
    stored(store, 'repo-1', draft());
    stored(store, 'repo-1', draft({ id: `${PAGE}#new-diagram-t1`, target: { kind: 'new', page: PAGE, token: 't1' }, savedAt: '2026-10-08T11:00:00.000Z' }));
    const drafts = createDiagramDrafts({ backend: appDataDiagramDraftBackend(store), repoId: () => 'repo-1' });
    expect(drafts.drafts.get()).toEqual([]);
    // Newest first.
    expect((await drafts.list()).map((d) => d.id)).toEqual([`${PAGE}#new-diagram-t1`, FILE]);
    expect(drafts.drafts.get()[1]).toEqual({
      id: FILE,
      target: { kind: 'file', path: FILE },
      format: 'drawio.svg',
      baseOid: 'oid-a',
      savedAt: '2026-10-08T10:00:01.500Z',
    });
    expect((await drafts.get(FILE))?.xml).toBe('<mxfile>2</mxfile>');
    await drafts.discard(FILE);
    expect([...store.data.keys()]).toEqual([`diagram-drafts/repo-1/${hashId(`${PAGE}#new-diagram-t1`)}`]);
    expect(drafts.drafts.get().map((d) => d.id)).toEqual([`${PAGE}#new-diagram-t1`]);
    expect(await drafts.get(FILE)).toBeNull();
  });

  it('nothing writes drafts any more: the store has no way to keep one', () => {
    const drafts = createDiagramDrafts({ backend: memoryDiagramDraftBackend(), repoId: () => 'r' });
    expect(Object.keys(drafts).sort()).toEqual(['discard', 'drafts', 'get', 'list', 'refresh']);
    expect('put' in appDataDiagramDraftBackend(kv())).toBe(false);
  });

  it('without a repository there is nothing to list or read', async () => {
    const backend = memoryDiagramDraftBackend();
    backend.seed('r', draft());
    const drafts = createDiagramDrafts({ backend, repoId: () => null });
    expect(await drafts.list()).toEqual([]);
    expect(await drafts.get(FILE)).toBeNull();
    await drafts.discard(FILE);
    expect(await backend.list('r')).toHaveLength(1);
  });

  it('keeps drafts of other repositories apart and reads them back through storage (dev:web)', async () => {
    const storage = new Map<string, string>();
    const s = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) };
    storage.set('gitedit.mock.diagramDrafts', JSON.stringify({ [`one\n${FILE}`]: draft() }));
    let repo = 'one';
    const drafts = createDiagramDrafts({ backend: memoryDiagramDraftBackend({ storage: s }), repoId: () => repo });
    expect((await drafts.list()).map((d) => d.id)).toEqual([FILE]);
    repo = 'two';
    expect(await drafts.list()).toEqual([]);
    repo = 'one';
    await drafts.discard(FILE);
    expect(JSON.parse(storage.get('gitedit.mock.diagramDrafts')!)).toEqual({});
  });

  it('skips damaged values in the app data store', async () => {
    const store = kv();
    store.data.set(`diagram-drafts/r/${hashId('bad')}`, { v: 1, draft: { id: 'bad' } });
    store.data.set('diagram-drafts/r/zzz', 'garbage');
    const drafts = createDiagramDrafts({ backend: appDataDiagramDraftBackend(store), repoId: () => 'r' });
    expect(await drafts.list()).toEqual([]);
  });
});
