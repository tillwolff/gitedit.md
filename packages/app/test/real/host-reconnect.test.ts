/**
 * B3 (NFR-05): the desktop host process was restarted after a crash and the window reconnects
 * (`RealServicesComposition.reconnectHost`, driven by `apps/desktop/src/renderer/main.tsx`). Over the in-memory host:
 * the window's repository is opened on the new connection before anything uses it, the git state is read again, and a
 * page write that failed while the host was gone is written without the user typing again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { createSwitchableRpc, type Rpc } from '@gitedit/rpc';
import type { AppHostApi, AppHostClient, AppHostEvents } from '../../src/workers/host';
import { ROOT, createHarness, eventually, type Harness } from './harness';

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const HOME = '# Acme docs\n\nStart here.\n';
const FILES = { '.gitedit/config.yml': CONFIG, 'docs/README.md': HOME };

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

describe('reconnecting to a restarted host (B3)', () => {
  it('opens the repository on the new connection first, then writes what failed while the host was gone', async () => {
    // The window's main-thread connection is a switchable one, as on the desktop.
    const sw = createSwitchableRpc<AppHostApi, AppHostEvents>({ name: 'test-window' });
    const deps = { host: sw as unknown as AppHostClient };
    const h = (current = await createHarness(FILES, { deps }));
    sw.attach(h.host.connect() as unknown as Rpc<AppHostApi, AppHostEvents>);
    expect((await h.services.repositories.open(ROOT)).kind).toBe('opened');
    const s = await h.services.pages.openEditor('docs/README.md');

    // The host goes away while the page is written: the write fails.
    const api = h.host.api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const write = api.fsWriteFile!;
    api.fsWriteFile = async () => {
      throw new GitEditError('RPC_CLOSED', 'The other side of "workspace-worker->host" went away.');
    };
    s.update({ edits: [{ from: HOME.length, to: HOME.length, insert: 'Typed as it crashed.\n' }], text: `${HOME}Typed as it crashed.\n` });
    await expect(s.flush()).rejects.toMatchObject({ code: 'RPC_CLOSED' });
    expect(s.state.get().error?.code).toBe('RPC_CLOSED');

    // A new host: the window reconnects.
    api.fsWriteFile = write;
    let statusReads = 0;
    const status = api.gitStatus!;
    api.gitStatus = async (...args) => (statusReads++, status(...args));
    h.host.calls.length = 0;
    const next = h.host.connect();
    await h.reconnectHost({
      host: next,
      attach: async () => {
        h.host.calls.push('attach');
        sw.attach(next as unknown as Rpc<AppHostApi, AppHostEvents>);
      },
    });
    expect(h.host.calls.slice(0, 2)).toEqual([`open ${ROOT}`, 'attach']);
    await eventually(() => expect(h.host.fs.readText('docs/README.md')).toBe(`${HOME}Typed as it crashed.\n`));
    await eventually(() => expect(s.state.get().error).toBeNull());
    // The git state is read again from the new host.
    await eventually(() => expect(statusReads).toBeGreaterThan(0));
  });
});
