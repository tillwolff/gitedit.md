/**
 * The desktop workspace worker builds its ports from `@gitedit/platform-electron`'s renderer proxies (owner:
 * platform-electron) instead of the app's own adapters. This runs the open → edit → save → quick open path with those
 * proxies over the same loopback host, so a drift between the two shows up here too. Imported from source because
 * `@gitedit/app` does not depend on the Electron package (layering); tests may.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { gitEditAssetUrl as renderAssetUrl } from '@gitedit/render';
import {
  createHostAppDataStore,
  createHostFileSystem,
  createHostRepo,
  createHostWatcher,
  type HostConnection,
} from '../../../platform-electron/src/renderer/proxies';
import { gitEditAssetUrl } from '../../src/services/real/pages';
import { ROOT, createHarness, type Harness } from './harness';

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

describe('workspace worker over the platform-electron host proxies', () => {
  it('opens, renders, saves byte-exactly and searches', async () => {
    const files = {
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
      'docs/README.md': '# Home\n\nSee [guide](guide.md).\n',
      'docs/guide.md': '# Guide\r\n\r\nText.\r\n',
    };
    const h = (current = await createHarness(files, {
      createPorts: (host, repo) => {
        const c = host as unknown as HostConnection;
        return {
          repoId: repo.repoId,
          fs: createHostFileSystem(c, repo.repoId, repo.fsCaps),
          git: createHostRepo(c, repo.repoId, { location: repo.location!, caps: repo.gitCaps }),
          watcher: createHostWatcher(c, repo.repoId),
          appData: createHostAppDataStore(c),
        };
      },
    }));
    const r = await h.services.repositories.open(ROOT);
    expect(r.kind).toBe('opened');
    const view = await h.services.pages.view('docs/README.md');
    expect(view.title).toBe('Home');
    const s = await h.services.pages.openEditor('docs/guide.md');
    s.update({ edits: [{ from: 9, to: 9, insert: 'More ' }], text: '# Guide\n\nMore Text.\n' });
    await s.flush();
    expect(new TextDecoder().decode(await h.host.fs.readFile('docs/guide.md'))).toBe('# Guide\r\n\r\nMore Text.\r\n');
    await h.workspace.remote.idle();
    expect((await h.services.search.quickOpen('gui')).pages[0]?.path).toBe('docs/guide.md');
  });

  it('the main-thread asset URL equals the render pipeline one', () => {
    for (const [rev, path] of [
      [null, 'docs/a b/c#d.png'],
      ['5b20d4e', 'docs/é.svg'],
    ] as const) {
      expect(gitEditAssetUrl('repo:1', rev, path)).toBe(renderAssetUrl('repo:1', rev, path));
    }
  });
});
