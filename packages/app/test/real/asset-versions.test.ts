import { afterEach, describe, expect, it } from 'vitest';
import type { Watcher } from '@gitedit/platform';
import { defaultPorts, type WorkspaceWorkerOptions } from '../../src/workers/workspaceCore';
import type { Invalidation } from '../../src/services/types';
import { ROOT, createHarness, eventually, type Harness } from './harness';

/**
 * Asset URLs follow the files (FR-MD-08, FR-REPO-09): the renderer keeps an image it loaded by its URL, so an image that
 * changed on disk (another program, git) showed its old picture in Read, Edit and diffs until the app restarted (a
 * Windows report: diffs of pages with images). Every change now gives the file's URL a new cache-busting token, before
 * the views that show it are told.
 */

const IMG = 'docs/guides/deploy.assets/pipeline.png';
const OTHER = 'docs/guides/deploy.assets/other.png';
const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const FILES = {
  '.gitedit/config.yml': 'version: 1\nspace:\n  root: docs\n',
  'docs/README.md': '# Home\n\nSee [Deploy](guides/deploy.md).\n',
  'docs/guides/deploy.md': '# Deploy\n\n![Pipeline](deploy.assets/pipeline.png)\n\n![Other](deploy.assets/other.png)\n',
  [IMG]: png(1),
  [OTHER]: png(2),
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function open(o: Parameters<typeof createHarness>[1] = {}) {
  const h = await createHarness(FILES, o);
  current = h;
  const r = await h.services.repositories.open(ROOT);
  expect(r.kind).toBe('opened');
  await h.workspace.remote.idle();
  const invalidations: Invalidation[] = [];
  h.services.invalidations.subscribe((i) => void invalidations.push(i));
  return { h, invalidations };
}

const TOKEN = /\?v=[a-z0-9]+$/;

describe('asset URLs follow the files (FR-MD-08, FR-REPO-09)', () => {
  it('an image changed on disk gets a new URL before its views are told; other files keep theirs', async () => {
    const { h } = await open();
    const before = h.services.pages.assetUrl(IMG);
    const other = h.services.pages.assetUrl(OTHER);
    expect(before).not.toMatch(TOKEN);
    // What a view refetching on the invalidation (the diff of the image, the File screen) asks for.
    const seenByViews: string[] = [];
    h.services.invalidations.subscribe((i) => {
      if (i.scope === 'page' && i.path === IMG) seenByViews.push(h.services.pages.assetUrl(IMG));
    });
    let emitted = 0;
    h.services.pages.assetVersions.subscribe(() => void emitted++);

    await h.host.writeExternal(IMG, png(3));
    await eventually(() => expect(seenByViews).toHaveLength(1));
    const first = h.services.pages.assetUrl(IMG);
    expect(first).toMatch(TOKEN);
    expect(first).not.toBe(before);
    expect(seenByViews[0]).toBe(first);
    expect(emitted).toBeGreaterThan(0);
    expect(h.services.pages.assetUrl(OTHER)).toBe(other);
    // A page may name the file in another case than the file system reports it (Windows, macOS).
    expect(h.services.pages.assetUrl('docs/guides/deploy.assets/Pipeline.PNG').endsWith(first.slice(first.indexOf('?')))).toBe(true);

    // Changed again: another URL again (never one shown before).
    await h.host.writeExternal(IMG, png(4));
    await eventually(() => expect(seenByViews).toHaveLength(2));
    const second = h.services.pages.assetUrl(IMG);
    expect(second).toMatch(TOKEN);
    expect(new Set([before, first, second]).size).toBe(3);
  });

  it('a deleted image gets a new URL too (it is not shown from the cache)', async () => {
    const { h } = await open();
    const before = h.services.pages.assetUrl(IMG);
    await h.host.fs.remove(IMG);
    await eventually(() => expect(h.services.pages.assetUrl(IMG)).not.toBe(before));
    expect(h.services.pages.assetUrl(OTHER)).not.toMatch(TOKEN);
  });

  it('a commit names fixed bytes: its URLs carry no token', async () => {
    const { h } = await open();
    const sha = 'a'.repeat(40);
    await h.host.writeExternal(IMG, png(5));
    await eventually(() => expect(h.services.pages.assetUrl(IMG)).toMatch(TOKEN));
    expect(h.services.pages.assetUrl(IMG, sha)).toBe(`gitedit-asset://${h.services.repositories.current.get()!.id}/${sha}/${IMG}`);
  });

  it('files changed without names (the watcher lost track, a checkout) give every file a new URL and refresh every view', async () => {
    let overflow: (() => void) | null = null;
    const createPorts: WorkspaceWorkerOptions['createPorts'] = (hc, info) => {
      const ports = defaultPorts(hc, info);
      const watcher: Watcher = {
        watch: (wo, cb) => {
          overflow = () => cb([{ type: 'overflow' }]);
          return ports.watcher.watch(wo, cb);
        },
      };
      return { ...ports, watcher };
    };
    const { h, invalidations } = await open({ createPorts });
    const before = [h.services.pages.assetUrl(IMG), h.services.pages.assetUrl(OTHER)];
    expect(overflow).not.toBeNull();
    overflow!();
    await eventually(() => expect(invalidations).toContainEqual({ scope: 'all' }));
    const after = [h.services.pages.assetUrl(IMG), h.services.pages.assetUrl(OTHER)];
    for (const [i, url] of after.entries()) {
      expect(url).toMatch(TOKEN);
      expect(url).not.toBe(before[i]);
    }
    expect(h.services.pages.assetVersions.get().worktree).not.toBeNull();
  });
});
