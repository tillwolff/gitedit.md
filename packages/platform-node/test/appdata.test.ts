import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import fc from 'fast-check';
import type { Draft } from '@gitedit/platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJsonAppDataStore, decodeFileKey, encodeFileKey, isAtomicTempName } from '../src/index';
import { tempDir } from './helpers';

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ dir, cleanup } = await tempDir('gepa-'));
});

afterEach(async () => {
  await cleanup();
});

const draft = (over: Partial<Draft> = {}): Draft => ({
  repoId: 'a1b2c3',
  path: 'docs/guides/deploy.md',
  baseBlobOid: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  text: '# Deploy\n\nUnsaved änderung\n',
  selection: { anchor: 3, head: 9 },
  history: { done: [{ steps: [1, 2] }] },
  mode: 'wysiwyg',
  savedAt: 1_700_000_000_000,
  ...over,
});

describe('file key encoding', () => {
  it('round-trips any string and stays portable', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 }), (key) => {
        const name = encodeFileKey(key);
        expect(decodeFileKey(name)).toBe(key);
        expect(name).toMatch(/^[a-z0-9._\-^%A-F]+$/);
        expect(name.startsWith('.')).toBe(false);
        expect(name.endsWith('.')).toBe(false);
        expect(/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name)).toBe(false);
      }),
    );
  });

  it('keys that differ only in case get names that differ beyond case', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 20 }), fc.string({ minLength: 1, maxLength: 20 }), (a, b) => {
        fc.pre(a !== b);
        expect(encodeFileKey(a).toLowerCase()).not.toBe(encodeFileKey(b).toLowerCase());
      }),
    );
    expect(encodeFileKey('Settings')).toBe('^settings');
    expect(encodeFileKey('repo/abc/tree-state')).toBe('repo%2Fabc%2Ftree-state');
    expect(encodeFileKey('con')).toBe('%63on');
  });
});

describe('createJsonAppDataStore', () => {
  it('get/set/delete/keys with JSON values, one file per key', async () => {
    const store = createJsonAppDataStore(dir);
    expect(await store.get('settings')).toBeUndefined();
    await store.set('settings', { theme: 'system', gitPath: null, n: 3 });
    await store.set('repo/r1/tree-state', { expanded: ['docs/guides/'] });
    await store.set('repo/r1/recent-pages', ['docs/guides/deploy.md']);
    await store.set('Settings', 'case matters');
    expect(await store.get('settings')).toEqual({ theme: 'system', gitPath: null, n: 3 });
    expect(await store.get('Settings')).toBe('case matters');
    expect(await store.keys()).toEqual(['Settings', 'repo/r1/recent-pages', 'repo/r1/tree-state', 'settings']);
    expect(await store.keys('repo/r1/')).toEqual(['repo/r1/recent-pages', 'repo/r1/tree-state']);
    await store.delete('repo/r1/tree-state');
    await store.delete('never-set');
    expect(await store.get('repo/r1/tree-state')).toBeUndefined();
    await store.set('settings', undefined);
    expect(await store.get('settings')).toBeUndefined();
    // A fresh store over the same folder sees the same data (survives restarts).
    expect(await createJsonAppDataStore(dir).get('repo/r1/recent-pages')).toEqual(['docs/guides/deploy.md']);
    expect((await fsp.readdir(nodePath.join(dir, 'kv'))).sort()).toEqual(['^settings.json', 'repo%2Fr1%2Frecent-pages.json'].sort());
  });

  it('rejects values that are not JSON and empty keys', async () => {
    const store = createJsonAppDataStore(dir);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(store.set('x', cyclic)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.set('x', 10n)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.set('', 1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.set('k'.repeat(300), 1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('treats a damaged file as missing and keeps it aside', async () => {
    const store = createJsonAppDataStore(dir);
    await store.set('settings', { a: 1 });
    await fsp.writeFile(nodePath.join(dir, 'kv', 'settings.json'), '{"a":');
    expect(await store.get('settings')).toBeUndefined();
    expect((await fsp.readdir(nodePath.join(dir, 'kv'))).some((n) => n.startsWith('settings.json.corrupt-'))).toBe(true);
    await store.set('settings', { a: 2 });
    expect(await store.get('settings')).toEqual({ a: 2 });
  });

  it('concurrent writes to one key: the file is always complete, the last write wins', async () => {
    const store = createJsonAppDataStore(dir);
    const values = Array.from({ length: 30 }, (_, i) => ({ i, pad: 'x'.repeat(10_000 + i) }));
    const reads: Promise<unknown>[] = [];
    await Promise.all(
      values.map(async (v) => {
        reads.push(store.get('k'));
        await store.set('k', v);
      }),
    );
    const seen = (await Promise.all(reads)).filter((r) => r !== undefined);
    expect(seen.filter((r) => !values.some((v) => JSON.stringify(v) === JSON.stringify(r)))).toEqual([]);
    expect(await store.get('k')).toEqual(values[values.length - 1]);
    expect((await fsp.readdir(nodePath.join(dir, 'kv'))).filter(isAtomicTempName)).toEqual([]);
  });

  it('writeDelayMs (the e2e slow-disk hook): a write lands only at the end of the delay', async () => {
    const DELAY = 250;
    await createJsonAppDataStore(dir).set('k', 'old');
    const slow = createJsonAppDataStore(dir, { writeDelayMs: DELAY });
    const t = Date.now();
    const write = slow.set('k', 'new');
    await new Promise((r) => setTimeout(r, DELAY / 2));
    expect(await slow.get('k')).toBe('old');
    await write;
    expect(Date.now() - t).toBeGreaterThanOrEqual(DELAY - 20);
    expect(await slow.get('k')).toBe('new');
  });
});

describe('drafts (NFR-05)', () => {
  it('put/get/list/delete by repository and path, outside any repository', async () => {
    const store = createJsonAppDataStore(dir);
    const d1 = draft();
    const d2 = draft({ path: 'docs/README.md', baseBlobOid: null, savedAt: 1_700_000_100_000, text: 'new page' });
    const d3 = draft({ repoId: 'other-repo', path: 'notes.md', savedAt: 1_600_000_000_000 });
    await store.drafts.put(d1);
    await store.drafts.put(d2);
    await store.drafts.put(d3);
    expect(await store.drafts.get('a1b2c3', 'docs/guides/deploy.md')).toEqual(d1);
    expect(await store.drafts.get('a1b2c3', 'docs/missing.md')).toBeUndefined();
    expect(await store.drafts.list('a1b2c3')).toEqual([
      { repoId: 'a1b2c3', path: 'docs/README.md', baseBlobOid: null, savedAt: 1_700_000_100_000, byteLength: 8 },
      {
        repoId: 'a1b2c3',
        path: 'docs/guides/deploy.md',
        baseBlobOid: d1.baseBlobOid,
        savedAt: d1.savedAt,
        byteLength: new TextEncoder().encode(d1.text).length,
      },
    ]);
    expect((await store.drafts.list()).map((s) => `${s.repoId}:${s.path}`)).toEqual([
      'a1b2c3:docs/README.md',
      'a1b2c3:docs/guides/deploy.md',
      'other-repo:notes.md',
    ]);
    // Files live under drafts/<repoId>/.
    expect(await fsp.readdir(nodePath.join(dir, 'drafts'))).toEqual(['a1b2c3', 'other-repo']);
    // Overwrite keeps one draft per path.
    await store.drafts.put({ ...d1, text: 'newer', savedAt: d1.savedAt + 1 });
    expect((await store.drafts.get('a1b2c3', d1.path))?.text).toBe('newer');
    expect(await store.drafts.list('a1b2c3')).toHaveLength(2);
    await store.drafts.delete('a1b2c3', d1.path);
    await store.drafts.delete('a1b2c3', d1.path);
    expect(await store.drafts.get('a1b2c3', d1.path)).toBeUndefined();
    await store.drafts.delete('other-repo', 'notes.md');
    expect(await fsp.readdir(nodePath.join(dir, 'drafts'))).toEqual(['a1b2c3']);
  });

  it('handles very long and non-ASCII paths', async () => {
    const store = createJsonAppDataStore(dir);
    const long = `${'verzeichnis-mit-langem-namen/'.repeat(12)}Übersicht ✓.md`;
    await store.drafts.put(draft({ path: long }));
    expect((await store.drafts.get('a1b2c3', long))?.path).toBe(long);
    expect((await store.drafts.list('a1b2c3')).map((s) => s.path)).toEqual([long]);
    const names = await fsp.readdir(nodePath.join(dir, 'drafts', 'a1b2c3'));
    expect(names[0]!.length).toBeLessThan(80);
  });

  it('keeps who made the last edit, listed with the draft (FR-AI-27)', async () => {
    const store = createJsonAppDataStore(dir);
    await store.drafts.put(draft({ lastEditBy: 'ai' }));
    await store.drafts.put(draft({ path: 'docs/README.md' }));
    expect((await store.drafts.get('a1b2c3', 'docs/guides/deploy.md'))?.lastEditBy).toBe('ai');
    expect((await store.drafts.list('a1b2c3')).map((s) => [s.path, s.lastEditBy])).toEqual(
      expect.arrayContaining([
        ['docs/guides/deploy.md', 'ai'],
        ['docs/README.md', undefined],
      ]),
    );
  });

  it('validates drafts', async () => {
    const store = createJsonAppDataStore(dir);
    await expect(store.drafts.put({ ...draft(), lastEditBy: 'robot' as 'ai' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.drafts.put({ ...draft(), text: undefined as unknown as string })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.drafts.put({ ...draft(), repoId: '' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.drafts.put({ ...draft(), savedAt: Number.NaN })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('concurrent puts never leave a torn draft', async () => {
    const store = createJsonAppDataStore(dir);
    const texts = Array.from({ length: 25 }, (_, i) => `version ${i}\n`.repeat(5000));
    await Promise.all(texts.map((text, i) => store.drafts.put(draft({ text, savedAt: i }))));
    const got = await store.drafts.get('a1b2c3', 'docs/guides/deploy.md');
    expect(got?.text).toBe(texts[texts.length - 1]);
  });
});
