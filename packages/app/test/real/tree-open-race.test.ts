/**
 * Tree patches that overtake the reply to `open` or `reload` (FR-TREE-01, FR-TREE-03; IMPLEMENTATION 4 "Open a
 * repository"). The workspace worker posts a call's reply once the call settled but its events at once, so a tree patch
 * can arrive before the reply whose snapshot it is newer than. Regression: the patch was dropped (no tree yet while the
 * repository opened) and the tree stayed on the reply's older snapshot (file names instead of titles, a page missing)
 * until the next change.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Rpc } from '@gitedit/rpc';
import type { TreePatch, TreeSnapshot } from '@gitedit/workspace';
import type { WorkspaceWorkerApi, WorkspaceWorkerEvents } from '../../src/workers/api';
import { ROOT, createHarness, eventually, type Harness } from './harness';

type WorkspaceClient = Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>;

const FILES = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Acme docs\n',
  'docs/guides/deploy.md': '# Deploy to production\n',
  'docs/reference/api.md': '# API reference\n',
};

/** Runs once the worker answered, before the services get the reply: what the worker sends meanwhile arrives first. */
type Hold = (reply: { readonly tree: TreeSnapshot }) => Promise<void>;

interface Race {
  readonly h: Harness;
  /** Every tree patch the worker sent, in order. */
  readonly patches: TreePatch[];
  /** The hold of the next `open` / `reload` reply (cleared once used). */
  hold: { method: 'open' | 'reload'; run: Hold } | null;
  /** Delivers a tree patch to the services as if the worker had sent it. */
  inject(patch: TreePatch): void;
}

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function race(): Promise<Race> {
  const patches: TreePatch[] = [];
  const listeners = new Set<(p: TreePatch) => void>();
  const r: { -readonly [K in keyof Race]: Race[K] } = {
    h: null as unknown as Harness,
    patches,
    hold: null,
    inject: (patch) => {
      for (const l of listeners) l(patch);
    },
  };
  const wrap = (rpc: WorkspaceClient): WorkspaceClient => {
    rpc.on('tree-patch', (p) => void patches.push(p));
    const held =
      (method: 'open' | 'reload', call: (...args: never[]) => Promise<{ readonly tree: TreeSnapshot }>) =>
      async (...args: never[]) => {
        const reply = await call(...args);
        const hold = r.hold;
        if (hold?.method === method) {
          r.hold = null;
          await hold.run(reply);
        }
        return reply;
      };
    const remote = new Proxy(rpc.remote, {
      get(target, key, receiver) {
        if (key === 'open') return held('open', target.open as never);
        if (key === 'reload') return held('reload', target.reload as never);
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    return {
      remote,
      notify: rpc.notify,
      emit: rpc.emit,
      on(event, listener) {
        const off = rpc.on(event, listener);
        if (event !== 'tree-patch') return off;
        const l = listener as (p: TreePatch) => void;
        listeners.add(l);
        return () => {
          off();
          listeners.delete(l);
        };
      },
      get closed() {
        return rpc.closed;
      },
      onClose: rpc.onClose,
      close: rpc.close,
    };
  };
  r.h = current = await createHarness(FILES, { workspaceClient: wrap });
  return r;
}

/** Adds a page as another program would and waits until the worker sent its patch and settled. */
async function addPageWhileHeld(r: Race, reply: { readonly tree: TreeSnapshot }, path: string, text: string) {
  await r.h.host.writeExternal(path, text);
  await eventually(() => expect(r.patches.some((p) => p.toVersion > reply.tree.version && p.upserts.some((n) => n.path === path))).toBe(true));
  await r.h.workspace.remote.idle();
}

const pageOf = (t: TreeSnapshot | null, path: string) => [...(t?.nodes.values() ?? [])].find((n) => n.pagePath === path) ?? null;

describe('tree patches that overtake a snapshot reply', () => {
  it('a patch the worker sends while its reply to open is on the way is not lost: the tree ends at the newer version', async () => {
    const r = await race();
    let opened: TreeSnapshot | null = null;
    r.hold = {
      method: 'open',
      run: async (reply) => {
        opened = reply.tree;
        await addPageWhileHeld(r, reply, 'docs/added.md', '# Added page\n');
      },
    };
    await r.h.services.repositories.open(ROOT);
    expect(opened).not.toBeNull();
    const worker = await r.h.workspace.remote.tree();
    expect(worker.version).toBeGreaterThan(opened!.version);
    await eventually(() => expect(r.h.services.workspace.tree.get()?.version).toBe(worker.version));
    const tree = r.h.services.workspace.tree.get()!;
    expect(pageOf(tree, 'docs/added.md')?.title).toBe('Added page');
    expect(tree.titlesComplete).toBe(true);
    expect(pageOf(tree, 'docs/guides/deploy.md')?.title).toBe('Deploy to production');
  });

  it('a patch that overtakes the reply to a reload is not lost either', async () => {
    const r = await race();
    await r.h.services.repositories.open(ROOT);
    await r.h.workspace.remote.idle();
    let reloaded: TreeSnapshot | null = null;
    r.hold = {
      method: 'reload',
      run: async (reply) => {
        reloaded = reply.tree;
        await addPageWhileHeld(r, reply, 'docs/later.md', '# Later page\n');
      },
    };
    await r.h.services.repositories.switchSpace('Docs');
    expect(reloaded).not.toBeNull();
    const worker = await r.h.workspace.remote.tree();
    expect(worker.version).toBeGreaterThan(reloaded!.version);
    await eventually(() => expect(r.h.services.workspace.tree.get()?.version).toBe(worker.version));
    expect(pageOf(r.h.services.workspace.tree.get(), 'docs/later.md')?.title).toBe('Later page');
  });

  it('a patch of the workspace that was open before (a quick switch) is not applied to the one that opens', async () => {
    const r = await race();
    await r.h.services.repositories.open(ROOT);
    await r.h.workspace.remote.idle();
    await r.h.services.repositories.close();
    r.hold = {
      method: 'open',
      run: async (reply) => {
        await r.h.workspace.remote.idle();
        // Versions count per open workspace: a late patch of the one before can start at this snapshot's version.
        const node = pageOf(reply.tree, 'docs/guides/deploy.md')!;
        r.inject({ fromVersion: reply.tree.version, toVersion: reply.tree.version + 1, upserts: [{ ...node, title: 'Another repository' }], removals: [] });
      },
    };
    await r.h.services.repositories.open(ROOT);
    const worker = await r.h.workspace.remote.tree();
    await r.h.workspace.remote.idle();
    // The tree is fetched in full instead (the patch announced a newer version): it is the worker's, nothing else.
    await eventually(() => expect(r.h.services.workspace.tree.get()?.version).toBe(worker.version));
    expect(pageOf(r.h.services.workspace.tree.get(), 'docs/guides/deploy.md')?.title).toBe('Deploy to production');
    expect(r.h.errors).toEqual([]);
  });
});
