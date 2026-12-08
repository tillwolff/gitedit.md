import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StashConflictMarker } from '@gitedit/git';
import { createJsonAppDataStore } from '@gitedit/platform-node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_ENTRIES, MAX_REPOS, STASH_CONFLICTS_KEY, readStashConflicts, storedStashConflicts } from '../src/host/stash-conflicts';
import { connect, connectMain, git, isolateGit, makeCore, tempDir } from './helpers';

/**
 * The conflicts GitEdit's own `stash apply` left keep git's labels on their markers after a restart (B4, FR-GIT-07):
 * the host notes them in its private store, and a new host reads them back.
 */
let root: string;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  const t = await tempDir('gsc-');
  root = t.dir;
  cleanup = t.cleanup;
  await isolateGit(root);
});

afterAll(async () => {
  await cleanup?.();
});

const abs = (name: string) => join(root, name);
const oid = (c: string) => c.repeat(40);
const key = (path: string, ours = oid('a'), theirs = oid('b')) => `${path}\0${ours}\0${theirs}`;
const marker = (...entries: string[]): StashConflictMarker => ({ entries: new Set(entries) });
const entriesOf = (m: Map<string, StashConflictMarker>) => [...m].map(([gitDir, r]) => [gitDir, [...r.entries]]);

describe('the noted conflicts of put-back changes (B4)', () => {
  it('writes every change in order and reads it back in a new run', async () => {
    const store = createJsonAppDataStore(abs('store-1'));
    const records = storedStashConflicts(store, new Map(), () => {});
    records.set(abs('a/.git'), marker(key('a.md'), key('b.md', oid('c'), '')));
    records.set(abs('b/.git'), marker(key('docs/ü.md', '', oid('d'))));
    records.delete(abs('missing/.git'));
    await records.flush();
    expect(entriesOf(await readStashConflicts(store))).toEqual([
      [abs('a/.git'), [key('a.md'), key('b.md', oid('c'), '')]],
      [abs('b/.git'), [key('docs/ü.md', '', oid('d'))]],
    ]);
    records.delete(abs('a/.git'));
    await records.flush();
    expect(entriesOf(await readStashConflicts(store))).toEqual([[abs('b/.git'), [key('docs/ü.md', '', oid('d'))]]]);
    // None left: the note is removed.
    records.delete(abs('b/.git'));
    await records.flush();
    expect(await store.get(STASH_CONFLICTS_KEY)).toBeUndefined();
  });

  it('keeps the newest repositories and leaves a stash apply with too many conflicts for this run only', async () => {
    const store = createJsonAppDataStore(abs('store-2'));
    const records = storedStashConflicts(store, new Map(), () => {});
    for (let i = 0; i <= MAX_REPOS; i++) records.set(abs(`r${i}/.git`), marker(key(`${i}.md`)));
    // Set again: the newest.
    records.set(abs('r1/.git'), marker(key('again.md')));
    const huge = marker(...Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => key(`p${i}.md`)));
    records.set(abs('huge/.git'), huge);
    await records.flush();
    expect(records.get(abs('huge/.git'))).toBe(huge);
    expect(records.get(abs('r0/.git'))).toBeUndefined();
    expect(records.get(abs('r2/.git'))).toBeUndefined();
    const read = await readStashConflicts(store);
    expect(read.size).toBe(MAX_REPOS - 1);
    expect([...read.keys()].at(-1)).toBe(abs('r1/.git'));
    expect([...read.keys()][0]).toBe(abs('r3/.git'));
  });

  it('reads a missing or malformed note as none, and leaves unusable records and entries out', async () => {
    const dir = abs('store-3');
    const store = createJsonAppDataStore(dir);
    expect((await readStashConflicts(store)).size).toBe(0);
    for (const value of [null, 3, 'x', [], { records: 'x' }, { records: [null, 1, {}] }]) {
      await store.set(STASH_CONFLICTS_KEY, value);
      expect((await readStashConflicts(store)).size).toBe(0);
    }
    await store.set(STASH_CONFLICTS_KEY, {
      records: [
        { gitDir: 'relative/.git', entries: [key('a.md')] },
        { gitDir: abs('nul\0/.git'), entries: [key('a.md')] },
        { gitDir: abs('none/.git'), entries: ['a.md', key('a.md', 'xyz'), 7, `${key('a.md')}\0`] },
        { gitDir: abs('ok/.git'), entries: [key('a.md'), 'b.md', key('c.md', oid('e').repeat(2).slice(0, 64), '')] },
      ],
    });
    expect(entriesOf(await readStashConflicts(store))).toEqual([[abs('ok/.git'), [key('a.md'), key('c.md', oid('e').repeat(2).slice(0, 64), '')]]]);
    // A damaged file reads as none.
    const [file] = (await readdir(join(dir, 'kv'))).filter((n) => n.endsWith('.json'));
    await writeFile(join(dir, 'kv', file!), '{"records": [');
    expect((await readStashConflicts(store)).size).toBe(0);
  });

  it('keeps the records in memory when a write fails, logs it and goes on writing later changes', async () => {
    let fail = true;
    const written: unknown[] = [];
    const logged: string[] = [];
    const records = storedStashConflicts(
      {
        async set(_key, value) {
          if (fail) throw new Error('disk full');
          written.push(value);
        },
      },
      new Map([[abs('x/.git'), marker(key('x.md'))]]),
      (m) => logged.push(m),
    );
    expect(records.get(abs('x/.git'))?.entries.has(key('x.md'))).toBe(true);
    records.set(abs('a/.git'), marker(key('a.md')));
    await records.flush();
    expect(logged).toHaveLength(1);
    expect(records.get(abs('a/.git'))).toBeDefined();
    fail = false;
    records.delete(abs('x/.git'));
    await records.flush();
    expect(written).toEqual([{ records: [{ gitDir: abs('a/.git'), entries: [key('a.md')] }] }]);
  });

  it('labels the markers a stash apply left after the host restarts, until they are sorted out (FR-GIT-07)', async () => {
    const repo = abs('repo');
    await mkdir(repo);
    git(repo, ['init', '-q']);
    await writeFile(join(repo, 'a.md'), 'one\ntwo\nthree\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'base']);
    const userData = abs('ud');
    const start = async () => {
      const core = makeCore(userData);
      const main = connectMain(core, { async trashItem() {} });
      const ui = connect(core, { purpose: 'host', windowId: 1 });
      await core.ready;
      await main.remote.allowRepositoryFolders([repo]);
      const { repoId } = await ui.remote.openRepository(repo);
      const stop = async () => {
        ui.close();
        main.close();
        await core.dispose();
      };
      return { ui, repoId, stop };
    };

    const first = await start();
    await writeFile(join(repo, 'a.md'), 'one\nmine\nthree\n');
    const stash = await first.ui.remote.gitStashPush(first.repoId, 'mine');
    await writeFile(join(repo, 'a.md'), 'one\ncommitted\nthree\n');
    git(repo, ['commit', '-qam', 'committed']);
    await expect(first.ui.remote.gitStashApply(first.repoId, stash!.oid)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    const labels = { ours: 'Updated upstream', theirs: 'Stashed changes' };
    expect((await first.ui.remote.gitConflicts(first.repoId)).map((c) => [c.path, c.markerLabels])).toEqual([['a.md', labels]]);
    await first.stop();

    // Regression: the labels were kept in memory only, so after a restart every marker line in the page counted.
    const second = await start();
    expect((await second.ui.remote.gitConflicts(second.repoId)).map((c) => [c.path, c.markerLabels])).toEqual([['a.md', labels]]);
    // Sorted out in a terminal while the app was closed: the record is dropped once no conflict is left.
    await second.stop();
    git(repo, ['checkout', '--theirs', '--', 'a.md']);
    git(repo, ['add', 'a.md']);
    const third = await start();
    expect(await third.ui.remote.gitConflicts(third.repoId)).toEqual([]);
    await third.stop();
    expect((await readStashConflicts(createJsonAppDataStore(join(userData, 'host-data')))).size).toBe(0);
  }, 60_000);
});
