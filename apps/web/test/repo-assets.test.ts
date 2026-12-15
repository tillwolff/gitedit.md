import { GitEditError } from '@gitedit/platform';
import { describe, expect, it, vi } from 'vitest';
import { REPO_ASSET_PREFIX, REPO_ASSET_REQUEST, isRepoAssetRequest, repoAssetUrl } from '../src/repo-assets';
import { readRepoAsset, serveRepoAssets, type AssetHost } from '../src/serve-assets';
import {
  SW_REPO_ASSET_PREFIX,
  SW_REPO_ASSET_REQUEST,
  parseByteRange,
  parseRepoAssetUrl,
  repoAssetAllowed,
  repoAssetHeaders,
  repoAssetMime,
} from '../src/sw-assets';
import { planFetch } from '../src/sw-plan';

const ORIGIN = 'https://app.gitedit.md';
const COMMIT = 'a'.repeat(40);

describe('repository assets (FR-MD-08, D-60)', () => {
  it('uses the same path and message in the page and the service worker', () => {
    expect(SW_REPO_ASSET_PREFIX).toBe(REPO_ASSET_PREFIX);
    expect(SW_REPO_ASSET_REQUEST).toBe(REPO_ASSET_REQUEST);
  });

  it('reads back every URL the app makes, with spaces, umlauts and the cache-busting query', () => {
    for (const [rev, path] of [
      [null, 'docs/img/pipeline.svg'],
      [COMMIT, 'docs/Bilder/Übersicht 1.png'],
      [':', 'a/#b?.png'],
      ['HEAD', 'logo.png'],
    ] as const) {
      const url = `${ORIGIN}${repoAssetUrl('r-1', rev, path)}`;
      expect(planFetch({ url, method: 'GET', mode: 'no-cors' }, ORIGIN, new Set())).toBe('repo-asset');
      expect(parseRepoAssetUrl(url, ORIGIN)).toEqual({ repoId: 'r-1', rev: rev ?? 'worktree', path });
      expect(parseRepoAssetUrl(`${url}?v=abc_1`, ORIGIN)).toEqual({ repoId: 'r-1', rev: rev ?? 'worktree', path });
    }
  });

  it('refuses other origins, other queries, git internals and paths that leave the repository', () => {
    const bad = [
      'https://evil.example/repo-asset/r-1/worktree/a.png',
      `${ORIGIN}/repo-asset/r-1/worktree/a.png?x=1`,
      `${ORIGIN}/repo-asset/r-1/worktree/a.png#x`,
      `${ORIGIN}/repo-asset/r-1/worktree`,
      `${ORIGIN}/repo-asset/R_1/worktree/a.png`,
      `${ORIGIN}/repo-asset/r-1/--output/a.png`,
      `${ORIGIN}/repo-asset/r-1/HEAD..main/a.png`,
      `${ORIGIN}/repo-asset/r-1/worktree/.git/config`,
      `${ORIGIN}/repo-asset/r-1/worktree/docs/.GIT./config`,
      `${ORIGIN}/repo-asset/r-1/worktree/git~1/config`,
      // The other spellings of the git folder (F58 security review, S7), as `@gitedit/platform` refuses them.
      `${ORIGIN}/repo-asset/r-1/worktree/.git%20/config`,
      `${ORIGIN}/repo-asset/r-1/worktree/.g%E2%80%8Cit/config`,
      `${ORIGIN}/repo-asset/r-1/worktree/.git::$INDEX_ALLOCATION/config`,
      `${ORIGIN}/repo-asset/r-1/worktree/.git~1/config`,
      `${ORIGIN}/repo-asset/r-1/worktree/%2E%2E/%2E%2E/secret.png`,
      `${ORIGIN}/repo-asset/r-1/worktree/docs%2Fa.png/..%2F..%2Fb.png`,
      `${ORIGIN}/repo-asset/r-1/worktree/docs//a.png`,
      `${ORIGIN}/repo-asset/r-1/worktree/%E0%A4%A.png`,
    ];
    expect(bad.filter((url) => parseRepoAssetUrl(url, ORIGIN) !== null)).toEqual([]);
    // Dot segments are resolved by the URL (as the browser does before the service worker sees it), inside the repository.
    expect(parseRepoAssetUrl(`${ORIGIN}/repo-asset/r-1/worktree/docs/%2E%2E/a.png`, ORIGIN)).toEqual({ repoId: 'r-1', rev: 'worktree', path: 'a.png' });
  });

  it('serves media with their type, SVG only as an image, and everything with a CSP that runs nothing', () => {
    expect(repoAssetMime('a/b.PNG')).toBe('image/png');
    expect(repoAssetMime('a.svg')).toBe('image/svg+xml');
    expect(repoAssetMime('page.html')).toBe('application/octet-stream');
    expect(repoAssetMime('docs.d/README')).toBe('application/octet-stream');
    expect(repoAssetAllowed('a.svg', 'image')).toBe(true);
    expect(repoAssetAllowed('a.svg', 'iframe')).toBe(false);
    expect(repoAssetAllowed('a.svg', 'video')).toBe(false);
    expect(repoAssetAllowed('a.mp4', 'video')).toBe(true);
    expect(repoAssetAllowed('a.png', 'script')).toBe(false);
    expect(repoAssetAllowed('a.png', 'document')).toBe(false);
    const fixed = repoAssetHeaders('a.svg', COMMIT, 12);
    expect(fixed).toMatchObject({ 'Content-Type': 'image/svg+xml', 'Content-Length': '12', 'X-Content-Type-Options': 'nosniff' });
    expect(fixed['Content-Security-Policy']).toContain("default-src 'none'");
    expect(fixed['Content-Security-Policy']).toContain('sandbox');
    expect(fixed['Cache-Control']).toContain('immutable');
    expect(repoAssetHeaders('a.svg', 'worktree', 12)['Cache-Control']).toBe('no-cache');
    expect(repoAssetHeaders('a.svg', 'HEAD', 12)['Cache-Control']).toBe('no-cache');
    expect(fixed['Accept-Ranges']).toBe('bytes');
  });

  it('answers the part of a video or audio file a Range header asks for, so players can seek', () => {
    expect(parseByteRange(null, 1000)).toBeNull();
    expect(parseByteRange('bytes=0-', 1000)).toEqual({ start: 0, end: 999 });
    expect(parseByteRange('bytes=100-199', 1000)).toEqual({ start: 100, end: 199 });
    expect(parseByteRange('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(parseByteRange('BYTES = 5 - 9', 1000)).toEqual({ start: 5, end: 9 });
    // Past the end: 416.
    expect(parseByteRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-0', 1000)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable');
    // A suffix of an empty file is the (empty) file itself.
    expect(parseByteRange('bytes=-10', 0)).toBeNull();
    // Not served in parts: the whole file (RFC 9110 lets a server ignore Range).
    for (const h of ['bytes=0-1,5-9', 'items=0-5', 'bytes=9-5', 'bytes=-', 'bytes=a-b', '']) expect(parseByteRange(h, 1000)).toBeNull();
  });
});

describe('the page answering the service worker', () => {
  const host = (files: Record<string, string>): AssetHost & { calls: string[] } => {
    const calls: string[] = [];
    const read = (key: string) => {
      calls.push(key);
      const text = files[key];
      if (text === undefined) throw new GitEditError('NOT_FOUND', `${key} is not there.`);
      if (text === 'boom') throw new GitEditError('IO_ERROR', 'Disk trouble.');
      return new TextEncoder().encode(text);
    };
    return {
      calls,
      remote: {
        fsReadFile: async (_repo, path) => read(`worktree:${path}`),
        gitReadBlob: async (_repo, rev, path) => ({ bytes: read(`${rev}:${path}`) }),
      },
    };
  };

  it('reads the working tree or git at the revision; a missing file is a 404, other failures a 500', async () => {
    const h = host({ 'worktree:a.png': 'tree', [`${COMMIT}:a.png`]: 'old', 'worktree:b.png': 'boom' });
    const text = (a: Awaited<ReturnType<typeof readRepoAsset>>) => (a.ok ? new TextDecoder().decode(a.bytes) : a.status);
    expect(text(await readRepoAsset(h, { repoId: 'r', rev: 'worktree', path: 'a.png' }))).toBe('tree');
    expect(text(await readRepoAsset(h, { repoId: 'r', rev: COMMIT, path: 'a.png' }))).toBe('old');
    expect(text(await readRepoAsset(h, { repoId: 'r', rev: 'worktree', path: 'c.png' }))).toBe(404);
    expect(text(await readRepoAsset(h, { repoId: 'r', rev: 'worktree', path: 'b.png' }))).toBe(500);
  });

  it('answers only asset requests that carry a port, on that port, handing over the bytes', async () => {
    let listener: ((e: MessageEvent) => void) | undefined;
    const startMessages = vi.fn();
    serveRepoAssets({ addEventListener: (_t, l) => (listener = l), startMessages }, host({ 'worktree:a.png': 'png' }));
    expect(startMessages).toHaveBeenCalled();
    const { port1, port2 } = new MessageChannel();
    const answer = new Promise<unknown>((resolve) => port2.addEventListener('message', (e) => resolve(e.data), { once: true }));
    port2.start();
    const request = { type: REPO_ASSET_REQUEST, repoId: 'r', rev: 'worktree', path: 'a.png' };
    expect(isRepoAssetRequest(request)).toBe(true);
    expect(isRepoAssetRequest({ ...request, path: 1 })).toBe(false);
    listener!(new MessageEvent('message', { data: { ...request, type: 'other' }, ports: [port1] }));
    listener!(new MessageEvent('message', { data: request }));
    listener!(new MessageEvent('message', { data: request, ports: [port1] }));
    const got = (await answer) as { ok: boolean; bytes: Uint8Array };
    expect(got.ok).toBe(true);
    expect(new TextDecoder().decode(got.bytes)).toBe('png');
    port1.close();
    port2.close();
  });
});
