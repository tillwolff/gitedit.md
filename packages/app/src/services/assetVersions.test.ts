import { describe, expect, it } from 'vitest';
import { AssetVersionStore, NO_ASSET_VERSIONS, assetChanged, assetToken, versionedAssetUrl } from './assetVersions';

const URL = 'gitedit-asset://repo/worktree/docs/a.png';
const OID = 'b'.repeat(40);

describe('asset URL tokens (FR-MD-08, FR-DIO-05, FR-REPO-09)', () => {
  it('adds or replaces the token; leaves data:, blob: and empty URLs alone', () => {
    expect(versionedAssetUrl(URL, undefined)).toBe(URL);
    expect(versionedAssetUrl(URL, 'k1')).toBe(`${URL}?v=k1`);
    expect(versionedAssetUrl(`${URL}?v=old`, 'k2')).toBe(`${URL}?v=k2`);
    expect(versionedAssetUrl('data:image/png;base64,AA==', 'k1')).toBe('data:image/png;base64,AA==');
    expect(versionedAssetUrl('blob:app://x/1', 'k1')).toBe('blob:app://x/1');
    expect(versionedAssetUrl('', 'k1')).toBe('');
  });

  it('gives each change a token of its own, by path in any case; full object ids never get one', () => {
    const store = new AssetVersionStore();
    expect(assetToken(store.get(), 'docs/a.png')).toBeUndefined();
    store.files(['docs/A.png']);
    const a1 = assetToken(store.get(), 'docs/a.png');
    expect(a1).toMatch(/^[a-z0-9]+$/);
    expect(assetToken(store.get(), 'docs/b.png')).toBeUndefined();
    const before = store.get();
    store.files(['docs/a.png']);
    expect(assetToken(store.get(), 'docs/a.png')).not.toBe(a1);
    expect(assetChanged(before, store.get(), 'docs/a.png')).toBe(true);
    expect(assetChanged(before, store.get(), 'docs/b.png')).toBe(false);
    // A diagram written here keeps its blob id as its token.
    store.files(['docs/d.drawio.svg'], 'abc123def456');
    expect(assetToken(store.get(), 'docs/d.drawio.svg')).toBe('abc123def456');

    // Named revisions and the index share one token; a commit's bytes never change.
    expect(assetToken(store.get(), 'docs/a.png', ':')).toBeUndefined();
    store.revs();
    const r = assetToken(store.get(), 'docs/a.png', ':');
    expect(r).toMatch(/^[a-z0-9]+$/);
    expect(assetToken(store.get(), 'docs/a.png', 'HEAD')).toBe(r);
    expect(assetToken(store.get(), 'docs/a.png', OID)).toBeUndefined();

    // Changes without names: every working-tree file, also the ones changed before.
    const named = store.get();
    store.worktree();
    for (const p of ['docs/a.png', 'docs/b.png', 'docs/d.drawio.svg']) {
      expect(assetChanged(named, store.get(), p)).toBe(true);
      expect(assetToken(store.get(), p)).toBe(store.get().worktree);
    }
    expect(assetToken(store.get(), 'docs/a.png', ':')).toBe(r);
    // Tokens are never handed out twice.
    expect(new Set([a1, r, store.get().worktree]).size).toBe(3);
    expect(NO_ASSET_VERSIONS.files.size).toBe(0);
  });

  it('gives a folder that changed as a whole its token for every file below it, the newest change winning', () => {
    const store = new AssetVersionStore();
    store.files(['docs/guides/deploy.assets/pipeline.png']);
    const file = assetToken(store.get(), 'docs/guides/deploy.assets/pipeline.png');
    // The watcher names only the folder (moved in, replaced by a sync client).
    const before = store.get();
    store.files(['docs/guides/Deploy.assets']);
    const folder = assetToken(store.get(), 'docs/guides/deploy.assets');
    for (const p of ['docs/guides/deploy.assets/pipeline.png', 'docs/guides/deploy.assets/sub/other.png']) {
      expect(assetChanged(before, store.get(), p)).toBe(true);
      expect(assetToken(store.get(), p)).toBe(folder);
    }
    expect(folder).not.toBe(file);
    expect(assetToken(store.get(), 'docs/guides/deploy.assets.png')).toBeUndefined();
    expect(assetToken(store.get(), 'docs/guides/deploy.md')).toBeUndefined();
    // A file below it that changes afterwards gets its own, newer token.
    store.files(['docs/guides/deploy.assets/pipeline.png']);
    expect(assetToken(store.get(), 'docs/guides/deploy.assets/pipeline.png')).not.toBe(folder);
    expect(assetToken(store.get(), 'docs/guides/deploy.assets/sub/other.png')).toBe(folder);
  });
});
