/// <reference types="node" />
/**
 * The workspace worker's indexing after page writes on a slow disk (D-36 writes every 0.5-2 s while the user types;
 * regressions of the slow-disk audit). The worker core runs in-process over the in-memory host; `@gitedit/markdown`
 * and `@gitedit/search` are wrapped to count the work (no timings):
 * - `savePage` answers once the file is written: no parse of the page before the answer, and the writes of a typing
 *   burst are indexed once, after it, re-parsing only the blocks around the change of an open page;
 * - quick open is not rebuilt per write: a page whose headings changed is replaced in it, other writes cost nothing;
 * - calls that need fresh entries (plans that rewrite links, `#anchor` links, search) index pending pages first;
 * - a page deleted with its folder (by a change or another program) before its last write was indexed leaves the
 *   link and search indexes; pages a change deletes leave search with it, not after the listing that follows;
 * - `watcherIdle` (the end of an own operation) does not wait for indexing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RelPath, Watcher } from '@gitedit/platform';
import { DEFAULT_ENCODING } from '@gitedit/text';
import type { WorkspaceWorkerEvents } from '../../src/workers/api';
import { createWorkspaceWorkerApi, defaultPorts, type WorkspaceWorkerOptions } from '../../src/workers/workspaceCore';
import { createMemoryHost, eventually, REPO_ID, ROOT } from './harness';

/** Texts longer than this are whole pages, not the head reads of the tree's metadata (64 KB) or block windows. */
const BIG_TEXT = 70_000;
const counts = vi.hoisted(() => ({ parse: 0, reparse: 0, setItems: 0, updates: [] as { path: string; headings: string[] }[] }));

vi.mock('@gitedit/markdown', async (importOriginal) => {
  const m = await importOriginal<typeof import('@gitedit/markdown')>();
  return {
    ...m,
    parse: (text: string, o?: Parameters<typeof m.parse>[1]) => {
      if (text.length > BIG_TEXT) counts.parse++;
      return m.parse(text, o);
    },
    reparse: (...args: Parameters<typeof m.reparse>) => {
      if (args[2].length > BIG_TEXT) counts.reparse++;
      return m.reparse(...args);
    },
    // The worker's indexes parse through the parse guard's core (R3-15, #186): a whole parse, or only the blocks
    // around a change of a page kept from before.
    parseWithinLimits: (...args: Parameters<typeof m.parseWithinLimits>) => {
      if (args[0].length > BIG_TEXT) {
        if (args[1]) counts.reparse++;
        else counts.parse++;
      }
      return m.parseWithinLimits(...args);
    },
  };
});

vi.mock('@gitedit/search', async (importOriginal) => {
  const m = await importOriginal<typeof import('@gitedit/search')>();
  return {
    ...m,
    createQuickOpenIndex: (...args: Parameters<typeof m.createQuickOpenIndex>) => {
      const q = m.createQuickOpenIndex(...args);
      const setItems = q.setItems.bind(q);
      const update = q.update.bind(q);
      q.setItems = (items) => {
        counts.setItems++;
        setItems(items);
      };
      q.update = (patch) => {
        for (const p of patch.upsert ?? []) counts.updates.push({ path: p.path, headings: (p.headings ?? []).map((h) => h.text) });
        update(patch);
      };
      return q;
    },
  };
});

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const BIG = 'docs/reference.md';
const GUIDE = 'docs/guide.md';
const SETUP = 'docs/setup.md';
const NOTE = 'docs/notes/today.md';
const LATER = 'docs/notes/later.md';
const paragraph = 'The service reads its settings at start and keeps them until the next restart. '.repeat(6);
const BIG_MD = `# Reference\n\n${Array.from({ length: 40 }, (_, i) => `## Part ${i + 1}\n\n${`${paragraph}\n\n`.repeat(5)}`).join('')}`;
const FILES: Readonly<Record<RelPath, string>> = {
  '.gitedit/config.yml': CONFIG,
  'docs/README.md': '# Docs\n\n- [Guide](guide.md)\n- [Reference](reference.md)\n',
  [GUIDE]: '# Guide\n\n## Install\n\nRun the installer.\n',
  [SETUP]: '# Setup\n\nThe setup.\n',
  [BIG]: BIG_MD,
  [NOTE]: '# Today\n\nNothing yet.\n',
  [LATER]: '# Later\n\nQuuxwidget.\n',
};

let disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers) d();
  disposers = [];
});

async function setup(o: Pick<WorkspaceWorkerOptions, 'createPorts'> = {}) {
  const host = await createMemoryHost(FILES);
  const errors: unknown[] = [];
  const events: { event: keyof WorkspaceWorkerEvents; payload: unknown }[] = [];
  const api = createWorkspaceWorkerApi({
    emit: (event, payload) => void events.push({ event, payload }),
    host: host.connect(),
    watch: { debounceMs: 10, maxWaitMs: 40 },
    onError: (err) => void errors.push(err),
    ...o,
  });
  disposers.push(() => api.dispose());
  await api.registerRepository({ repoId: REPO_ID, rootPath: ROOT, fsCaps: host.fs.caps, gitCaps: host.git.caps });
  await api.open(REPO_ID, { overrides: {} });
  await api.idle();
  const writer = async (path: RelPath) => {
    const f = await api.readPage(path);
    let oid = f.oid;
    return {
      text: f.text,
      async save(text: string) {
        oid = (await api.savePage(path, text, { encoding: DEFAULT_ENCODING, expectOid: oid })).oid;
      },
    };
  };
  /** Resolves once the worker listed the repository again (its search index drops the deleted pages then). */
  const relisted = () => {
    const seen = events.filter((e) => e.event === 'files-changed').length;
    return eventually(() => expect(events.filter((e) => e.event === 'files-changed').length).toBeGreaterThan(seen));
  };
  return { host, api, errors, events, writer, relisted };
}

/** The ports' watcher reports the removal of `folder` as one event for the folder (as macOS does for a folder moved to the trash). */
const folderRemovals =
  (folder: RelPath): WorkspaceWorkerOptions['createPorts'] =>
  (h, info) => {
    const ports = defaultPorts(h, info);
    const watcher: Watcher = {
      watch: (wo, cb) =>
        ports.watcher.watch(wo, (batch) => {
          const rest = batch.filter((e) => e.type === 'overflow' || !e.path.startsWith(`${folder}/`));
          cb(rest.length < batch.length ? [...rest, { type: 'delete', path: folder }] : batch);
        }),
    };
    return { ...ports, watcher };
  };

describe('indexing after page writes (slow-disk audit, D-36)', () => {
  it('a page write is answered without parsing the page; a typing burst is indexed once, after it', async () => {
    expect(BIG_MD.length).toBeGreaterThan(BIG_TEXT);
    const { api, errors, writer } = await setup();
    const page = await writer(BIG);
    await api.trackOpen(BIG, { oid: (await api.readPage(BIG)).oid });
    const parses = counts.parse + counts.reparse;
    for (let i = 1; i <= 10; i++) {
      await page.save(`${page.text}\nTyped ${i}.\n`);
      expect(counts.parse + counts.reparse).toBe(parses);
    }
    // Quick open, the link picker and opening another page do not wait for a parse either.
    await api.quickOpen('part', { currentPage: BIG });
    await api.readPage(GUIDE);
    expect(counts.parse + counts.reparse).toBe(parses);
    await api.idle();
    expect(counts.parse + counts.reparse).toBe(parses + 1);
    // The open page was parsed once: the next burst re-parses only the blocks around the change.
    const full = counts.parse;
    const re = counts.reparse;
    for (let i = 11; i <= 15; i++) await page.save(`${page.text}\nTyped ${i}.\n`);
    await api.idle();
    expect(counts.parse).toBe(full);
    expect(counts.reparse).toBe(re + 1);
    expect((await api.fullTextSearch('Typed', {})).hits.map((h) => h.path)).toEqual([BIG]);
    expect(errors).toEqual([]);
  });

  it('quick open is not rebuilt per write: other headings replace one page, unchanged ones cost nothing', async () => {
    const { api, errors, writer } = await setup();
    const guide = await writer(GUIDE);
    await api.quickOpen('install', {});
    const rebuilt = counts.setItems;
    counts.updates.length = 0;
    await guide.save(`${guide.text}More text.\n`);
    await api.idle();
    await api.quickOpen('install', {});
    expect(counts.setItems).toBe(rebuilt);
    expect(counts.updates).toEqual([]);
    await guide.save(`${guide.text}More text.\n\n## Rollout plan\n\nSteps.\n`);
    await api.idle();
    const r = await api.quickOpen('rollout', {});
    expect(r.headings.map((h) => h.item.title)).toEqual(['Rollout plan']);
    expect(counts.setItems).toBe(rebuilt);
    expect(counts.updates).toEqual([{ path: GUIDE, headings: ['Guide', 'Install', 'Rollout plan'] }]);
    expect(errors).toEqual([]);
  });

  it('plans that rewrite links, #anchor links and search see the pages written moments ago', async () => {
    const { api, errors, writer } = await setup();
    const guide = await writer(GUIDE);
    await guide.save(`${guide.text}\nSee [the setup](setup.md).\n\n## Rollback\n\nUndo it.\n`);
    // No idle(): the write is still waiting for the indexer.
    const plan = await api.plan({ kind: 'rename', target: SETUP, newFileName: 'installation.md', renameFile: true });
    expect(plan.files.find((f) => f.path === GUIDE)).toMatchObject({ change: 'edit', linksRewritten: 1 });
    await api.discardPlan(plan.id);
    // A child page under a leaf page makes it a folder page (`reference.md` → `reference/README.md`): links follow it.
    await guide.save(`${guide.text}\nSee [the reference](reference.md).\n`);
    const child = await api.plan({ kind: 'createChildPage', parentPage: BIG, title: 'Child' });
    expect(child.files.find((f) => f.path === GUIDE)).toMatchObject({ change: 'edit', linksRewritten: 1 });
    await api.discardPlan(child.id);
    await guide.save(`${guide.text}\n## Verify\n\nCheck it.\n`);
    expect(await api.resolveLink(GUIDE, '#verify')).toEqual({ kind: 'anchor', anchor: 'verify', slugExists: true });
    await guide.save(`${guide.text}\nZorblax.\n`);
    expect((await api.fullTextSearch('Zorblax', {})).hits.map((h) => h.path)).toEqual([GUIDE]);
    expect(errors).toEqual([]);
  });

  it('a page written while the delete of its folder waits for confirmation leaves the link and search indexes', async () => {
    const { api, errors, writer, relisted } = await setup();
    const note = await writer(NOTE);
    const plan = await api.plan({ kind: 'delete', targets: ['docs/notes'] });
    await note.save(`${note.text}\nZorblax, see [the setup](../setup.md).\n`);
    const listed = relisted();
    await api.apply(plan.id);
    // The other page of the folder leaves search with the delete, before the listing that follows it.
    expect((await api.fullTextSearch('Quuxwidget', {})).hits).toEqual([]);
    await listed;
    // The write is indexed after the listing that dropped the folder: from the disk, which no longer has it.
    await api.idle();
    expect((await api.fullTextSearch('Zorblax', {})).hits).toEqual([]);
    expect(await api.aiFileUsers(SETUP)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('a page written just before another program removes its folder leaves the link and search indexes', async () => {
    const { host, api, errors, writer, relisted } = await setup({ createPorts: folderRemovals('docs/notes') });
    const note = await writer(NOTE);
    await note.save(`${note.text}\nZorblax, see [the setup](../setup.md).\n`);
    const listed = relisted();
    await host.fs.remove('docs/notes', { recursive: true });
    await listed;
    await api.idle();
    expect((await api.fullTextSearch('Zorblax', {})).hits).toEqual([]);
    expect(await api.aiFileUsers(SETUP)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('a change made elsewhere after a write is indexed from the disk; watcherIdle does not wait for the indexer', async () => {
    const { host, api, errors, events, writer } = await setup();
    const page = await writer(BIG);
    await page.save(`${page.text}\nMine.\n`);
    const parses = counts.parse + counts.reparse;
    await api.watcherIdle();
    expect(counts.parse + counts.reparse).toBe(parses);
    await host.writeExternal(BIG, `${page.text}\n## Theirs\n\nTheir text.\n`);
    await eventually(() => expect(events.some((e) => e.event === 'content-changed')).toBe(true));
    await api.idle();
    expect(await api.resolveLink(BIG, '#theirs')).toMatchObject({ slugExists: true });
    expect((await api.fullTextSearch('Mine', {})).hits).toEqual([]);
    expect(errors).toEqual([]);
  });
});
